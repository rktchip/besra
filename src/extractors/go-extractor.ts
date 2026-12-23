import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { inferLayer, toPosixRelPath, type SupportedLang } from '../core/paths.js';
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
  type ExtractedFileRecord,
  type ExtractedLoopIo,
  type ExtractedSymbol,
} from './protocol.js';
import { parseSource } from './wasm-loader.js';

const GO_IO_RE =
  /(?:\b(?:db|tx|conn|sqlDB)\.(?:Query|QueryRow|QueryContext|Exec|ExecContext|Find|First|Create|Save|Update|Delete)\s*\(|\bhttp\.(?:Get|Post|Head|Do)\s*\(|\bclient\.Do\s*\()/;
const GO_ROUTE_CALL_RE = /\.(?:HandleFunc|Handle|GET|POST|PUT|DELETE|PATCH)\s*\(/;
const GO_IDENT_TYPES = new Set(['identifier', 'type_identifier', 'field_identifier']);

interface GoModInfo {
  mtimeMs: number;
  modulePath: string;
  dir: string;
}

const goModCache = new Map<string, GoModInfo | null>();

function findNearestGoMod(repoRoot: string, absFile: string): GoModInfo | null {
  const resolvedRoot = path.resolve(repoRoot);
  let dir = path.dirname(absFile);
  while (true) {
    const candidate = path.join(dir, 'go.mod');
    if (fs.existsSync(candidate)) {
      try {
        const stat = fs.statSync(candidate);
        const cached = goModCache.get(candidate);
        if (cached && cached.mtimeMs === stat.mtimeMs) return cached;
        const text = fs.readFileSync(candidate, 'utf8');
        const m = /^\s*module\s+(\S+)/m.exec(text);
        const info: GoModInfo | null = m?.[1]
          ? { mtimeMs: stat.mtimeMs, modulePath: m[1].trim(), dir }
          : null;
        goModCache.set(candidate, info);
        return info;
      } catch {
        return null;
      }
    }
    if (dir === resolvedRoot || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  return null;
}

export function resolveGoImport(repoRoot: string, absFile: string, importPath: string): string | null {
  const mod = findNearestGoMod(repoRoot, absFile);
  if (!mod) return null;
  if (importPath !== mod.modulePath && !importPath.startsWith(`${mod.modulePath}/`)) return null;
  const sub = importPath.slice(mod.modulePath.length).replace(/^\/+/, '');
  const pkgDir = sub ? path.join(mod.dir, sub) : mod.dir;
  if (!fs.existsSync(pkgDir) || !fs.statSync(pkgDir).isDirectory()) return null;
  try {
    const files = fs
      .readdirSync(pkgDir)
      .filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'))
      .sort();
    const target = files[0];
    if (!target) return null;
    return toPosixRelPath(repoRoot, path.join(pkgDir, target));
  } catch {
    return null;
  }
}

function isGoExported(name: string): boolean {
  const ch = name.charCodeAt(0);
  return ch >= 65 && ch <= 90;
}

function collectGoLoopIo(
  rootNode: SyntaxNode,
  symbolFqn: string | undefined,
  initialInLoop: boolean,
  out: ExtractedLoopIo[],
  seenLines: Set<number>,
): void {
  const stack: Array<{ node: SyntaxNode; inLoop: boolean }> = [{ node: rootNode, inLoop: initialInLoop }];
  while (stack.length > 0) {
    const { node, inLoop } = stack.pop()!;
    const isLoop = node.type === 'for_statement';
    if (inLoop && node.type === 'call_expression') {
      const text = node.text;
      const line = node.startPosition.row + 1;
      if (!seenLines.has(line) && GO_IO_RE.test(text)) {
        seenLines.add(line);
        out.push({
          symbolFqn,
          line,
          ioKind: /http\.|client\.Do/.test(text) ? 'http' : 'db_query',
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

export async function extractGoFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang = 'go',
): Promise<ExtractedFileRecord> {
  const absFile = path.join(repoRoot, relPath);
  const isTestFile = relPath.toLowerCase().endsWith('_test.go');
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const entities: ExtractedEntity[] = [];
  const loopIoSites: ExtractedLoopIo[] = [];
  const seenIoLines = new Set<number>();
  let parseError: string | null = null;
  let pkgName = 'main';

  const parsed = await parseSource('go', source);
  try {
    const root = parsed.tree.rootNode;
    if (root.hasError) {
      parseError = 'Go syntax error detected by tree-sitter WASM parser.';
    }

    const stack: SyntaxNode[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.type === 'package_clause') {
        const id = node.namedChildren.find((c) => c.type === 'package_identifier');
        if (id) pkgName = id.text;
        continue;
      }

      if (node.type === 'import_spec') {
        const pathNode = node.childForFieldName('path');
        if (pathNode) {
          const raw = pathNode.text.replace(/^["`]|["`]$/g, '');
          const target = resolveGoImport(repoRoot, absFile, raw);
          if (target) {
            edges.push({
              toFqPath: target,
              toFqn: raw,
              kind: 'imports',
              line: node.startPosition.row + 1,
            });
          }
        }
        continue;
      }

      if (node.type === 'type_spec') {
        const nameNode = node.childForFieldName('name');
        const typeNode = node.childForFieldName('type');
        if (nameNode && typeNode) {
          const name = nameNode.text;
          const kind: ExtractedSymbol['kind'] =
            typeNode.type === 'interface_type'
              ? 'interface'
              : typeNode.type === 'struct_type'
                ? 'struct'
                : 'dto';
          const startLine = node.startPosition.row + 1;
          const endLine = node.endPosition.row + 1;
          symbols.push({
            fqn: `${pkgName}.${name}`,
            name,
            kind,
            signature: `type ${name} ${typeNode.type.replace('_type', '')}`.slice(0, 180),
            startLine,
            endLine,
            isExported: isGoExported(name),
            loc: Math.max(1, endLine - startLine + 1),
          });
          if (typeNode.type === 'struct_type') {
            const fieldList = typeNode.namedChildren.find((c) => c.type === 'field_declaration_list');
            if (fieldList) {
              const fields: ExtractedEntityField[] = [];
              for (let i = 0; i < fieldList.namedChildCount; i++) {
                const fd = fieldList.namedChild(i);
                if (!fd || fd.type !== 'field_declaration') continue;
                const fieldType = fd.childForFieldName('type');
                if (!fieldType) continue;
                const typeText = fieldType.text.trim();
                for (let j = 0; j < fd.namedChildCount; j++) {
                  const id = fd.namedChild(j);
                  if (id?.type === 'field_identifier') {
                    fields.push({
                      name: id.text,
                      type: typeText,
                      required: !typeText.startsWith('*'),
                    });
                  }
                }
              }
              if (fields.length >= 2) {
                entities.push({
                  name,
                  normName: normalizeEntityName(name),
                  sourceKind: 'api_dto',
                  startLine,
                  endLine,
                  fields,
                });
              }
            }
          }
        }
        continue;
      }

      if (node.type === 'function_declaration' || node.type === 'method_declaration') {
        const nameNode = node.childForFieldName('name');
        const paramsNode = node.childForFieldName('parameters');
        const resultNode = node.childForFieldName('result');
        const bodyNode = node.childForFieldName('body');
        if (nameNode) {
          const name = nameNode.text;
          const receiver = node.childForFieldName('receiver');
          const recvType = receiver
            ? receiver.text.replace(/^\([^)]*?\*?([A-Za-z_][A-Za-z0-9_]*)\)$/, '$1')
            : '';
          const fqn = recvType ? `${pkgName}.${recvType}.${name}` : `${pkgName}.${name}`;
          const startLine = node.startPosition.row + 1;
          const endLine = node.endPosition.row + 1;
          const loc = Math.max(1, endLine - startLine + 1);
          const bodyHash = bodyNode ? sha1Hex(bodyNode.text.replace(/\s+/g, '')).slice(0, 16) : undefined;
          let normAstHash: string | undefined;
          let shingles: string[] | undefined;
          let lshBands: string | undefined;
          if (bodyNode && loc >= 4) {
            const tokens = normalizedWasmAstTokens(bodyNode, GO_IDENT_TYPES);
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
            kind: node.type === 'method_declaration' ? 'method' : 'function',
            signature: `func ${receiver ? `${receiver.text} ` : ''}${name}${paramsNode?.text ?? '()'}${resultNode ? ` ${resultNode.text}` : ''}`.slice(0, 180),
            startLine,
            endLine,
            isExported: !isTestFile && isGoExported(name),
            bodyHash,
            normAstHash,
            shingles,
            lshBands,
            loc,
          });
          if (bodyNode) {
            collectGoLoopIo(bodyNode, fqn, false, loopIoSites, seenIoLines);
            if (!isTestFile) {
              const routeStack: SyntaxNode[] = [bodyNode];
              while (routeStack.length > 0) {
                const cur = routeStack.pop()!;
                if (cur.type === 'call_expression' && GO_ROUTE_CALL_RE.test(cur.text)) {
                  const args = cur.childForFieldName('arguments');
                  const firstStr = args?.namedChildren.find((c) => c.type === 'interpreted_string_literal');
                  if (firstStr) {
                    const routePath = firstStr.text.replace(/^"|"$/g, '');
                    symbols.push({
                      fqn: `${relPath}#route:${routePath}`,
                      name: routePath,
                      kind: 'route',
                      signature: cur.text.split('\n')[0]?.slice(0, 120) ?? routePath,
                      startLine: cur.startPosition.row + 1,
                      endLine: cur.startPosition.row + 1,
                      isExported: true,
                      loc: 1,
                    });
                  }
                }
                for (let i = cur.namedChildCount - 1; i >= 0; i--) {
                  const ch = cur.namedChild(i);
                  if (ch) routeStack.push(ch);
                }
              }
            }
          }
        }
        continue;
      }

      for (let i = node.namedChildCount - 1; i >= 0; i--) {
        const ch = node.namedChild(i);
        if (ch) stack.push(ch);
      }
    }
  } finally {
    parsed.dispose();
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
    entityRelations: [],
    loopIoSites,
  };
}
