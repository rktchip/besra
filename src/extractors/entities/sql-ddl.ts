import type { Node as SyntaxNode } from 'web-tree-sitter';
import { inferLayer } from '../../core/paths.js';
import {
  countLines,
  normalizeEntityName,
  sha1Hex,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedEntityRelation,
  type ExtractedFileRecord,
} from '../protocol.js';
import { parseSource } from '../wasm-loader.js';
import type { EntityProvider } from './protocol.js';

function cleanSqlIdent(raw: string): string {
  return raw.replace(/^[`"[]|[`"\]]$/g, '').trim();
}

function parseSqlColumnDef(
  colNode: SyntaxNode,
  tableName: string,
  tableNorm: string,
): { field: ExtractedEntityField; relation?: ExtractedEntityRelation } | null {
  const nameNode = colNode.childForFieldName('name') ?? colNode.namedChildren.find((c) => c.type === 'identifier');
  if (!nameNode) return null;
  const colName = cleanSqlIdent(nameNode.text);
  const typeNode = colNode.childForFieldName('type');
  const colType = typeNode?.text.replace(/\s+/g, ' ') ?? 'unknown';
  const upper = colNode.text.toUpperCase();
  const isPk = /\bPRIMARY\s+KEY\b/.test(upper);
  const required = isPk || /\bNOT\s+NULL\b/.test(upper);
  const line = colNode.startPosition.row + 1;

  const refIdx = colNode.namedChildren.findIndex((c) => c.type === 'keyword_references');
  let relation: ExtractedEntityRelation | undefined;
  let refEntity: string | undefined;
  let refField: string | undefined;
  if (refIdx >= 0) {
    const objRef = colNode.namedChildren.slice(refIdx + 1).find((c) => c.type === 'object_reference');
    const colRef = colNode.namedChildren.slice(refIdx + 1).find((c) => c.type === 'identifier' && c !== nameNode);
    if (objRef) {
      refEntity = cleanSqlIdent(objRef.text.split('.').pop() ?? objRef.text);
      refField = colRef ? cleanSqlIdent(colRef.text) : 'id';
      relation = {
        fromEntity: tableName,
        fromNorm: tableNorm,
        fromField: colName,
        toEntity: refEntity,
        toNorm: normalizeEntityName(refEntity),
        toField: refField,
        cardinality: 'N:1',
        line,
      };
    }
  }

  return {
    field: { name: colName, type: colType, required, pk: isPk || undefined, refEntity, refField },
    relation,
  };
}

const LARGE_SQL_BYTES = 512 * 1024;

/**
 * Strips bulky INSERT/REPLACE/COPY data rows from large SQL dumps (> 512 KB)
 * while preserving DDL statements (CREATE TABLE, ALTER TABLE, etc.) and line count.
 */
function stripLargeSqlDataRows(source: string): string {
  if (source.length <= LARGE_SQL_BYTES) return source;
  const out: string[] = [];
  const lines = source.split(/\r?\n/);
  let inCopy = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (inCopy) {
      if (line === '\\.') inCopy = false;
      out.push('');
      continue;
    }
    const trimmed = line.trimStart();
    if (/^(?:INSERT\s+(?:IGNORE\s+)?INTO|REPLACE\s+INTO|LOCK\s+TABLES|UNLOCK\s+TABLES|\/\*!\d+)/i.test(trimmed)) {
      out.push('');
      continue;
    }
    if (/^COPY\s+.+\s+FROM\s+stdin\s*;/i.test(trimmed)) {
      inCopy = true;
      out.push('');
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function isOnlyDialectExtensionErrors(root: SyntaxNode, isDumpFile: boolean, ddlSource: string): boolean {
  const lines = ddlSource.split(/\r?\n/);
  let sawError = false;
  let allDialect = true;
  const stmtAround = (row: number): string => {
    let start = row;
    for (let i = row - 1; i >= Math.max(0, row - 15); i--) {
      if ((lines[i] ?? '').includes(';')) break;
      start = i;
    }
    return lines.slice(start, Math.min(lines.length, row + 2)).join('\n');
  };
  const visit = (node: SyntaxNode): void => {
    if (!allDialect) return;
    if (node.type === 'ERROR' || node.isMissing) {
      sawError = true;
      const text = node.text;
      const parentText = node.parent?.text ?? '';
      const stmtText = stmtAround(node.startPosition.row);
      const combined = `${parentText}\n${stmtText}\n${text}`;
      const isSqlite = /\bCREATE\s+VIRTUAL\s+TABLE\b|\bUSING\s+fts\d\b|\bPRAGMA\b/i.test(combined);
      const isPgMigrationDialect =
        /\bWHERE\s+NOT\s+EXISTS\s*\(\s*SELECT\b/i.test(combined) ||
        /\bNOT\s+EXISTS\s*\(\s*SELECT\b/i.test(combined) ||
        /\bSELECT\s+\d+\s+WHERE\b/i.test(combined) ||
        /\bCONSTRAINT\s+["'`]?[A-Za-z0-9_]+["'`]?\s+(?:FOREIGN\s+KEY|PRIMARY\s+KEY|UNIQUE|CHECK)\b/i.test(combined) ||
        /\bCOLLATE\s+["'`]?[A-Za-z0-9_.-]+["'`]?/i.test(combined) ||
        /\bCREATE\s+TYPE\b[\s\S]*\bAS\s+ENUM\b/i.test(combined) ||
        /\bON\s+(?:DELETE|UPDATE)\s+(?:CASCADE|SET\s+NULL|SET\s+DEFAULT|RESTRICT|NO\s+ACTION)\b|\bON\s+CONFLICT\b/i.test(combined) ||
        /\bDO\s+\$\$|\bUSING\s+(?:BTREE|GIN|GIST|HASH)\b/i.test(combined);
      const isMysqlDump =
        isDumpFile &&
        /\bENGINE\s*=|\bAUTO_INCREMENT\b|\bDEFAULT\s+CHARSET\b|\bCOLLATE\b|\bKEY\s+`|\bCONSTRAINT\s+`|\bSET\s+@|\/\*!\d+/i.test(combined);
      if (!isSqlite && !isPgMigrationDialect && !isMysqlDump) {
        allDialect = false;
      }
      return;
    }
    if (node.hasError) {
      for (let i = 0; i < node.childCount; i++) {
        const c = node.child(i);
        if (c) visit(c);
      }
    }
  };
  visit(root);
  return sawError && allDialect;
}

export async function extractSqlFile(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): Promise<ExtractedFileRecord> {
  const ddlSource = stripLargeSqlDataRows(source);
  const parsed = await parseSource('sql', ddlSource);
  const entities: ExtractedEntity[] = [];
  const entityRelations: ExtractedEntityRelation[] = [];

  try {
    const root = parsed.tree.rootNode;
    const stack: SyntaxNode[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.type === 'create_table') {
        const objRef = node.namedChildren.find((c) => c.type === 'object_reference');
        if (!objRef) continue;
        const tableName = cleanSqlIdent(objRef.text.split('.').pop() ?? objRef.text);
        const tableNorm = normalizeEntityName(tableName);
        const startLine = node.startPosition.row + 1;
        const endLine = node.endPosition.row + 1;
        const fields: ExtractedEntityField[] = [];

        const colsNode = node.namedChildren.find((c) => c.type === 'column_definitions');
        if (colsNode) {
          for (const child of colsNode.namedChildren) {
            if (child.type === 'column_definition') {
              const res = parseSqlColumnDef(child, tableName, tableNorm);
              if (res) {
                fields.push(res.field);
                if (res.relation) entityRelations.push(res.relation);
              }
            } else {
              const fkMatch = /FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+([A-Za-z0-9_."`]+)\s*\(([^)]+)\)/i.exec(
                child.text,
              );
              if (fkMatch) {
                const fromField = cleanSqlIdent(fkMatch[1]!);
                const toTable = cleanSqlIdent(fkMatch[2]!.split('.').pop() ?? fkMatch[2]!);
                const toField = cleanSqlIdent(fkMatch[3]!);
                entityRelations.push({
                  fromEntity: tableName,
                  fromNorm: tableNorm,
                  fromField,
                  toEntity: toTable,
                  toNorm: normalizeEntityName(toTable),
                  toField,
                  cardinality: 'N:1',
                  line: child.startPosition.row + 1,
                });
              }
            }
          }
        }

        entities.push({
          name: tableName,
          normName: tableNorm,
          sourceKind: 'sql_table',
          startLine,
          endLine,
          fields,
          meta: { provider: 'sql-ddl' },
        });
        continue;
      }

      for (let i = node.namedChildCount - 1; i >= 0; i--) {
        const c = node.namedChild(i);
        if (c) stack.push(c);
      }
    }

    const alterRe =
      /ALTER\s+TABLE\s+([A-Za-z0-9_."`]+)\s+ADD\s+(?:CONSTRAINT\s+\S+\s+)?FOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+([A-Za-z0-9_."`]+)\s*\(([^)]+)\)/gi;
    let am: RegExpExecArray | null;
    while ((am = alterRe.exec(ddlSource)) !== null) {
      const fromTable = cleanSqlIdent(am[1]!.split('.').pop() ?? am[1]!);
      const fromField = cleanSqlIdent(am[2]!);
      const toTable = cleanSqlIdent(am[3]!.split('.').pop() ?? am[3]!);
      const toField = cleanSqlIdent(am[4]!);
      entityRelations.push({
        fromEntity: fromTable,
        fromNorm: normalizeEntityName(fromTable),
        fromField,
        toEntity: toTable,
        toNorm: normalizeEntityName(toTable),
        toField,
        cardinality: 'N:1',
        line: countLines(ddlSource.slice(0, am.index)),
      });
    }

    const isDumpFile = source.length > LARGE_SQL_BYTES || /\/\*!\d+|mysqldump|LOCK\s+TABLES/i.test(source.slice(0, 4096));
    const hasRealError =
      root.hasError && !isOnlyDialectExtensionErrors(root, isDumpFile, ddlSource);

    return {
      relPath,
      lang: 'sql',
      mtimeMs: stat.mtimeMs,
      byteSize: stat.byteSize,
      contentHash: sha1Hex(source),
      loc: countLines(source),
      layer: inferLayer(relPath),
      parseError: hasRealError ? 'SQL syntax error detected' : null,
      symbols: [],
      edges: [],
      entities,
      entityRelations,
      loopIoSites: [],
    };
  } finally {
    parsed.dispose();
  }
}

export const sqlDdlProvider: EntityProvider = {
  id: 'sql-ddl',
  label: 'SQL DDL Migrations',
  detect(_repoRoot, relFiles) {
    return relFiles.some((f) => f.toLowerCase().endsWith('.sql'));
  },
};
