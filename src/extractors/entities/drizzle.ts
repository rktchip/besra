import * as fs from 'node:fs';
import * as path from 'node:path';
import type tsType from 'typescript';
import { getTs } from '../../core/lazy-ts.js';
import {
  normalizeEntityName,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedEntityRelation,
} from '../protocol.js';
import type { TsExtraExtraction } from '../ts-extractor.js';
import type { EntityProvider } from './protocol.js';

export function extractDrizzleTablesFromTs(sf: tsType.SourceFile): TsExtraExtraction {
  const ts = getTs();
  const entities: ExtractedEntity[] = [];
  const entityRelations: ExtractedEntityRelation[] = [];

  const visit = (node: tsType.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      /^(?:pgTable|mysqlTable|sqliteTable)$/.test(node.expression.text) &&
      node.arguments.length >= 2 &&
      ts.isStringLiteralLike(node.arguments[0]!) &&
      ts.isObjectLiteralExpression(node.arguments[1]!)
    ) {
      const tableName = node.arguments[0]!.text;
      const normName = normalizeEntityName(tableName);
      const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
      const fields: ExtractedEntityField[] = [];

      for (const prop of node.arguments[1]!.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const name = prop.name.getText(sf).replace(/['"`]/g, '');
        const initText = prop.initializer.getText(sf);
        fields.push({
          name,
          type: initText.split('(')[0] ?? 'col',
          required: initText.includes('.notNull(') || initText.includes('.primaryKey('),
          pk: initText.includes('.primaryKey(') || undefined,
        });

        const refMatch = /\.references\(\s*\(\)\s*=>\s*([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)/.exec(initText);
        if (refMatch) {
          entityRelations.push({
            fromEntity: tableName,
            fromNorm: normName,
            fromField: name,
            toEntity: refMatch[1]!,
            toNorm: normalizeEntityName(refMatch[1]!),
            toField: refMatch[2]!,
            cardinality: 'N:1',
            line: sf.getLineAndCharacterOfPosition(prop.getStart(sf)).line + 1,
          });
        }
      }

      entities.push({
        name: tableName,
        normName,
        sourceKind: 'drizzle_table',
        startLine,
        endLine,
        fields,
        meta: { provider: 'drizzle', helper: node.expression.text },
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { symbols: [], edges: [], entities, entityRelations };
}

export const drizzleProvider: EntityProvider = {
  id: 'drizzle',
  label: 'Drizzle ORM',
  tsHook: extractDrizzleTablesFromTs,
  detect(repoRoot, relFiles) {
    const pkgPath = path.join(repoRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        if (fs.readFileSync(pkgPath, 'utf8').includes('drizzle-orm')) return true;
      } catch {
        // ignore
      }
    }
    if (relFiles.some((f) => /(?:^|\/)drizzle\.config\.[cm]?[tj]s$/i.test(f))) {
      return true;
    }
    for (const f of relFiles) {
      if (!/(?:^|\/)(?:schema\.[tj]s$|.*drizzle.*\.[tj]s$)/i.test(f)) continue;
      try {
        const abs = path.join(repoRoot, f);
        const fd = fs.openSync(abs, 'r');
        try {
          const buf = Buffer.alloc(4096);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          const head = buf.subarray(0, n).toString('utf8');
          if (head.includes('drizzle-orm') || /\b(?:pgTable|mysqlTable|sqliteTable)\s*\(/.test(head)) {
            return true;
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // ignore unreadable candidate
      }
    }
    return false;
  },
};
