import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { inferLayer, toPosixRelPath, type SupportedLang } from '../core/paths.js';
import {
  computeNormalizedAstHash,
  computeShinglesAndBands,
  countLines,
  normalizedWasmAstTokens,
  sha1Hex,
  type ExtractedEdge,
  type ExtractedFileRecord,
  type ExtractedLoopIo,
  type ExtractedSymbol,
} from './protocol.js';
import { parseSource } from './wasm-loader.js';

const CPP_IO_RE =
  /(?:\b(?:fopen|fread|fwrite|send|recv|connect|curl_easy_perform|sqlite3_exec|sqlite3_step|PQexec)\s*\()/;
const CPP_IDENT_TYPES = new Set(['identifier', 'type_identifier', 'field_identifier', 'namespace_identifier']);

const compileDbCache = new Map<string, { mtimeMs: number; dirs: string[] }>();

function loadCompileDbIncludes(repoRoot: string): string[] {
  const dbPath = path.join(repoRoot, 'compile_commands.json');
  if (!fs.existsSync(dbPath)) return [];
  try {
    const stat = fs.statSync(dbPath);
    const cached = compileDbCache.get(dbPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.dirs;
    const raw = JSON.parse(fs.readFileSync(dbPath, 'utf8')) as Array<{
      directory?: string;
      command?: string;
      arguments?: string[];
    }>;
    const dirs = new Set<string>();
    for (const entry of raw.slice(0, 200)) {
      const base = entry.directory ?? repoRoot;
      const args = entry.arguments ?? (entry.command ? entry.command.split(/\s+/) : []);
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === '-I' && args[i + 1]) {
          dirs.add(path.resolve(base, args[i + 1]!));
          i++;
        } else if (a.startsWith('-I') && a.length > 2) {
          dirs.add(path.resolve(base, a.slice(2)));
        }
      }
    }
    const list = [...dirs];
    compileDbCache.set(dbPath, { mtimeMs: stat.mtimeMs, dirs: list });
    return list;
  } catch {
    return [];
  }
}

