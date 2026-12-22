import type { Node as SyntaxNode } from 'web-tree-sitter';
import { inferLayer } from '../core/paths.js';
import { buildRoomEntityMeta } from './entities/android-room.js';
import {
  countLines,
  normalizeEntityName,
  sha1Hex,
  type ExtractedEdge,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedEntityRelation,
  type ExtractedFileRecord,
  type ExtractedSymbol,
} from './protocol.js';
import { parseSource } from './wasm-loader.js';

function unquote(text: string): string {
  return text.replace(/^["']|["']$/g, '');
}

function parseKotlinConstructorFields(classNode: SyntaxNode): ExtractedEntityField[] {
  const fields: ExtractedEntityField[] = [];
  const ctor = classNode.namedChildren.find((c) => c.type === 'primary_constructor');
  if (!ctor) return fields;
  const paramsContainer = ctor.namedChildren.find((c) => c.type === 'class_parameters') ?? ctor;
  for (const param of paramsContainer.namedChildren) {
    if (param.type !== 'class_parameter') continue;
    const idNode = param.namedChildren.find((c) => c.type === 'identifier');
    if (!idNode) continue;
    const name = idNode.text;
    const typeNode = param.namedChildren.find(
      (c) => c.type === 'user_type' || c.type === 'nullable_type' || c.type === 'function_type',
    );
    const type = typeNode?.text ?? 'Any';
    const isPk = /@PrimaryKey/.test(param.text);
    const required = !type.endsWith('?');
    fields.push({ name, type, required, pk: isPk || undefined });
  }
  return fields;
}

function extractEntityTokensFromTypeText(text: string): string[] {
  const matches = text.match(/\b[A-Z][A-Za-z0-9]*(?:Dto|DTO|Entity|Model)\b/g) ?? [];
  return [...new Set(matches.map((m) => normalizeEntityName(m)))];
}

export async function extractKotlinFile(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): Promise<ExtractedFileRecord> {
  const parsed = await parseSource('kotlin', source);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const entities: ExtractedEntity[] = [];
  const entityRelations: ExtractedEntityRelation[] = [];

  try {
    const root = parsed.tree.rootNode;
    let pkg = '';

    for (const child of root.namedChildren) {
      if (child.type === 'package_header') {
        const qi = child.namedChildren.find((c) => c.type === 'qualified_identifier' || c.type === 'identifier');
        if (qi) pkg = qi.text;
        continue;
      }

      if (child.type === 'import') {
        const qi = child.namedChildren.find((c) => c.type === 'qualified_identifier' || c.type === 'identifier');
        if (qi) {
          edges.push({ toFqn: qi.text, kind: 'imports', line: child.startPosition.row + 1 });
        }
        continue;
      }

      if (child.type === 'class_declaration') {
        const modifiers = child.namedChildren.find((c) => c.type === 'modifiers');
        const modText = modifiers?.text ?? '';
        const nameNode = child.namedChildren.find((c) => c.type === 'identifier' || c.type === 'type_identifier');
        const name = nameNode?.text ?? 'Unknown';
        const fqn = pkg ? `${pkg}.${name}` : name;
        const startLine = child.startPosition.row + 1;
        const endLine = child.endPosition.row + 1;

        const isRoomEntity = /@Entity\b/.test(modText);
        const isDao = /@Dao\b/.test(modText);
        const isDataClass = /\bdata\b/.test(modText);
        const isInterface = /\binterface\b/.test(child.text.slice(0, 60));

        const kind = isDao ? 'dao' : isDataClass && !isRoomEntity ? 'dto' : isInterface ? 'interface' : 'class';
        symbols.push({
          fqn,
          name,
          kind,
          signature: `${isRoomEntity ? '@Entity ' : isDao ? '@Dao ' : isDataClass ? 'data class ' : ''}${name}`,
          startLine,
          endLine,
          isExported: true,
          loc: Math.max(1, endLine - startLine + 1),
        });

        if (isRoomEntity) {
          const tblMatch = /tableName\s*=\s*"([^"]+)"/.exec(modText);
          const tableName = tblMatch?.[1] ?? name;
          const normName = normalizeEntityName(tableName);
          const fields = parseKotlinConstructorFields(child);
          const fkRe = /ForeignKey\s*\(([\s\S]*?)\)/g;
          let fm: RegExpExecArray | null;
          let fkCount = 0;
          while ((fm = fkRe.exec(modText)) !== null) {
            const body = fm[1]!;
            const targetMatch = /entity\s*=\s*([A-Za-z0-9_]+)::class/.exec(body);
            const parentCol = /parentColumns\s*=\s*\[\s*"([^"]+)"/.exec(body)?.[1] ?? 'id';
            const childCol = /childColumns\s*=\s*\[\s*"([^"]+)"/.exec(body)?.[1] ?? '';
            if (targetMatch && childCol) {
              fkCount++;
              const targetEnt = targetMatch[1]!;
              entityRelations.push({
                fromEntity: tableName,
                fromNorm: normName,
                fromField: childCol,
                toEntity: targetEnt,
                toNorm: normalizeEntityName(targetEnt),
                toField: parentCol,
                cardinality: 'N:1',
                line: startLine,
              });
            }
          }
          entities.push({
            name,
            normName,
            sourceKind: 'room_entity',
            startLine,
            endLine,
            fields,
            meta: buildRoomEntityMeta(tableName, fkCount),
          });
        } else if (isDataClass) {
          const fields = parseKotlinConstructorFields(child);
          entities.push({
            name,
            normName: normalizeEntityName(name),
            sourceKind: 'api_dto',
            startLine,
            endLine,
            fields,
          });
        }

        // Inspect class body methods (Room @Dao queries, Retrofit endpoints)
        const body = child.namedChildren.find((c) => c.type === 'class_body');
        if (body) {
          for (const member of body.namedChildren) {
            if (member.type !== 'function_declaration') continue;
            const mName = member.namedChildren.find((c) => c.type === 'identifier')?.text ?? 'fn';
            const mLine = member.startPosition.row + 1;
            const mEnd = member.endPosition.row + 1;
            const mFqn = `${fqn}.${mName}`;
            symbols.push({
              fqn: mFqn,
              name: mName,
              kind: 'method',
              signature: `fun ${mName}()`,
              startLine: mLine,
              endLine: mEnd,
              isExported: true,
              loc: Math.max(1, mEnd - mLine + 1),
            });

            if (isDao) {
              const qMatch = /@Query\s*\(\s*"([^"]+)"/.exec(member.text);
              if (qMatch) {
                const sql = qMatch[1]!;
                const tbl = /\b(?:FROM|INTO|UPDATE|DELETE\s+FROM)\s+([A-Za-z0-9_]+)/i.exec(sql)?.[1];
                if (tbl) {
                  const isWrite = /^\s*(?:INSERT|UPDATE|DELETE)/i.test(sql);
                  edges.push({
                    fromSymbolFqn: mFqn,
                    toFqn: normalizeEntityName(tbl),
                    kind: isWrite ? 'mutates_entity' : 'queries_entity',
                    line: mLine,
                  });
                  // Also link the owning @Dao interface to the entity
                  edges.push({
                    fromSymbolFqn: fqn,
                    toFqn: normalizeEntityName(tbl),
                    kind: isWrite ? 'mutates_entity' : 'queries_entity',
                    line: mLine,
                  });
                }
              } else if (/@(?:Insert|Update|Delete)\b/.test(member.text)) {
                for (const stem of extractEntityTokensFromTypeText(member.text)) {
                  edges.push({ fromSymbolFqn: fqn, toFqn: stem, kind: 'mutates_entity', confidence: 'inferred', line: mLine });
                }
              }
            }
          }
        }
        continue;
      }

      if (child.type === 'function_declaration') {
        const modifiers = child.namedChildren.find((c) => c.type === 'modifiers');
        const modText = modifiers?.text ?? '';
        const nameNode = child.namedChildren.find((c) => c.type === 'identifier');
        const name = nameNode?.text ?? 'fn';
        const fqn = pkg ? `${pkg}.${name}` : name;
        const startLine = child.startPosition.row + 1;
        const endLine = child.endPosition.row + 1;
        const isComposable = /@Composable\b/.test(modText);

        symbols.push({
          fqn,
          name,
          kind: isComposable ? 'composable' : 'function',
          signature: `${isComposable ? '@Composable ' : ''}fun ${name}()`,
          startLine,
          endLine,
          isExported: true,
          loc: Math.max(1, endLine - startLine + 1),
        });

        // Link @Composable / functions taking DTO/Entity params + Compose Navigation / Hilt / Koin DI
        const paramsNode = child.namedChildren.find((c) => c.type === 'function_value_parameters');
        if (paramsNode) {
          for (const stem of extractEntityTokensFromTypeText(paramsNode.text)) {
            edges.push({ fromSymbolFqn: fqn, toFqn: stem, kind: 'queries_entity', confidence: 'inferred', line: startLine });
          }
          if (/@Inject\b/.test(modText)) {
            const pRe = /:\s*([A-Z][A-Za-z0-9_]*)/g;
            let pm: RegExpExecArray | null;
            while ((pm = pRe.exec(paramsNode.text)) !== null) {
              edges.push({ fromSymbolFqn: fqn, toFqn: pm[1]!, kind: 'injects_di', confidence: 'extracted', line: startLine });
            }
          }
        }
        const fnText = child.text;
        const compNavRe = /\bcomposable\s*\(\s*(?:route\s*=\s*)?"([^"]+)"/g;
        let nm: RegExpExecArray | null;
        while ((nm = compNavRe.exec(fnText)) !== null) {
          const line = startLine + countLines(fnText.slice(0, nm.index)) - 1;
          edges.push({ fromSymbolFqn: fqn, toFqn: nm[1]!, kind: 'exposes_route', confidence: 'extracted', line });
        }
        const goNavRe = /\.navigate\s*\(\s*"([^"]+)"/g;
        while ((nm = goNavRe.exec(fnText)) !== null) {
          const line = startLine + countLines(fnText.slice(0, nm.index)) - 1;
          edges.push({ fromSymbolFqn: fqn, toFqn: nm[1]!, kind: 'consumes_route', confidence: 'extracted', line });
        }
        if (/@(?:Provides|Binds)\b/.test(modText)) {
          const retMatch = /\)\s*:\s*([A-Z][A-Za-z0-9_]*)/.exec(fnText);
          if (retMatch) {
            edges.push({ fromSymbolFqn: fqn, toFqn: retMatch[1]!, kind: 'provides_di', confidence: 'extracted', line: startLine });
          }
        }
        const koinProvRe = /\b(?:single|factory|viewModel)\s*<\s*([A-Z][A-Za-z0-9_]*)\s*>/g;
        while ((nm = koinProvRe.exec(fnText)) !== null) {
          const line = startLine + countLines(fnText.slice(0, nm.index)) - 1;
          edges.push({ fromSymbolFqn: fqn, toFqn: nm[1]!, kind: 'provides_di', confidence: 'extracted', line });
        }
      }
    }

    // Class-level Hilt/Koin @Inject constructors & @Provides/@Binds methods (single fast scan on raw source)
    const diInjRe = /@Inject\s+constructor\s*\(([\s\S]*?)\)/g;
    let dm: RegExpExecArray | null;
    while ((dm = diInjRe.exec(source)) !== null) {
      const line = countLines(source.slice(0, dm.index));
      const pRe = /:\s*([A-Z][A-Za-z0-9_]*)/g;
      let pm: RegExpExecArray | null;
      while ((pm = pRe.exec(dm[1]!)) !== null) {
        edges.push({ toFqn: pm[1]!, kind: 'injects_di', confidence: 'extracted', line });
      }
    }
    const diProvRe = /@(?:Provides|Binds)[\s\S]{0,160}?\bfun\s+[A-Za-z0-9_]+\s*\([^)]*\)\s*:\s*([A-Z][A-Za-z0-9_]*)/g;
    while ((dm = diProvRe.exec(source)) !== null) {
      const line = countLines(source.slice(0, dm.index));
      edges.push({ toFqn: dm[1]!, kind: 'provides_di', confidence: 'extracted', line });
    }
    const diFieldRe = /@Inject\s+(?:lateinit\s+)?var\s+[A-Za-z0-9_]+\s*:\s*([A-Z][A-Za-z0-9_]*)/g;
    while ((dm = diFieldRe.exec(source)) !== null) {
      const line = countLines(source.slice(0, dm.index));
      edges.push({ toFqn: dm[1]!, kind: 'injects_di', confidence: 'extracted', line });
    }

    return {
      relPath,
      lang: 'kotlin',
      mtimeMs: stat.mtimeMs,
      byteSize: stat.byteSize,
      contentHash: sha1Hex(source),
      loc: countLines(source),
      layer: inferLayer(relPath),
      parseError: root.hasError ? 'Kotlin syntax error detected' : null,
      symbols,
      edges,
      entities,
      entityRelations,
      loopIoSites: [],
    };
  } finally {
    parsed.dispose();
  }
}

