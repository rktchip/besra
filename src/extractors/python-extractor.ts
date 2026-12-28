import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { isExistingDirCached, isExistingFileCached } from '../core/file-probe-cache.js';
import { inferLayer, toPosixRelPath, type SupportedLang } from '../core/paths.js';
import { extractPythonOrmEntities } from './entities/sqlalchemy-django.js';
import {
  computeNormalizedAstHash,
  computeShinglesAndBands,
  countLines,
  normalizeEntityName,
  normalizedWasmAstTokens,
  sha1Hex,
  type ExtractedCallSite,
  type ExtractedEdge,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedEntityRelation,
  type ExtractedFileRecord,
  type ExtractedHygieneIssue,
  type ExtractedLoopIo,
  type ExtractedReexport,
  type ExtractedSymbol,
  type SymbolParamSpec,
} from './protocol.js';
import { parseSource } from './wasm-loader.js';

const PY_IO_RE =
  /(?:\b(?:cursor|conn|connection|session|db|engine)\.(?:execute|executemany|query|scalar|scalars|fetch|fetchone|fetchall)\s*\(|\b\.objects\.(?:get|filter|create|all|first|update|delete)\s*\(|\b(?:requests|httpx|aiohttp|urllib\.request)\.(?:get|post|put|delete|patch|urlopen|request)\s*\(|\b(?:openai|anthropic|client\.chat|client\.messages)\b)/;

const PY_ROUTE_DECORATOR_RE = /\.(?:get|post|put|delete|patch|route|api_view)\s*\(/;
const PY_MCP_TOOL_DECORATOR_RE = /\b(?:mcp|server)\.tool\b/;
const PY_IDENT_TYPES = new Set(['identifier']);

const dirRootsCache = new Map<string, string[]>();
const absModuleCache = new Map<string, string | null>();
const MAX_PY_CACHE = 8192;

function getPythonSearchRoots(repoRoot: string, absFile: string): string[] {
  const resolvedRoot = path.resolve(repoRoot);
  const fileDir = path.dirname(absFile);
  const cacheKey = `${resolvedRoot}\u0000${fileDir}`;
  const hit = dirRootsCache.get(cacheKey);
  if (hit) return hit;

  const roots = new Set<string>();
  let dir = fileDir;
  while (true) {
    for (const marker of ['pyproject.toml', 'setup.cfg', 'setup.py']) {
      if (isExistingFileCached(path.join(dir, marker))) {
        roots.add(dir);
        for (const sub of ['src', 'lib', 'python']) {
          const subDir = path.join(dir, sub);
          if (isExistingDirCached(subDir)) roots.add(subDir);
        }
      }
    }
    if (isExistingFileCached(path.join(dir, '__init__.py'))) {
      const parent = path.dirname(dir);
      if (parent.length >= resolvedRoot.length && !isExistingFileCached(path.join(parent, '__init__.py'))) {
        roots.add(parent);
      }
    }
    if (dir === resolvedRoot || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  roots.add(resolvedRoot);
  for (const sub of ['src', 'lib', 'python']) {
    const rootSub = path.join(resolvedRoot, sub);
    if (isExistingDirCached(rootSub)) roots.add(rootSub);
  }
  if (!isExistingFileCached(path.join(fileDir, '__init__.py'))) {
    roots.add(fileDir);
  }
  const list = [...roots];
  if (dirRootsCache.size >= MAX_PY_CACHE) dirRootsCache.clear();
  dirRootsCache.set(cacheKey, list);
  return list;
}

function tryResolveModuleFile(baseDir: string, modulePath: string): string | null {
  const segs = modulePath.split('.').filter(Boolean);
  const joined = segs.length > 0 ? path.join(baseDir, ...segs) : baseDir;
  for (const candidate of [`${joined}.py`, `${joined}.pyi`, path.join(joined, '__init__.py')]) {
    if (isExistingFileCached(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function resolvePythonImport(
  repoRoot: string,
  absFile: string,
  moduleSpec: string,
  dotPrefixCount: number,
  importedNames: readonly string[] = [],
): string | null {
  if (dotPrefixCount > 0) {
    let baseDir = path.dirname(absFile);
    for (let i = 1; i < dotPrefixCount; i++) {
      baseDir = path.dirname(baseDir);
    }
    for (const name of importedNames) {
      const sub = tryResolveModuleFile(baseDir, moduleSpec ? `${moduleSpec}.${name}` : name);
      if (sub) {
        try {
          return toPosixRelPath(repoRoot, sub);
        } catch {
          return null;
        }
      }
    }
    if (moduleSpec) {
      const direct = tryResolveModuleFile(baseDir, moduleSpec);
      if (direct) {
        try {
          return toPosixRelPath(repoRoot, direct);
        } catch {
          return null;
        }
      }
    }
    const initFallback = tryResolveModuleFile(baseDir, '');
    if (initFallback) {
      try {
        return toPosixRelPath(repoRoot, initFallback);
      } catch {
        return null;
      }
    }
    return null;
  }

  if (!moduleSpec) return null;
  const resolvedRoot = path.resolve(repoRoot);
  const fileDir = path.dirname(absFile);
  const modCacheKey = `${resolvedRoot}\u0000${fileDir}\u0000${moduleSpec}`;
  if (absModuleCache.has(modCacheKey)) return absModuleCache.get(modCacheKey)!;
  const roots = getPythonSearchRoots(repoRoot, absFile);
  let found: string | null = null;
  for (const root of roots) {
    const direct = tryResolveModuleFile(root, moduleSpec);
    if (direct) {
      try {
        found = toPosixRelPath(repoRoot, direct);
      } catch {
        found = null;
      }
      break;
    }
  }
  if (absModuleCache.size >= MAX_PY_CACHE) absModuleCache.clear();
  absModuleCache.set(modCacheKey, found);
  return found;
}

function isTypeCheckingIf(node: SyntaxNode): boolean {
  if (node.type !== 'if_statement') return false;
  const cond = node.childForFieldName('condition');
  if (!cond) return false;
  const text = cond.text.replace(/\s+/g, '');
  return text === 'TYPE_CHECKING' || text.endsWith('.TYPE_CHECKING');
}

function classifyIoKind(text: string): ExtractedLoopIo['ioKind'] {
  if (/openai|anthropic|client\.chat|client\.messages/.test(text)) return 'llm';
  if (/requests|httpx|aiohttp|urllib/.test(text)) return 'http';
  if (/\.objects\./.test(text)) return 'orm_lazy';
  return 'db_query';
}

function collectLoopIo(
  rootNode: SyntaxNode,
  symbolFqn: string | undefined,
  initialInLoop: boolean,
  out: ExtractedLoopIo[],
  seenLines: Set<number>,
): void {
  const stack: Array<{ node: SyntaxNode; inLoop: boolean }> = [{ node: rootNode, inLoop: initialInLoop }];
  while (stack.length > 0) {
    const { node, inLoop } = stack.pop()!;
    const isLoop = node.type === 'for_statement' || node.type === 'while_statement';
    if (inLoop && node.type === 'call') {
      const text = node.text;
      const line = node.startPosition.row + 1;
      if (!seenLines.has(line) && PY_IO_RE.test(text)) {
        seenLines.add(line);
        out.push({
          symbolFqn,
          line,
          ioKind: classifyIoKind(text),
          snippet: text.replace(/\s+/g, ' ').slice(0, 120),
        });
      }
    }
    const nextInLoop = inLoop || isLoop;
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push({ node: child, inLoop: nextInLoop });
    }
  }
}

export async function extractPythonFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang = 'python',
): Promise<ExtractedFileRecord> {
  const absFile = path.join(repoRoot, relPath);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const dtoEntities: ExtractedEntity[] = [];
  const loopIoSites: ExtractedLoopIo[] = [];
  const callSites: ExtractedCallSite[] = [];
  const hygieneIssues: ExtractedHygieneIssue[] = [];
  const reexports: ExtractedReexport[] = [];
  const seenCallEdges = new Set<string>();
  const isInitFile = relPath.toLowerCase().endsWith('__init__.py');
  const seenIoLines = new Set<number>();
  // Map local alias -> { file, name? } for cross-file call site checks (zero python3 subprocess).
  const importedFns = new Map<string, { file: string; name: string }>();
  const importedMods = new Map<string, string>();
  let parseError: string | null = null;

  const extractPyParamSpec = (paramsNode: SyntaxNode | null, isMethod: boolean): SymbolParamSpec => {
    const params: string[] = [];
    let minArgs = 0;
    let hasStarArgs = false;
    let hasKwargs = false;
    if (paramsNode) {
      let seenPos = 0;
      for (let i = 0; i < paramsNode.namedChildCount; i++) {
        const ch = paramsNode.namedChild(i);
        if (!ch) continue;
        if (ch.type === 'list_splat_pattern') {
          hasStarArgs = true;
          continue;
        }
        if (ch.type === 'dictionary_splat_pattern') {
          hasKwargs = true;
          continue;
        }
        if (ch.type === 'identifier') {
          if (isMethod && seenPos === 0 && (ch.text === 'self' || ch.text === 'cls')) {
            seenPos++;
            continue;
          }
          params.push(ch.text);
          minArgs++;
          seenPos++;
        } else if (ch.type === 'typed_parameter') {
          const idNode = ch.namedChildren.find((c) => c.type === 'identifier');
          const hasSplat = ch.children.some((c) => c.type === '*');
          const hasDoubleSplat = ch.children.some((c) => c.type === '**');
          if (hasDoubleSplat) {
            hasKwargs = true;
            continue;
          }
          if (hasSplat) {
            hasStarArgs = true;
            continue;
          }
          if (idNode) {
            if (isMethod && seenPos === 0 && (idNode.text === 'self' || idNode.text === 'cls')) {
              seenPos++;
              continue;
            }
            params.push(idNode.text);
            minArgs++;
            seenPos++;
          }
        } else if (ch.type === 'default_parameter' || ch.type === 'typed_default_parameter') {
          const nmNode = ch.childForFieldName('name');
          if (nmNode) {
            if (isMethod && seenPos === 0 && (nmNode.text === 'self' || nmNode.text === 'cls')) {
              seenPos++;
              continue;
            }
            params.push(nmNode.text);
            seenPos++;
          }
        }
      }
    }
    return {
      params,
      minArgs,
      maxArgs: hasStarArgs ? null : params.length,
      hasKwargs,
    };
  };

  const collectPyCallSites = (rootNode: SyntaxNode): void => {
    const stack: Array<{ node: SyntaxNode; ownerClass?: string }> = [{ node: rootNode }];
    while (stack.length > 0) {
      const { node, ownerClass } = stack.pop()!;
      let nextClass = ownerClass;
      if (node.type === 'class_definition') {
        nextClass = node.childForFieldName('name')?.text ?? ownerClass;
      }
      if (node.type === 'call') {
        const fnNode = node.childForFieldName('function');
        const argsNode = node.childForFieldName('arguments');
        let target: { file: string; name: string } | null = null;
        if (fnNode?.type === 'identifier') {
          target = importedFns.get(fnNode.text) ?? null;
        } else if (fnNode?.type === 'attribute') {
          const obj = fnNode.childForFieldName('object');
          const attr = fnNode.childForFieldName('attribute');
          if (obj?.type === 'identifier' && attr?.type === 'identifier') {
            if (obj.text === 'self' && nextClass) {
              target = { file: relPath, name: `${relPath}#${nextClass}.${attr.text}` };
            } else {
              const modFile = importedMods.get(obj.text);
              if (modFile) target = { file: modFile, name: attr.text };
            }
          }
        }
        // Dynamic importlib.import_module("pkg.mod") detection
        if (fnNode?.type === 'attribute' && argsNode) {
          const obj = fnNode.childForFieldName('object');
          const attr = fnNode.childForFieldName('attribute');
          if (obj?.text === 'importlib' && attr?.text === 'import_module') {
            const first = argsNode.namedChild(0);
            const spec = first?.text.replace(/^["']|["']$/g, '') ?? '';
            if (spec && !spec.includes('$')) {
              const dynTarget = resolvePythonImport(repoRoot, absFile, spec, 0);
              if (dynTarget) {
                edges.push({ toFqPath: dynTarget, toFqn: spec, kind: 'imports', confidence: 'inferred', line: node.startPosition.row + 1 });
              }
            }
          }
        }
        if (target && argsNode) {
          let positionalCount = 0;
          const keywordNames: string[] = [];
          let hasStarArgs = false;
          let hasDoubleStar = false;
          for (let i = 0; i < argsNode.namedChildCount; i++) {
            const arg = argsNode.namedChild(i);
            if (!arg) continue;
            if (arg.type === 'keyword_argument') {
              const kn = arg.childForFieldName('name');
              if (kn) keywordNames.push(kn.text);
            } else if (arg.type === 'list_splat') {
              hasStarArgs = true;
            } else if (arg.type === 'dictionary_splat') {
              hasDoubleStar = true;
            } else {
              positionalCount++;
            }
          }
          callSites.push({
            calleeName: target.name,
            calleeFilePath: target.file,
            positionalCount,
            keywordNames,
            hasStarArgs,
            hasDoubleStar,
            line: node.startPosition.row + 1,
          });
          const ck = `${target.file}#${target.name}`;
          if (!seenCallEdges.has(ck)) {
            seenCallEdges.add(ck);
            edges.push({
              toFqPath: target.file,
              toFqn: target.name,
              kind: 'calls',
              confidence: 'extracted',
              line: node.startPosition.row + 1,
            });
          }
        } else if (!target && fnNode?.type === 'attribute') {
          const obj = fnNode.childForFieldName('object');
          const attr = fnNode.childForFieldName('attribute');
          if (attr?.type === 'identifier') {
            let callTarget: string | null = null;
            if (obj?.type === 'identifier') {
              callTarget = `${obj.text}.${attr.text}`;
            } else if (obj?.type === 'attribute') {
              const innerAttr = obj.childForFieldName('attribute');
              callTarget = innerAttr?.type === 'identifier' ? `${innerAttr.text}.${attr.text}` : attr.text;
            } else if (obj?.type === 'call') {
              callTarget = attr.text;
            }
            if (callTarget) {
              const line = node.startPosition.row + 1;
              const ck = `recv:${callTarget}:${line}`;
              if (!seenCallEdges.has(ck)) {
                seenCallEdges.add(ck);
                edges.push({
                  toFqn: callTarget,
                  kind: 'calls',
                  confidence: 'extracted',
                  line,
                });
              }
            }
          }
        }
      }
      if (node.type === 'except_clause') {
        const block = node.namedChildren.find((c) => c.type === 'block');
        if (block && block.namedChildCount > 0) {
          const nonTrivia = block.namedChildren.filter((c) => c.type !== 'comment');
          const onlyPass =
            nonTrivia.length === 1 &&
            (nonTrivia[0]!.type === 'pass_statement' ||
              (nonTrivia[0]!.type === 'expression_statement' && nonTrivia[0]!.text.trim() === '...'));
          if (onlyPass && !/besra-ignore|allow-swallow/i.test(node.text)) {
            hygieneIssues.push({
              kind: 'swallowed_error',
              line: node.startPosition.row + 1,
              snippet: node.text.replace(/\s+/g, ' ').slice(0, 100),
            });
          }
        }
      }
      for (let i = node.namedChildCount - 1; i >= 0; i--) {
        const ch = node.namedChild(i);
        if (ch) stack.push({ node: ch, ownerClass: nextClass });
      }
    }
  };

  const parsed = await parseSource('python', source);
  try {
    const root = parsed.tree.rootNode;
    if (root.hasError) {
      parseError = 'Python syntax error detected by tree-sitter WASM parser.';
    }

    const recordImport = (toRel: string | null, rawSpec: string, line: number): void => {
      edges.push({
        toFqPath: toRel ?? undefined,
        toFqn: rawSpec,
        kind: 'imports',
        line,
      });
    };

    const handleFunction = (
      fnNode: SyntaxNode,
      decorators: string[],
      ownerClass?: string,
    ): void => {
      const nameNode = fnNode.childForFieldName('name');
      if (!nameNode) return;
      const name = nameNode.text;
      const paramsNode = fnNode.childForFieldName('parameters');
      const retNode = fnNode.childForFieldName('return_type');
      const bodyNode = fnNode.childForFieldName('body');
      const isAsync = fnNode.children.some((c) => c.type === 'async');
      const startLine = fnNode.startPosition.row + 1;
      const endLine = fnNode.endPosition.row + 1;
      const loc = Math.max(1, endLine - startLine + 1);
      const fqn = ownerClass ? `${relPath}#${ownerClass}.${name}` : `${relPath}#${name}`;

      let kind: ExtractedSymbol['kind'] = ownerClass ? 'method' : 'function';
      if (decorators.some((d) => PY_MCP_TOOL_DECORATOR_RE.test(d))) kind = 'ai_tool';
      else if (decorators.some((d) => PY_ROUTE_DECORATOR_RE.test(d))) kind = 'route';

      const bodyHash = bodyNode ? sha1Hex(bodyNode.text.replace(/\s+/g, '')).slice(0, 16) : undefined;
      let normAstHash: string | undefined;
      let shingles: string[] | undefined;
      let lshBands: string | undefined;
      if (bodyNode && loc >= 4) {
        const tokens = normalizedWasmAstTokens(bodyNode, PY_IDENT_TYPES);
        normAstHash = computeNormalizedAstHash(tokens);
        if (loc >= 15) {
          const sh = computeShinglesAndBands(tokens);
          if (sh) {
            shingles = sh.shingles;
            lshBands = sh.lshBands;
          }
        }
      }

      const isStaticMethod = decorators.some((d) => /^@staticmethod\b/.test(d.trim()));
      const isClassMethod = decorators.some((d) => /^@classmethod\b/.test(d.trim()));
      const isProperty = decorators.some((d) => /^@property\b|^@[A-Za-z_][A-Za-z0-9_]*\.setter\b/.test(d.trim()));
      const hasMutatingDecorator = decorators.some((d) => {
        const t = d.trim();
        return !/^@(?:staticmethod|classmethod|lru_cache|cache|override|dataclass|property|[A-Za-z_]+\.setter)\b/.test(t) &&
          !PY_ROUTE_DECORATOR_RE.test(t) &&
          !PY_MCP_TOOL_DECORATOR_RE.test(t);
      });
      const stripSelfOrCls = isStaticMethod ? false : isClassMethod ? true : Boolean(ownerClass);

      symbols.push({
        fqn,
        name,
        kind,
        signature: `${isAsync ? 'async ' : ''}def ${name}${paramsNode?.text ?? '()'}${retNode ? ` -> ${retNode.text}` : ''}`.slice(0, 180),
        startLine,
        endLine,
        isExported: !name.startsWith('_'),
        bodyHash,
        normAstHash,
        shingles,
        lshBands,
        loc,
        paramSpec: isProperty || hasMutatingDecorator ? undefined : extractPyParamSpec(paramsNode, stripSelfOrCls),
      });

      if (bodyNode) {
        collectLoopIo(bodyNode, fqn, false, loopIoSites, seenIoLines);
      }
    };

    const handleClass = (clsNode: SyntaxNode, decorators: string[]): void => {
      const nameNode = clsNode.childForFieldName('name');
      if (!nameNode) return;
      const name = nameNode.text;
      const superNode = clsNode.childForFieldName('superclasses');
      const superText = superNode?.text ?? '';
      const startLine = clsNode.startPosition.row + 1;
      const endLine = clsNode.endPosition.row + 1;
      const isDto =
        decorators.some((d) => /\bdataclass\b/.test(d)) ||
        /\b(?:BaseModel|TypedDict|NamedTuple)\b/.test(superText);
      const fqn = `${relPath}#${name}`;

      symbols.push({
        fqn,
        name,
        kind: isDto ? 'dto' : 'class',
        signature: `class ${name}${superText}`.slice(0, 180),
        startLine,
        endLine,
        isExported: !name.startsWith('_'),
        loc: Math.max(1, endLine - startLine + 1),
      });

      const bodyNode = clsNode.childForFieldName('body');
      if (bodyNode) {
        if (isDto) {
          const dtoFields: ExtractedEntityField[] = [];
          for (let i = 0; i < bodyNode.namedChildCount; i++) {
            const stmt = bodyNode.namedChild(i);
            if (!stmt || stmt.type !== 'expression_statement') continue;
            const assign = stmt.namedChild(0);
            if (!assign || assign.type !== 'assignment') continue;
            const left = assign.childForFieldName('left');
            const typeNode = assign.childForFieldName('type');
            if (!left || left.type !== 'identifier' || !typeNode) continue;
            const right = assign.childForFieldName('right');
            const typeText = typeNode.text.trim();
            dtoFields.push({
              name: left.text,
              type: typeText,
              required: !right && !/\bOptional\[|\|\s*None\b/.test(typeText),
            });
          }
          if (dtoFields.length >= 2) {
            dtoEntities.push({
              name,
              normName: normalizeEntityName(name),
              sourceKind: 'api_dto',
              startLine,
              endLine,
              fields: dtoFields,
            });
          }
        }
        for (let i = 0; i < bodyNode.namedChildCount; i++) {
          const child = bodyNode.namedChild(i);
          if (!child) continue;
          if (child.type === 'function_definition') {
            handleFunction(child, [], name);
          } else if (child.type === 'decorated_definition') {
            const decs = child.namedChildren.filter((c) => c.type === 'decorator').map((c) => c.text);
            const inner = child.childForFieldName('definition');
            if (inner?.type === 'function_definition') handleFunction(inner, decs, name);
          }
        }
      }
    };

    const stack: Array<{ node: SyntaxNode; inTypeChecking: boolean }> = [
      { node: root, inTypeChecking: false },
    ];
    while (stack.length > 0) {
      const { node, inTypeChecking } = stack.pop()!;
      if (isTypeCheckingIf(node)) {
        const alt = node.childForFieldName('alternative');
        if (alt) stack.push({ node: alt, inTypeChecking });
        const body = node.childForFieldName('consequence');
        if (body) stack.push({ node: body, inTypeChecking: true });
        continue;
      }

      if (node.type === 'import_statement') {
        if (!inTypeChecking) {
          for (let i = 0; i < node.namedChildCount; i++) {
            const ch = node.namedChild(i);
            if (!ch) continue;
            const modName =
              ch.type === 'aliased_import' ? ch.childForFieldName('name')?.text : ch.text;
            const aliasName =
              ch.type === 'aliased_import'
                ? ch.childForFieldName('alias')?.text
                : modName?.split('.').pop();
            if (!modName) continue;
            const target = resolvePythonImport(repoRoot, absFile, modName, 0);
            if (target) {
              recordImport(target, modName, node.startPosition.row + 1);
              if (aliasName) importedMods.set(aliasName, target);
            }
          }
        }
        continue;
      }

      if (node.type === 'import_from_statement') {
        if (!inTypeChecking) {
          const modNode = node.childForFieldName('module_name');
          let dotCount = 0;
          let modSpec = '';
          if (modNode) {
            if (modNode.type === 'relative_import') {
              const prefix = modNode.namedChildren.find((c) => c.type === 'import_prefix');
              dotCount = prefix ? prefix.text.length : 1;
              const dotted = modNode.namedChildren.find((c) => c.type === 'dotted_name');
              modSpec = dotted?.text ?? '';
            } else {
              modSpec = modNode.text;
            }
          }
          const importedNames: string[] = [];
          const importedPairs: Array<{ orig: string; local: string }> = [];
          for (let i = 0; i < node.namedChildCount; i++) {
            const ch = node.namedChild(i);
            if (!ch || ch === modNode) continue;
            if (ch.type === 'dotted_name') {
              importedNames.push(ch.text);
              importedPairs.push({ orig: ch.text, local: ch.text });
            } else if (ch.type === 'aliased_import') {
              const nm = ch.childForFieldName('name')?.text;
              const al = ch.childForFieldName('alias')?.text ?? nm;
              if (nm) {
                importedNames.push(nm);
                importedPairs.push({ orig: nm, local: al ?? nm });
              }
            }
          }
          const rawSpec = `${'.'.repeat(dotCount)}${modSpec}`;
          const target = resolvePythonImport(repoRoot, absFile, modSpec, dotCount, importedNames);
          if (target) {
            recordImport(target, rawSpec || importedNames[0] || '', node.startPosition.row + 1);
            for (const pair of importedPairs) {
              const subTarget = resolvePythonImport(repoRoot, absFile, modSpec, dotCount, [pair.orig]);
              if (subTarget && subTarget.endsWith(`/${pair.orig}.py`)) {
                importedMods.set(pair.local, subTarget);
              } else {
                importedFns.set(pair.local, { file: target, name: pair.orig });
              }
              if (isInitFile) {
                reexports.push({
                  exportName: pair.local,
                  targetFilePath: subTarget ?? target,
                  origName: pair.orig,
                  isStar: false,
                  line: node.startPosition.row + 1,
                });
              }
            }
            if (isInitFile && node.children.some((c) => c.type === 'wildcard_import')) {
              reexports.push({
                exportName: '*',
                targetFilePath: target,
                origName: '*',
                isStar: true,
                line: node.startPosition.row + 1,
              });
            }
          }
        }
        continue;
      }

      if (node.type === 'decorated_definition') {
        const decs = node.namedChildren.filter((c) => c.type === 'decorator').map((c) => c.text);
        const inner = node.childForFieldName('definition');
        if (inner?.type === 'function_definition') {
          handleFunction(inner, decs);
          continue;
        }
        if (inner?.type === 'class_definition') {
          handleClass(inner, decs);
          continue;
        }
      }

      if (node.type === 'function_definition') {
        handleFunction(node, []);
        continue;
      }

      if (node.type === 'class_definition') {
        handleClass(node, []);
        continue;
      }

      if (node.type === 'expression_statement' && node.parent?.type === 'module') {
        const assign = node.namedChild(0);
        if (assign?.type === 'assignment') {
          const left = assign.childForFieldName('left');
          const right = assign.childForFieldName('right');
          if (left?.type === 'identifier' && left.text === '__all__' && right) {
            const nameRe = /["']([A-Za-z_][A-Za-z0-9_]*)["']/g;
            let am: RegExpExecArray | null;
            while ((am = nameRe.exec(right.text)) !== null) {
              const exported = am[1]!;
              const imp = importedFns.get(exported);
              if (imp) {
                reexports.push({
                  exportName: exported,
                  targetFilePath: imp.file,
                  origName: imp.name,
                  isStar: false,
                  line: assign.startPosition.row + 1,
                });
              }
            }
          } else if (left?.type === 'identifier' && /^[A-Z][A-Z0-9_]{2,}$/.test(left.text)) {
            const rawVal = right?.text.trim();
            const constValue =
              rawVal && /^(?:-?\d+(?:\.\d+)?|["'][^"']*["']|True|False)$/.test(rawVal)
                ? rawVal
                : undefined;
            symbols.push({
              fqn: `${relPath}#${left.text}`,
              name: left.text,
              kind: 'constant',
              signature: assign.text.slice(0, 120),
              startLine: assign.startPosition.row + 1,
              endLine: assign.endPosition.row + 1,
              isExported: true,
              loc: 1,
              constValue,
            });
          }
        }
      }

      for (let i = node.namedChildCount - 1; i >= 0; i--) {
        const child = node.namedChild(i);
        if (child) stack.push({ node: child, inTypeChecking });
      }
    }
    collectPyCallSites(root);
  } finally {
    parsed.dispose();
  }

  let entities: ExtractedEntity[] = [];
  let entityRelations: ExtractedEntityRelation[] = [];
  const ormResult = extractPythonOrmEntities(relPath, source);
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
    callSites,
    hygieneIssues,
    reexports,
  };
}
