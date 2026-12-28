import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { isExistingDirCached, isExistingFileCached } from '../core/file-probe-cache.js';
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

const RS_IO_RE =
  /(?:\bsqlx::query|diesel::|\b(?:pool|conn|client)\.(?:execute|fetch|fetch_one|fetch_all|get|post|put|delete|send)\s*\(|\breqwest::(?:get|Client))/;
const RS_ROUTE_ATTR_RE = /^\s*#\[\s*(?:axum::)?(?:get|post|put|delete|patch)\s*\(/i;
const RS_IDENT_TYPES = new Set(['identifier', 'type_identifier', 'field_identifier']);

function findCrateSrcDir(repoRoot: string, absFile: string): string | null {
  const resolvedRoot = path.resolve(repoRoot);
  let dir = path.dirname(absFile);
  while (true) {
    if (isExistingFileCached(path.join(dir, 'Cargo.toml'))) {
      const srcDir = path.join(dir, 'src');
      return isExistingDirCached(srcDir) ? srcDir : dir;
    }
    if (dir === resolvedRoot || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  return null;
}

function tryResolveRustModule(repoRoot: string, baseDir: string, segs: readonly string[]): string | null {
  if (segs.length === 0) return null;
  const joined = path.join(baseDir, ...segs);
  for (const cand of [`${joined}.rs`, path.join(joined, 'mod.rs')]) {
    if (isExistingFileCached(cand)) {
      try {
        return toPosixRelPath(repoRoot, cand);
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function resolveRustUsePath(repoRoot: string, absFile: string, useText: string): string | null {
  const clean = useText
    .replace(/^pub\s+/, '')
    .replace(/^use\s+/, '')
    .replace(/;$/, '')
    .trim();
  if (clean.startsWith('crate::')) {
    const srcDir = findCrateSrcDir(repoRoot, absFile);
    if (!srcDir) return null;
    const segs = clean
      .slice('crate::'.length)
      .split('::')
      .map((s) => s.replace(/\{.*$/, '').trim())
      .filter((s) => s && s !== '*');
    for (let len = segs.length; len >= 1; len--) {
      const hit = tryResolveRustModule(repoRoot, srcDir, segs.slice(0, len));
      if (hit) return hit;
    }
  } else if (clean.startsWith('super::')) {
    const baseDir = path.dirname(path.dirname(absFile));
    const segs = clean
      .slice('super::'.length)
      .split('::')
      .map((s) => s.replace(/\{.*$/, '').trim())
      .filter((s) => s && s !== '*');
    for (let len = segs.length; len >= 1; len--) {
      const hit = tryResolveRustModule(repoRoot, baseDir, segs.slice(0, len));
      if (hit) return hit;
    }
  } else if (clean.startsWith('self::')) {
    const baseDir = path.dirname(absFile);
    const segs = clean
      .slice('self::'.length)
      .split('::')
      .map((s) => s.replace(/\{.*$/, '').trim())
      .filter((s) => s && s !== '*');
    for (let len = segs.length; len >= 1; len--) {
      const hit = tryResolveRustModule(repoRoot, baseDir, segs.slice(0, len));
      if (hit) return hit;
    }
  }
  return null;
}

function collectRustLoopIo(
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
      node.type === 'for_expression' ||
      node.type === 'while_expression' ||
      node.type === 'loop_expression';
    if (inLoop && (node.type === 'call_expression' || node.type === 'macro_invocation')) {
      const text = node.text;
      const line = node.startPosition.row + 1;
      if (!seenLines.has(line) && RS_IO_RE.test(text)) {
        seenLines.add(line);
        out.push({
          symbolFqn,
          line,
          ioKind: /reqwest|\.get\(|\.post\(|\.send\(/.test(text) ? 'http' : 'db_query',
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

export async function extractRustFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang = 'rust',
): Promise<ExtractedFileRecord> {
  const absFile = path.join(repoRoot, relPath);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const entities: ExtractedEntity[] = [];
  const loopIoSites: ExtractedLoopIo[] = [];
  const seenIoLines = new Set<number>();
  let parseError: string | null = null;

  const parsed = await parseSource('rust', source);
  try {
    const root = parsed.tree.rootNode;
    if (root.hasError) {
      parseError = 'Rust syntax error detected by tree-sitter WASM parser.';
    }

    const handleFn = (fnNode: SyntaxNode, implType?: string, isRoute = false): void => {
      const nameNode = fnNode.childForFieldName('name');
      if (!nameNode) return;
      const name = nameNode.text;
      const paramsNode = fnNode.childForFieldName('parameters');
      const retNode = fnNode.childForFieldName('return_type');
      const bodyNode = fnNode.childForFieldName('body');
      const isPub = fnNode.children.some((c) => c.type === 'visibility_modifier');
      const isAsync = fnNode.children.some((c) => c.type === 'function_modifiers' && c.text.includes('async'));
      const startLine = fnNode.startPosition.row + 1;
      const endLine = fnNode.endPosition.row + 1;
      const loc = Math.max(1, endLine - startLine + 1);
      const fqn = implType ? `${relPath}#${implType}::${name}` : `${relPath}#${name}`;
      const bodyHash = bodyNode ? sha1Hex(bodyNode.text.replace(/\s+/g, '')).slice(0, 16) : undefined;
      let normAstHash: string | undefined;
      let shingles: string[] | undefined;
      let lshBands: string | undefined;
      if (bodyNode && loc >= 4) {
        const tokens = normalizedWasmAstTokens(bodyNode, RS_IDENT_TYPES);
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
        kind: isRoute ? 'route' : implType ? 'method' : 'function',
        signature: `${isPub ? 'pub ' : ''}${isAsync ? 'async ' : ''}fn ${name}${paramsNode?.text ?? '()'}${retNode ? ` -> ${retNode.text}` : ''}`.slice(0, 180),
        startLine,
        endLine,
        isExported: isPub,
        bodyHash,
        normAstHash,
        shingles,
        lshBands,
        loc,
      });

      if (bodyNode) {
        collectRustLoopIo(bodyNode, fqn, false, loopIoSites, seenIoLines);
        const callStack: SyntaxNode[] = [bodyNode];
        const seenFnCalls = new Set<string>();
        while (callStack.length > 0) {
          const cn = callStack.pop()!;
          if (cn.type === 'call_expression') {
            const fnExpr = cn.childForFieldName('function');
            let callTarget: string | null = null;
            if (fnExpr?.type === 'field_expression') {
              const val = fnExpr.childForFieldName('value');
              const fld = fnExpr.childForFieldName('field');
              if (fld?.type === 'field_identifier') {
                if (val?.type === 'identifier') {
                  callTarget = `${val.text}.${fld.text}`;
                } else if (val?.type === 'field_expression') {
                  const innerFld = val.childForFieldName('field');
                  callTarget = innerFld?.type === 'field_identifier' ? `${innerFld.text}.${fld.text}` : fld.text;
                } else if (val?.type === 'call_expression') {
                  callTarget = fld.text;
                }
              }
            } else if (fnExpr?.type === 'scoped_identifier') {
              callTarget = fnExpr.text;
            }
            if (callTarget) {
              const line = cn.startPosition.row + 1;
              const ck = `${callTarget}:${line}`;
              if (!seenFnCalls.has(ck)) {
                seenFnCalls.add(ck);
                edges.push({
                  fromSymbolFqn: fqn,
                  toFqn: callTarget,
                  kind: 'calls',
                  confidence: 'extracted',
                  line,
                });
              }
            }
          }
          for (let ci = cn.namedChildCount - 1; ci >= 0; ci--) {
            const child = cn.namedChild(ci);
            if (child) callStack.push(child);
          }
        }
      }
    };

    const stack: Array<{ node: SyntaxNode; implType?: string }> = [{ node: root }];
    while (stack.length > 0) {
      const { node, implType } = stack.pop()!;
      if (node.type === 'mod_item') {
        const nameNode = node.childForFieldName('name');
        const bodyNode = node.childForFieldName('body');
        if (nameNode && !bodyNode) {
          const baseDir = path.dirname(absFile);
          const target =
            tryResolveRustModule(repoRoot, baseDir, [nameNode.text]) ??
            tryResolveRustModule(repoRoot, path.join(baseDir, path.basename(absFile, '.rs')), [nameNode.text]);
          if (target) {
            edges.push({
              toFqPath: target,
              toFqn: `mod ${nameNode.text}`,
              kind: 'imports',
              line: node.startPosition.row + 1,
            });
          }
          continue;
        }
      }

      if (node.type === 'use_declaration') {
        const target = resolveRustUsePath(repoRoot, absFile, node.text);
        if (target && target !== relPath) {
          edges.push({
            toFqPath: target,
            toFqn: node.text.replace(/;$/, '').trim(),
            kind: 'imports',
            line: node.startPosition.row + 1,
          });
        }
        continue;
      }

      if (node.type === 'struct_item' || node.type === 'enum_item' || node.type === 'trait_item') {
        const nameNode = node.childForFieldName('name');
        if (nameNode) {
          const isPub = node.children.some((c) => c.type === 'visibility_modifier');
          const startLine = node.startPosition.row + 1;
          const endLine = node.endPosition.row + 1;
          const kind: ExtractedSymbol['kind'] =
            node.type === 'trait_item' ? 'interface' : 'struct';
          symbols.push({
            fqn: `${relPath}#${nameNode.text}`,
            name: nameNode.text,
            kind,
            signature: `${isPub ? 'pub ' : ''}${node.type.replace('_item', '')} ${nameNode.text}`,
            startLine,
            endLine,
            isExported: isPub,
            loc: Math.max(1, endLine - startLine + 1),
          });
          if (node.type === 'struct_item') {
            const bodyNode = node.childForFieldName('body');
            if (bodyNode?.type === 'field_declaration_list') {
              const fields: ExtractedEntityField[] = [];
              for (let i = 0; i < bodyNode.namedChildCount; i++) {
                const fd = bodyNode.namedChild(i);
                if (!fd || fd.type !== 'field_declaration') continue;
                const fn = fd.childForFieldName('name');
                const ft = fd.childForFieldName('type');
                if (!fn || !ft) continue;
                const typeText = ft.text.trim();
                fields.push({
                  name: fn.text,
                  type: typeText,
                  required: !typeText.startsWith('Option<'),
                });
              }
              if (fields.length >= 2) {
                entities.push({
                  name: nameNode.text,
                  normName: normalizeEntityName(nameNode.text),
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

      if (node.type === 'impl_item') {
        const typeNode = node.childForFieldName('type');
        const bodyNode = node.childForFieldName('body');
        const owner = typeNode?.text.replace(/<.*>$/, '') ?? undefined;
        if (bodyNode) {
          for (let i = 0; i < bodyNode.namedChildCount; i++) {
            const ch = bodyNode.namedChild(i);
            if (ch?.type === 'function_item') handleFn(ch, owner, false);
          }
        }
        continue;
      }

      if (node.type === 'function_item') {
        const prev = node.previousNamedSibling;
        const isRoute = prev?.type === 'attribute_item' && RS_ROUTE_ATTR_RE.test(prev.text);
        handleFn(node, implType, isRoute);
        continue;
      }

      for (let i = node.namedChildCount - 1; i >= 0; i--) {
        const ch = node.namedChild(i);
        if (ch) stack.push({ node: ch, implType });
      }
    }
  } finally {
    parsed.dispose();
  }

  // Emit synthetic `ipc:<cmd>` route symbols for Tauri commands so TS/JS invoke("cmd") links across languages.
  const srcLines = source.split(/\r?\n/);
  for (let i = 0; i < srcLines.length; i++) {
    if (!/#\[\s*tauri::command\b/.test(srcLines[i]!)) continue;
    for (let j = i + 1; j < Math.min(srcLines.length, i + 5); j++) {
      const fnM = /(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(srcLines[j]!);
      if (fnM?.[1]) {
        const cmdName = fnM[1];
        symbols.push({
          fqn: `ipc:${cmdName}`,
          name: `ipc:${cmdName}`,
          kind: 'route',
          signature: `#[tauri::command] fn ${cmdName}`,
          startLine: j + 1,
          endLine: j + 1,
          isExported: true,
          loc: 1,
        });
        break;
      }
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
    entityRelations: [],
    loopIoSites,
  };
}