function resolveLocalInclude(repoRoot: string, absFile: string, includeName: string): string | null {
  const fileDir = path.dirname(absFile);
  const candidates = [
    path.join(fileDir, includeName),
    path.join(repoRoot, includeName),
    path.join(repoRoot, 'include', includeName),
    path.join(repoRoot, 'src', includeName),
  ];
  // Also check sibling include/ directory (e.g. cpp/src/foo.cpp -> cpp/include/foo.hpp).
  const parentDir = path.dirname(fileDir);
  candidates.push(path.join(parentDir, 'include', includeName));
  candidates.push(path.join(parentDir, includeName));
  for (const dir of loadCompileDbIncludes(repoRoot)) {
    candidates.push(path.join(dir, includeName));
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      try {
        return toPosixRelPath(repoRoot, cand);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function extractDeclaratorName(node: SyntaxNode | null): string | null {
  if (!node) return null;
  if (
    node.type === 'identifier' ||
    node.type === 'field_identifier' ||
    node.type === 'qualified_identifier' ||
    node.type === 'destructor_name' ||
    node.type === 'operator_name'
  ) {
    return node.text;
  }
  const inner = node.childForFieldName('declarator');
  if (inner) return extractDeclaratorName(inner);
  for (let i = 0; i < node.namedChildCount; i++) {
    const ch = node.namedChild(i);
    if (!ch) continue;
    if (
      ch.type === 'identifier' ||
      ch.type === 'field_identifier' ||
      ch.type === 'qualified_identifier' ||
      ch.type === 'destructor_name' ||
      ch.type === 'operator_name'
    ) {
      return ch.text;
    }
  }
  return null;
}

function collectCppLoopIo(
  node: SyntaxNode,
  symbolFqn: string | undefined,
  inLoop: boolean,
  out: ExtractedLoopIo[],
  seenLines: Set<number>,
): void {
  const isLoop =
    node.type === 'for_statement' ||
    node.type === 'for_range_loop' ||
    node.type === 'while_statement' ||
    node.type === 'do_statement';
  if (inLoop && node.type === 'call_expression') {
    const text = node.text;
    const line = node.startPosition.row + 1;
    if (!seenLines.has(line) && CPP_IO_RE.test(text)) {
      seenLines.add(line);
      out.push({
        symbolFqn,
        line,
        ioKind: /send|recv|connect|curl/i.test(text) ? 'http' : 'db_query',
        snippet: text.replace(/\s+/g, ' ').slice(0, 120),
      });
    }
  }
  for (let i = 0; i < node.namedChildCount; i++) {
    const ch = node.namedChild(i);
    if (ch) collectCppLoopIo(ch, symbolFqn, inLoop || isLoop, out, seenLines);
  }
}

export async function extractCppFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang = 'cpp',
): Promise<ExtractedFileRecord> {
  const absFile = path.join(repoRoot, relPath);
  const grammarId = lang === 'c' ? 'c' : 'cpp';
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const loopIoSites: ExtractedLoopIo[] = [];
  const seenIoLines = new Set<number>();
  let parseError: string | null = null;

  const parsed = await parseSource(grammarId, source);
  try {
    const root = parsed.tree.rootNode;
    if (root.hasError) {
      const isCudaSyntax = /\.(?:cu|cuh)$/i.test(relPath) || /<<<|__global__|__device__|__host__/.test(source);
      parseError = isCudaSyntax
        ? `partial: ${grammarId.toUpperCase()} parser hit CUDA syntax in ${relPath}.`
        : `${grammarId.toUpperCase()} syntax error detected by tree-sitter WASM parser.`;
    }

    const walk = (node: SyntaxNode, nsPrefix: string, ownerType?: string): void => {
      if (node.type === 'preproc_include') {
        const pathNode = node.childForFieldName('path');
        if (pathNode?.type === 'string_literal') {
          const content = pathNode.namedChildren.find((c) => c.type === 'string_content');
          const inc = content?.text ?? pathNode.text.replace(/^"|"$/g, '');
          const target = resolveLocalInclude(repoRoot, absFile, inc);
          if (target && target !== relPath) {
            edges.push({
              toFqPath: target,
              toFqn: inc,
              kind: 'imports',
              line: node.startPosition.row + 1,
            });
          }
        }
        return;
      }

      if (node.type === 'namespace_definition') {
        const nameNode = node.childForFieldName('name');
        const bodyNode = node.childForFieldName('body');
        const nextNs = nameNode ? (nsPrefix ? `${nsPrefix}::${nameNode.text}` : nameNode.text) : nsPrefix;
        if (bodyNode) {
          for (let i = 0; i < bodyNode.namedChildCount; i++) {
            const ch = bodyNode.namedChild(i);
            if (ch) walk(ch, nextNs, ownerType);
          }
        }
        return;
      }

      if (
        node.type === 'class_specifier' ||
        node.type === 'struct_specifier' ||
        node.type === 'enum_specifier'
      ) {
        const nameNode = node.childForFieldName('name');
        const bodyNode = node.childForFieldName('body');
        if (nameNode && bodyNode) {
          const name = nameNode.text;
          const nestedType = ownerType ? `${ownerType}::${name}` : name;
          const fqn = nsPrefix ? `${nsPrefix}::${nestedType}` : nestedType;
          const startLine = node.startPosition.row + 1;
          const endLine = node.endPosition.row + 1;
          symbols.push({
            fqn,
            name,
            kind: node.type === 'class_specifier' ? 'class' : 'struct',
            signature: `${node.type.replace('_specifier', '')} ${name}`,
            startLine,
            endLine,
            isExported: true,
            loc: Math.max(1, endLine - startLine + 1),
          });
          for (let i = 0; i < bodyNode.namedChildCount; i++) {
            const ch = bodyNode.namedChild(i);
            if (ch) walk(ch, nsPrefix, nestedType);
          }
          return;
        }
      }

      if (node.type === 'function_definition') {
        const decl = node.childForFieldName('declarator');
        const bodyNode = node.childForFieldName('body');
        const rawName = extractDeclaratorName(decl);
        if (rawName) {
          const shortName = rawName.split('::').pop() ?? rawName;
          const fqn = rawName.includes('::')
            ? nsPrefix && !rawName.startsWith(`${nsPrefix}::`)
              ? `${nsPrefix}::${rawName}`
              : rawName
            : ownerType
              ? `${nsPrefix ? `${nsPrefix}::` : ''}${ownerType}::${shortName}`
              : `${nsPrefix ? `${nsPrefix}::` : ''}${shortName}`;
          const startLine = node.startPosition.row + 1;
          const endLine = node.endPosition.row + 1;
          const loc = Math.max(1, endLine - startLine + 1);
          const bodyHash = bodyNode ? sha1Hex(bodyNode.text.replace(/\s+/g, '')).slice(0, 16) : undefined;
          let normAstHash: string | undefined;
          let shingles: string[] | undefined;
          let lshBands: string | undefined;
          if (bodyNode && loc >= 4) {
            const tokens = normalizedWasmAstTokens(bodyNode, CPP_IDENT_TYPES);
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
            name: shortName,
            kind: ownerType || rawName.includes('::') ? 'method' : 'function',
            signature: `${rawName}(...)`.slice(0, 180),
            startLine,
            endLine,
            isExported: !source.slice(Math.max(0, node.startIndex - 16), node.startIndex).includes('static'),
            bodyHash,
            normAstHash,
            shingles,
            lshBands,
            loc,
          });
          if (bodyNode) {
            collectCppLoopIo(bodyNode, fqn, false, loopIoSites, seenIoLines);
          }
        }
        return;
      }

      for (let i = 0; i < node.namedChildCount; i++) {
        const ch = node.namedChild(i);
        if (ch) walk(ch, nsPrefix, ownerType);
      }
    };

    walk(root, '');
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
    entities: [],
    entityRelations: [],
    loopIoSites,
  };
}
