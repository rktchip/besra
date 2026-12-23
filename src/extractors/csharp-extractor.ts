import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { inferLayer, toPosixRelPath, type SupportedLang } from '../core/paths.js';
import { extractEfCoreEntities } from './entities/efcore.js';
import {
  computeNormalizedAstHash,
  computeShinglesAndBands,
  countLines,
  normalizeEntityName,
  normalizedWasmAstTokens,
  sha1Hex,
  type ExtractedEdge,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedEntityRelation,
  type ExtractedFileRecord,
  type ExtractedLoopIo,
  type ExtractedSymbol,
} from './protocol.js';
import { parseSource } from './wasm-loader.js';

const CS_IO_RE =
  /(?:\b(?:_db|_context|db|context|httpClient|_http)\.[A-Za-z0-9_]+\.(?:FindAsync|FirstOrDefaultAsync|SingleOrDefaultAsync|ToListAsync|SaveChangesAsync|FromSqlRaw)\s*\(|\b(?:httpClient|_http)\.(?:GetAsync|PostAsync|PutAsync|DeleteAsync|SendAsync|GetStringAsync)\s*\(|\bExecuteSqlRaw)/;
const CS_ROUTE_ATTR_RE = /\[\s*Http(?:Get|Post|Put|Delete|Patch)\b/i;
const CS_IDENT_TYPES = new Set(['identifier']);

export function resolveCsUsing(repoRoot: string, absFile: string, ns: string): string | null {
  const segs = ns.split('.').filter(Boolean);
  if (segs.length === 0) return null;
  const dirs = new Set<string>([path.resolve(repoRoot), path.dirname(absFile)]);
  let cur = path.dirname(absFile);
  while (true) {
    try {
      if (fs.readdirSync(cur).some((f) => f.endsWith('.csproj'))) {
        dirs.add(cur);
        break;
      }
    } catch {
      break;
    }
    if (cur === path.resolve(repoRoot) || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  for (const base of dirs) {
    for (let drop = 0; drop < segs.length; drop++) {
      const sub = segs.slice(drop);
      const dir = path.join(base, ...sub);
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        try {
          const files = fs.readdirSync(dir).filter((f) => f.endsWith('.cs')).sort();
          if (files[0]) {
            const rel = toPosixRelPath(repoRoot, path.join(dir, files[0]));
            return rel;
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return null;
}

function collectCsLoopIo(
  rootNode: SyntaxNode,
  symbolFqn: string | undefined,
  initialInLoop: boolean,
  out: ExtractedLoopIo[],
  seenLines: Set<number>,
): void {
  const stack: Array<{ node: SyntaxNode; inLoop: boolean }> = [{ node: rootNode, inLoop: initialInLoop }];
  while (stack.length > 0) {
    const { node, inLoop } = stack.pop()!;
    const isLoop =
      node.type === 'for_statement' ||
      node.type === 'foreach_statement' ||
      node.type === 'while_statement' ||
      node.type === 'do_statement';
    if (inLoop && node.type === 'invocation_expression') {
      const text = node.text;
      const line = node.startPosition.row + 1;
      if (!seenLines.has(line) && CS_IO_RE.test(text)) {
        seenLines.add(line);
        out.push({
          symbolFqn,
          line,
          ioKind: /httpClient|_http|GetAsync|PostAsync|SendAsync/i.test(text) ? 'http' : 'db_query',
          snippet: text.replace(/\s+/g, ' ').slice(0, 120),
        });
      }
    }
    const nextInLoop = inLoop || isLoop;
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const ch = node.namedChild(i);
      if (ch) stack.push({ node: ch, inLoop: nextInLoop });
    }
  }
}

export async function extractCSharpFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang = 'csharp',
): Promise<ExtractedFileRecord> {
  const absFile = path.join(repoRoot, relPath);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const dtoEntities: ExtractedEntity[] = [];
  const loopIoSites: ExtractedLoopIo[] = [];
  const seenIoLines = new Set<number>();
  let parseError: string | null = null;
  let currentNs = '';

  const parsed = await parseSource('csharp', source);
  try {
    const root = parsed.tree.rootNode;
    if (root.hasError) {
      parseError = 'C# syntax error detected by tree-sitter WASM parser.';
    }

    const stack: Array<{ node: SyntaxNode; ns: string; ownerType?: string }> = [
      { node: root, ns: '' },
    ];
    while (stack.length > 0) {
      const { node, ns: currentNs, ownerType } = stack.pop()!;
      if (node.type === 'using_directive') {
        const nsText = node.text.replace(/^global\s+/, '').replace(/^using\s+/, '').replace(/;$/, '').trim();
        if (nsText && !nsText.includes('=') && !/^(?:System|Microsoft)\b/.test(nsText)) {
          const target = resolveCsUsing(repoRoot, absFile, nsText);
          if (target && target !== relPath) {
            edges.push({
              toFqPath: target,
              toFqn: nsText,
              kind: 'imports',
              line: node.startPosition.row + 1,
            });
          }
        }
        continue;
      }

      if (node.type === 'namespace_declaration' || node.type === 'file_scoped_namespace_declaration') {
        const nameNode = node.childForFieldName('name');
        const nextNs = nameNode ? nameNode.text : currentNs;
        for (let i = node.namedChildCount - 1; i >= 0; i--) {
          const ch = node.namedChild(i);
          if (ch && ch !== nameNode) stack.push({ node: ch, ns: nextNs, ownerType });
        }
        continue;
      }

      if (
        node.type === 'class_declaration' ||
        node.type === 'record_declaration' ||
        node.type === 'struct_declaration' ||
        node.type === 'interface_declaration'
      ) {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          const name = nameNode.text;
          const isPublic = node.namedChildren.some((c) => c.type === 'modifier' && c.text === 'public');
          const startLine = node.startPosition.row + 1;
          const endLine = node.endPosition.row + 1;
          const kind: ExtractedSymbol['kind'] =
            node.type === 'interface_declaration'
              ? 'interface'
              : node.type === 'struct_declaration'
                ? 'struct'
                : node.type === 'record_declaration'
                  ? 'dto'
                  : 'class';
          const fqn = currentNs ? `${currentNs}.${name}` : name;
          symbols.push({
            fqn,
            name,
            kind,
            signature: `${isPublic ? 'public ' : ''}${node.type.replace('_declaration', '')} ${name}`.slice(0, 180),
            startLine,
            endLine,
            isExported: isPublic,
            loc: Math.max(1, endLine - startLine + 1),
          });
          const bodyNode = node.childForFieldName('body');
          if (node.type !== 'interface_declaration') {
            const fields: ExtractedEntityField[] = [];
            const paramList =
              node.childForFieldName('parameters') ??
              node.namedChildren.find((c) => c.type === 'parameter_list');
            if (paramList?.type === 'parameter_list') {
              for (let i = 0; i < paramList.namedChildCount; i++) {
                const param = paramList.namedChild(i);
                if (!param || param.type !== 'parameter') continue;
                const pn = param.childForFieldName('name');
                const pt = param.childForFieldName('type');
                if (!pn || !pt) continue;
                const typeText = pt.text.trim();
                fields.push({
                  name: pn.text,
                  type: typeText,
                  required: !typeText.endsWith('?'),
                });
              }
            }
            if (bodyNode) {
              for (let i = 0; i < bodyNode.namedChildCount; i++) {
                const ch = bodyNode.namedChild(i);
                if (!ch || ch.type !== 'property_declaration') continue;
                const pn = ch.childForFieldName('name');
                const pt = ch.childForFieldName('type');
                if (!pn || !pt) continue;
                const typeText = pt.text.trim();
                fields.push({
                  name: pn.text,
                  type: typeText,
                  required: !typeText.endsWith('?'),
                });
              }
            }
            if (fields.length >= 2) {
              dtoEntities.push({
                name,
                normName: normalizeEntityName(name),
                sourceKind: 'api_dto',
                startLine,
                endLine,
                fields,
              });
            }
          }
          if (bodyNode) {
            for (let i = bodyNode.namedChildCount - 1; i >= 0; i--) {
              const ch = bodyNode.namedChild(i);
              if (ch) stack.push({ node: ch, ns: currentNs, ownerType: name });
            }
          }
          continue;
        }
      }

      if (node.type === 'method_declaration') {
        const nameNode = node.childForFieldName('name');
        const paramsNode = node.childForFieldName('parameters');
        const bodyNode = node.childForFieldName('body');
        if (nameNode) {
          const name = nameNode.text;
          const isPublic = node.namedChildren.some((c) => c.type === 'modifier' && c.text === 'public');
          const isRoute = node.namedChildren.some(
            (c) => c.type === 'attribute_list' && CS_ROUTE_ATTR_RE.test(c.text),
          );
          const startLine = node.startPosition.row + 1;
          const endLine = node.endPosition.row + 1;
          const loc = Math.max(1, endLine - startLine + 1);
          const prefix = currentNs ? `${currentNs}.` : '';
          const fqn = ownerType ? `${prefix}${ownerType}.${name}` : `${prefix}${name}`;
          const bodyHash = bodyNode ? sha1Hex(bodyNode.text.replace(/\s+/g, '')).slice(0, 16) : undefined;
          let normAstHash: string | undefined;
          let shingles: string[] | undefined;
          let lshBands: string | undefined;
          if (bodyNode && loc >= 4) {
            const tokens = normalizedWasmAstTokens(bodyNode, CS_IDENT_TYPES);
            normAstHash = computeNormalizedAstHash(tokens);
            if (loc >= 15) {
              const sh = computeShinglesAndBands(tokens);
              if (sh) {
                shingles = sh.shingles;
                lshBands = sh.lshBands;
              }
            }
          }
          symbols.push({
            fqn,
            name,
            kind: isRoute ? 'route' : 'method',
            signature: `${isPublic ? 'public ' : ''}${name}${paramsNode?.text ?? '()'}`.slice(0, 180),
            startLine,
            endLine,
            isExported: isPublic,
            bodyHash,
            normAstHash,
            shingles,
            lshBands,
            loc,
          });
          if (bodyNode) {
            collectCsLoopIo(bodyNode, fqn, false, loopIoSites, seenIoLines);
          }
        }
        continue;
      }

      for (let i = node.namedChildCount - 1; i >= 0; i--) {
        const ch = node.namedChild(i);
        if (ch) stack.push({ node: ch, ns: currentNs, ownerType });
      }
    }
  } finally {
    parsed.dispose();
  }

  let entities: ExtractedEntity[] = [];
  let entityRelations: ExtractedEntityRelation[] = [];
  const ormResult = extractEfCoreEntities(relPath, source);
  const ormNames = new Set(ormResult.entities.map((e) => e.name));
  if (ormResult.entities.length > 0) {
    entities = [...ormResult.entities];
    entityRelations = ormResult.entityRelations;
  }
  for (const dto of dtoEntities) {
    if (!ormNames.has(dto.name)) {
      entities.push(dto);
    }
  }

  return {
    relPath,
    lang,
    mtimeMs: stat.mtimeMs,
    byteSize: stat.byteSize,
    contentHash: sha1Hex(source),
    loc: countLines(source),
    layer: inferLayer(relPath),
    parseError,
    symbols,
    edges,
    entities,
    entityRelations,
    loopIoSites,
  };
}