export async function extractJavaFile(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): Promise<ExtractedFileRecord> {
  const parsed = await parseSource('java', source);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];

  try {
    const root = parsed.tree.rootNode;
    let pkg = '';

    for (const child of root.namedChildren) {
      if (child.type === 'package_declaration') {
        const sc = child.namedChildren.find((c) => c.type === 'scoped_identifier' || c.type === 'identifier');
        if (sc) pkg = sc.text;
        continue;
      }
      if (child.type === 'import_declaration') {
        const sc = child.namedChildren.find((c) => c.type === 'scoped_identifier' || c.type === 'identifier');
        if (sc) {
          edges.push({ toFqn: sc.text, kind: 'imports', line: child.startPosition.row + 1 });
        }
        continue;
      }
      if (child.type === 'interface_declaration' || child.type === 'class_declaration') {
        const name = child.childForFieldName('name')?.text ?? 'Unknown';
        const fqn = pkg ? `${pkg}.${name}` : name;
        const startLine = child.startPosition.row + 1;
        const endLine = child.endPosition.row + 1;
        const kind = child.type === 'interface_declaration' ? 'interface' : 'class';
        symbols.push({
          fqn,
          name,
          kind,
          signature: `${kind} ${name}`,
          startLine,
          endLine,
          isExported: true,
          loc: Math.max(1, endLine - startLine + 1),
        });

        const body = child.childForFieldName('body');
        if (body) {
          for (const member of body.namedChildren) {
            if (member.type !== 'method_declaration') continue;
            const mName = member.childForFieldName('name')?.text ?? 'method';
            const mLine = member.startPosition.row + 1;
            const mEnd = member.endPosition.row + 1;
            const mText = member.text;
            const httpMatch = /@(GET|POST|PUT|PATCH|DELETE)\s*\(\s*"([^"]+)"\s*\)/.exec(mText);
            if (httpMatch) {
              const sig = `${httpMatch[1]!} ${unquote(httpMatch[2]!)}`;
              const rFqn = `${fqn}.${mName}`;
              symbols.push({
                fqn: rFqn,
                name: mName,
                kind: 'route',
                signature: sig,
                startLine: mLine,
                endLine: mEnd,
                isExported: true,
                loc: Math.max(1, mEnd - mLine + 1),
              });
              edges.push({ fromSymbolFqn: fqn, toFqn: sig, kind: 'consumes_route', confidence: 'inferred', line: mLine });
            }
            for (const stem of extractEntityTokensFromTypeText(mText)) {
              edges.push({ fromSymbolFqn: fqn, toFqn: stem, kind: 'queries_entity', confidence: 'inferred', line: mLine });
            }
          }
        }
      }
    }

    return {
      relPath,
      lang: 'java',
      mtimeMs: stat.mtimeMs,
      byteSize: stat.byteSize,
      contentHash: sha1Hex(source),
      loc: countLines(source),
      layer: inferLayer(relPath),
      parseError: root.hasError ? 'Java syntax error detected' : null,
      symbols,
      edges,
      entities: [],
      entityRelations: [],
      loopIoSites: [],
    };
  } finally {
    parsed.dispose();
  }
}
