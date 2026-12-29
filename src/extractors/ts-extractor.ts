import * as fs from 'node:fs';
import * as path from 'node:path';
import type ts from 'typescript';
import { getTs } from '../core/lazy-ts.js';
import { isExistingFileCached } from '../core/file-probe-cache.js';
import { inferLayer, toPosixRelPath } from '../core/paths.js';
import {
  computeNormalizedAstHash,
  computeShinglesAndBands,
  countLines,
  extractApiCallPathsFromLine,
  normalizeEntityName,
  sha1Hex,
  type BesraTsPrePass,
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

export interface TsExtraExtraction {
  symbols: ExtractedSymbol[];
  edges: ExtractedEdge[];
  entities: ExtractedEntity[];
  entityRelations: ExtractedEntityRelation[];
}

export type TsSourceHook = (
  sf: ts.SourceFile,
  relPath: string,
  importedEntities: ReadonlySet<string>,
) => TsExtraExtraction;

const tsHooks: TsSourceHook[] = [];

export function registerTsSourceHook(hook: TsSourceHook): void {
  if (!tsHooks.includes(hook)) {
    tsHooks.push(hook);
  }
}

interface TsPathAlias {
  prefix: string;
  suffix: string;
  targets: string[];
  baseDir: string;
}

const tsconfigCache = new Map<string, { mtimeMs: number; aliases: TsPathAlias[] }>();

function loadNearestTsAliases(repoRoot: string, absFile: string): TsPathAlias[] {
  let dir = path.dirname(absFile);
  const root = path.resolve(repoRoot);
  while (true) {
    const candidate = path.join(dir, 'tsconfig.json');
    if (isExistingFileCached(candidate)) {
      try {
        const stat = fs.statSync(candidate);
        const cached = tsconfigCache.get(candidate);
        if (cached && cached.mtimeMs === stat.mtimeMs) {
          return cached.aliases;
        }
        const raw = fs.readFileSync(candidate, 'utf8');
        const parsed = getTs().parseConfigFileTextToJson(candidate, raw);
        const co = (parsed.config as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } } | undefined)
          ?.compilerOptions;
        const baseDir = path.resolve(dir, co?.baseUrl ?? '.');
        const aliases: TsPathAlias[] = [];
        if (co?.paths && typeof co.paths === 'object') {
          for (const [pat, targets] of Object.entries(co.paths)) {
            if (!Array.isArray(targets)) continue;
            const star = pat.indexOf('*');
            aliases.push({
              prefix: star >= 0 ? pat.slice(0, star) : pat,
              suffix: star >= 0 ? pat.slice(star + 1) : '',
              targets: targets.filter((t): t is string => typeof t === 'string'),
              baseDir,
            });
          }
        }
        tsconfigCache.set(candidate, { mtimeMs: stat.mtimeMs, aliases });
        return aliases;
      } catch {
        return [];
      }
    }
    if (dir === root || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  return [];
}

function resolveCandidateFile(basePath: string): string | null {
  const tryExts = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.js'];
  for (const ext of tryExts) {
    const full = `${basePath}${ext}`;
    if (isExistingFileCached(full)) {
      return full;
    }
  }
  if (basePath.endsWith('.js') || basePath.endsWith('.mjs') || basePath.endsWith('.cjs')) {
    const stem = basePath.replace(/\.[mc]?js$/, '');
    for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
      const full = `${stem}${ext}`;
      if (isExistingFileCached(full)) {
        return full;
      }
    }
  }
  return null;
}

export function resolveTsImport(repoRoot: string, absFile: string, specifier: string): string | null {
  if (!specifier) return null;
  const dir = path.dirname(absFile);
  if (specifier.startsWith('.')) {
    const hit = resolveCandidateFile(path.resolve(dir, specifier));
    if (hit) {
      try {
        return toPosixRelPath(repoRoot, hit);
      } catch {
        return null;
      }
    }
    return null;
  }

  const aliases = loadNearestTsAliases(repoRoot, absFile);
  for (const alias of aliases) {
    if (alias.suffix === '' && !specifier.includes('*')) {
      if (specifier === alias.prefix) {
        for (const t of alias.targets) {
          const hit = resolveCandidateFile(path.resolve(alias.baseDir, t));
          if (hit) return toPosixRelPath(repoRoot, hit);
        }
      }
    }
    if (specifier.startsWith(alias.prefix) && specifier.endsWith(alias.suffix)) {
      const mid = specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length);
      for (const t of alias.targets) {
        const mapped = t.replace('*', mid);
        const hit = resolveCandidateFile(path.resolve(alias.baseDir, mapped));
        if (hit) {
          try {
            return toPosixRelPath(repoRoot, hit);
          } catch {
            return null;
          }
        }
      }
    }
  }
  return null;
}

const SWALLOW_IGNORE_RE = /besra-ignore|allow-swallow|\/\/|\/\*/i;
const DB_SPECIFIC_METHODS = new Set(['findMany', 'findFirst', 'findOne', 'findUnique', 'findById', 'executeQuery', 'query', 'queryOne', 'queryAll', 'upsert']);
const DB_GENERIC_METHODS = new Set(['create', 'update', 'delete', 'insert', 'select', 'exec', 'run', 'all']);
const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'request', 'head']);
const NON_DB_RECEIVER_RE = /^(?:document|window|crypto|hash|url|searchParams|out|stack|blocked|bmap|pool|childPool|cache|map|set)$/i;
const DB_RECEIVER_RE = /^(?:prisma\.\w+|db|tx|trx|knex|conn|sql|sqlite|supabase|mongoose|pb)$/i;

function classifyLoopIoCall(
  expr: ts.LeftHandSideExpression,
  sf: ts.SourceFile,
): { ioKind: 'http' | 'llm' | 'db_query'; method: string } | null {
  const ts = getTs();
  if (ts.isIdentifier(expr)) {
    if (expr.text === 'fetch') return { ioKind: 'http', method: 'fetch' };
    if (expr.text === 'knex') return { ioKind: 'db_query', method: 'knex' };
    return null;
  }
  if (!ts.isPropertyAccessExpression(expr)) return null;
  const method = expr.name.text;
  const recv = expr.expression.getText(sf).replace(/\s+/g, '');
  if (method === 'generateContent' || (method === 'create' && /\.(?:completions|messages|responses)$/i.test(recv))) {
    return { ioKind: 'llm', method };
  }
  if ((/^(?:axios|got|ky|http|https)$/i.test(recv) || /(?:HttpClient|ApiClient)$/i.test(recv)) && HTTP_METHODS.has(method)) {
    return { ioKind: 'http', method };
  }
  if (DB_SPECIFIC_METHODS.has(method)) {
    if (NON_DB_RECEIVER_RE.test(recv)) return null;
    return { ioKind: 'db_query', method };
  }
  if (DB_GENERIC_METHODS.has(method)) {
    if (NON_DB_RECEIVER_RE.test(recv)) return null;
    if (
      /\.(?:collection|from|table)\s*\(/i.test(recv) ||
      DB_RECEIVER_RE.test(recv) ||
      /(?:Repo|Repository|Dao|Db|Table|Model)$/i.test(recv)
    ) {
      return { ioKind: 'db_query', method };
    }
  }
  return null;
}
const STORE_FACTORY_RE = /\b(?:createStore|defineStore|atom|writable|signal|reactive)\s*\(|\bnew\s+(?:Map|Set)\s*\(/;
const STORE_NAME_RE = /(?:store|state|cache|registry)$/i;
const STORE_MUT_METHODS = new Set(['set', 'delete', 'clear', 'push', 'pop', 'splice', 'dispatch', 'setState', 'update', 'add']);

function isLikelyStoreDecl(name: string, init: ts.Expression | undefined, sf: ts.SourceFile): boolean {
  const ts = getTs();
  if (!init) return false;
  if (STORE_FACTORY_RE.test(init.getText(sf).slice(0, 80))) return true;
  return STORE_NAME_RE.test(name) && (ts.isObjectLiteralExpression(init) || ts.isArrayLiteralExpression(init));
}
const BUILTIN_ENV_KEYS = new Set(['NODE_ENV', 'MODE', 'DEV', 'PROD', 'BASE_URL', 'SSR']);
const SERVER_ONLY_MODS = new Set(['server-only', 'node:sqlite', 'node:fs', 'node:child_process', 'sqlite3', 'better-sqlite3', 'pg', 'mysql2', '@prisma/client', 'drizzle-orm']);
const SERVER_ONLY_IMPORT_RE = /(?:^|\r?\n)\s*import\s+['"]server-only['"]\s*;?/;

function hasLeadingDirective(source: string, directive: 'use client' | 'use server'): boolean {
  const head = source.slice(0, 220).replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\r\n]*\r?\n\s*)*/, '');
  return new RegExp(`^['"]${directive}['"]\\s*;?`).test(head);
}

function getLine(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function hasExportModifier(node: ts.Node): boolean {
  const ts = getTs();
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function isNullableTypeNode(typeNode: ts.TypeNode | undefined, typeText: string): boolean {
  const ts = getTs();
  if (!typeNode) return false;
  if (
    typeNode.kind === ts.SyntaxKind.NullKeyword ||
    typeNode.kind === ts.SyntaxKind.UndefinedKeyword ||
    (ts.isLiteralTypeNode(typeNode) && typeNode.literal.kind === ts.SyntaxKind.NullKeyword)
  ) {
    return true;
  }
  if (ts.isUnionTypeNode(typeNode)) {
    return typeNode.types.some((t) => isNullableTypeNode(t, t.getText()));
  }
  return /\b(?:null|undefined)\b/.test(typeText);
}

function extractTsInterfaceFields(
  node: ts.InterfaceDeclaration | ts.ClassDeclaration | ts.TypeLiteralNode,
  sf: ts.SourceFile,
): ExtractedEntityField[] {
  const ts = getTs();
  const fields: ExtractedEntityField[] = [];
  for (const member of node.members) {
    if (ts.isPropertySignature(member) || ts.isPropertyDeclaration(member)) {
      const name = member.name.getText(sf).replace(/['"`]/g, '');
      const type = member.type ? member.type.getText(sf).replace(/\s+/g, ' ') : 'unknown';
      const nullable = isNullableTypeNode(member.type, type);
      const required = !member.questionToken && !nullable;
      fields.push({ name, type, required });
    }
  }
  return fields;
}

function normalizedTsAstTokens(node: ts.Node, maxTokens = 256): string[] {
  const ts = getTs();
  const tokens: string[] = [];
  const visit = (n: ts.Node): void => {
    if (tokens.length >= maxTokens) return;
    if (ts.isIdentifier(n)) {
      tokens.push('ID');
      return;
    }
    if (ts.isNumericLiteral(n)) {
      tokens.push(`NUM:${n.text}`);
      return;
    }
    if (ts.isStringLiteralLike(n)) {
      tokens.push('STR');
      return;
    }
    tokens.push(ts.SyntaxKind[n.kind] ?? String(n.kind));
    ts.forEachChild(n, visit);
  };
  visit(node);
  return tokens;
}

function extractLiteralConstValue(expr: ts.Expression | undefined, sf: ts.SourceFile): string | undefined {
  const ts = getTs();
  if (!expr) return undefined;
  if (ts.isStringLiteralLike(expr)) return JSON.stringify(expr.text);
  if (ts.isNumericLiteral(expr)) return expr.text;
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return 'true';
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return 'false';
  if (ts.isPrefixUnaryExpression(expr) && ts.isNumericLiteral(expr.operand)) {
    return expr.getText(sf).trim();
  }
  return undefined;
}

/**
 * Single-pass TypeScript/JavaScript extractor (zero double-parse):
 * symbols, DTOs, fuzzy k-shingle near-clones, barrel re-exports, swallowed_error hygiene,
 * literal constants, loop_io, resolved imports & calls edges, and cross-file callSites.
 */
export function extractTsFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: 'ts' | 'js' | 'vue' | 'svelte' | 'astro',
  prePass?: BesraTsPrePass,
): ExtractedFileRecord {
  const ts = getTs();
  const absFile = path.resolve(repoRoot, relPath);
  const scriptKind =
    relPath.endsWith('.tsx')
      ? ts.ScriptKind.TSX
      : relPath.endsWith('.jsx')
        ? ts.ScriptKind.JSX
        : lang === 'js'
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  // Single SourceFile parse (eliminates redundant second ts.createSourceFile call).
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.ES2022, true, scriptKind);
  const parseDiags = (sf as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
  const parseError =
    parseDiags.length > 0
      ? ts.flattenDiagnosticMessageText(parseDiags[0]!.messageText, ' ')
      : null;

  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const entities: ExtractedEntity[] = [];
  const entityRelations: ExtractedEntityRelation[] = [];
  const loopIoSites: ExtractedLoopIo[] = [];
  const seenLoopIo = new Set<string>();
  const callSites: ExtractedCallSite[] = [];
  const hygieneIssues: ExtractedHygieneIssue[] = [];
  const reexports: ExtractedReexport[] = [];
  const importedEntityStems = new Set<string>();
  const tsImportedFns = new Map<string, { file: string; name: string }>();
  const tsImportedNs = new Map<string, string>();
  const isClientFile = prePass ? prePass.isClientDirective : hasLeadingDirective(source, 'use client');
  const isTestFile =
    /(?:^|\/)(?:__tests__|tests?|e2e|spec)\//i.test(relPath) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(relPath);
  const appRouteMatch = !isTestFile ? /(?:^|\/)app\/(.+?)\/route\.[cm]?[jt]sx?$/i.exec(relPath) : null;
  const appRoutePath = appRouteMatch?.[1]
    ? `/${appRouteMatch[1].replace(/(?:^|\/)\([^/]+\)/g, '').replace(/^\/+|\/+$/g, '')}`
    : null;
  const appPageMatch = !isTestFile ? /(?:^|\/)app\/(.+?)\/page\.[cm]?[jt]sx?$/i.exec(relPath) : null;
  if (appPageMatch?.[1]) {
    const cleanPage = `/${appPageMatch[1].replace(/(?:^|\/)\([^/]+\)/g, '').replace(/^\/+|\/+$/g, '')}`;
    const sig = `PAGE ${cleanPage}`;
    symbols.push({ fqn: `${relPath}#${sig}`, name: sig, kind: 'route', signature: sig, startLine: 1, endLine: 1, isExported: true, loc: 1 });
  }
  const seenEnvKeys = new Set<string>();
  const seenCallEdges = new Set<string>();
  const classMethodNames = new Set<string>();
  const trackedStores = new Set<string>();
  const seenStateMuts = new Set<string>();

  const buildTsParamSpec = (params: ts.NodeArray<ts.ParameterDeclaration>): SymbolParamSpec => {
    const names: string[] = [];
    let minArgs = 0;
    let hasRest = false;
    for (const p of params) {
      if (p.dotDotDotToken) {
        hasRest = true;
        continue;
      }
      names.push(p.name.getText(sf));
      if (!p.questionToken && !p.initializer) minArgs++;
    }
    return { params: names, minArgs, maxArgs: hasRest ? null : names.length, hasKwargs: false };
  };

  const addFnSymbol = (
    name: string,
    owner: string | undefined,
    params: ts.NodeArray<ts.ParameterDeclaration>,
    retType: ts.TypeNode | undefined,
    body: ts.Node | undefined,
    startPos: number,
    endPos: number,
    exported: boolean,
  ): void => {
    const startLine = getLine(sf, startPos);
    const endLine = getLine(sf, endPos);
    const loc = Math.max(1, endLine - startLine + 1);
    const fqn = owner ? `${owner}.${name}` : name;
    if (owner) classMethodNames.add(fqn);
    const paramText = params.map((p) => p.getText(sf)).join(', ');
    const sig = `${name}(${paramText})${retType ? `: ${retType.getText(sf)}` : ''}`.slice(0, 180);
    const preSym = prePass?.hashByNameLine.get(`${name}:${startLine}`);
    let bodyHash = preSym?.bodyHash;
    let normAstHash: string | undefined;
    let shingles: string[] | undefined;
    let lshBands: string | undefined;
    if (body && loc >= 12) {
      const tokens = normalizedTsAstTokens(body);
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
      kind: owner ? 'method' : 'function',
      signature: sig,
      startLine,
      endLine,
      isExported: exported,
      bodyHash,
      normAstHash,
      shingles,
      lshBands,
      loc,
      paramSpec: buildTsParamSpec(params),
    });
  };

  // Pass 1: Top-level declarations, imports, re-exports, DTOs, constants
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteralLike(st.moduleSpecifier)) {
      const mod = st.moduleSpecifier.text;
      const line = getLine(sf, st.getStart(sf));
      const resolved = resolveTsImport(repoRoot, absFile, mod);
      const clause = st.importClause;
      const isTypeOnlyImport =
        Boolean(clause?.isTypeOnly) ||
        Boolean(
          clause &&
            !clause.name &&
            clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly),
        );
      edges.push({ toFqn: resolved ?? mod, kind: 'imports', line, confidence: isTypeOnlyImport ? 'type_only' : 'extracted' });
      if (isClientFile && !isTypeOnlyImport) {
        if (SERVER_ONLY_MODS.has(mod) || mod.startsWith('drizzle-orm/')) {
          hygieneIssues.push({ kind: 'client_server_leak', line, snippet: `'use client' imports server-only "${mod}"` });
        } else if (resolved) {
          try {
            const targetAbs = path.resolve(repoRoot, resolved);
            const fd = fs.openSync(targetAbs, 'r');
            try {
              const buf = Buffer.alloc(512);
              const n = fs.readSync(fd, buf, 0, buf.length, 0);
              const head = buf.subarray(0, n).toString('utf8');
              // Note: `'use server'` Server Actions ARE legal to import from `'use client'` in Next.js;
              // only `import 'server-only'` runtime imports violate the client/server boundary.
              if (SERVER_ONLY_IMPORT_RE.test(head)) {
                hygieneIssues.push({ kind: 'client_server_leak', line, snippet: `'use client' imports server-only module "${resolved}"` });
              }
            } finally {
              fs.closeSync(fd);
            }
          } catch {
            // ignore missing/unreadable target
          }
        }
      }
      if (clause?.name) {
        const nm = clause.name.text;
        if (/(?:Dto|Entity|Model|Schema)$/.test(nm)) importedEntityStems.add(normalizeEntityName(nm));
      }
      if (clause?.namedBindings) {
        const nb = clause.namedBindings;
        if (ts.isNamedImports(nb)) {
          for (const spec of nb.elements) {
            const orig = spec.propertyName?.text ?? spec.name.text;
            const local = spec.name.text;
            if (/(?:Dto|Entity|Model|Schema)$/.test(orig)) importedEntityStems.add(normalizeEntityName(orig));
            if (STORE_NAME_RE.test(orig)) trackedStores.add(local);
            if (resolved) tsImportedFns.set(local, { file: resolved, name: orig });
          }
        } else if (ts.isNamespaceImport(nb) && resolved) {
          tsImportedNs.set(nb.name.text, resolved);
        }
      }
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteralLike(st.moduleSpecifier)) {
      const mod = st.moduleSpecifier.text;
      const line = getLine(sf, st.getStart(sf));
      const resolved = resolveTsImport(repoRoot, absFile, mod);
      edges.push({ toFqn: resolved ?? mod, kind: 'imports', line, confidence: st.isTypeOnly ? 'type_only' : 'extracted' });
      if (resolved) {
        if (!st.exportClause) {
          reexports.push({ exportName: '*', targetFilePath: resolved, origName: '*', isStar: true, line });
        } else if (ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            reexports.push({
              exportName: el.name.text,
              targetFilePath: resolved,
              origName: el.propertyName?.text ?? el.name.text,
              isStar: false,
              line,
            });
          }
        }
      }
    } else if (ts.isInterfaceDeclaration(st)) {
      const name = st.name.text;
      const startLine = getLine(sf, st.getStart(sf));
      const endLine = getLine(sf, st.getEnd());
      const isDto = /dto$/i.test(name);
      symbols.push({
        fqn: `${relPath}#${name}`,
        name,
        kind: isDto ? 'dto' : 'interface',
        signature: `interface ${name}`,
        startLine,
        endLine,
        isExported: hasExportModifier(st),
        loc: Math.max(1, endLine - startLine + 1),
      });
      const fields = extractTsInterfaceFields(st, sf);
      if (fields.length > 0 && (/(?:Dto|Entity|Model|Record)$/i.test(name) || relPath.includes('/dto/'))) {
        entities.push({ name, normName: normalizeEntityName(name), sourceKind: 'api_dto', startLine, endLine, fields });
      }
    } else if (ts.isClassDeclaration(st) && st.name) {
      const name = st.name.text;
      const startLine = getLine(sf, st.getStart(sf));
      const endLine = getLine(sf, st.getEnd());
      const isDto = /dto$/i.test(name);
      symbols.push({
        fqn: `${relPath}#${name}`,
        name,
        kind: isDto ? 'dto' : 'class',
        signature: `class ${name}`,
        startLine,
        endLine,
        isExported: hasExportModifier(st),
        loc: Math.max(1, endLine - startLine + 1),
      });
      const fields = extractTsInterfaceFields(st, sf);
      if (fields.length > 0 && (/(?:Dto|Entity|Model|Record)$/i.test(name) || relPath.includes('/dto/'))) {
        entities.push({ name, normName: normalizeEntityName(name), sourceKind: 'api_dto', startLine, endLine, fields });
      }
      for (const m of st.members) {
        if (ts.isMethodDeclaration(m) && m.name) {
          addFnSymbol(m.name.getText(sf), name, m.parameters, m.type, m.body, m.getStart(sf), m.getEnd(), true);
        }
      }
    } else if (ts.isTypeAliasDeclaration(st)) {
      const name = st.name.text;
      const startLine = getLine(sf, st.getStart(sf));
      const endLine = getLine(sf, st.getEnd());
      symbols.push({
        fqn: `${relPath}#${name}`,
        name,
        kind: /dto$/i.test(name) ? 'dto' : 'interface',
        signature: `type ${name}`,
        startLine,
        endLine,
        isExported: hasExportModifier(st),
        loc: Math.max(1, endLine - startLine + 1),
      });
    } else if (ts.isFunctionDeclaration(st) && st.name) {
      const exported = hasExportModifier(st);
      addFnSymbol(
        st.name.text,
        undefined,
        st.parameters,
        st.type,
        st.body,
        st.getStart(sf),
        st.getEnd(),
        exported,
      );
      if (appRoutePath && exported && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(st.name.text)) {
        const sig = `${st.name.text} ${appRoutePath}`;
        const sLine = getLine(sf, st.getStart(sf));
        const eLine = getLine(sf, st.getEnd());
        symbols.push({ fqn: sig, name: sig, kind: 'route', signature: sig, startLine: sLine, endLine: eLine, isExported: true, loc: Math.max(1, eLine - sLine + 1) });
      }
    } else if (ts.isVariableStatement(st)) {
      const exported = hasExportModifier(st);
      for (const decl of st.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        const init = decl.initializer;
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          addFnSymbol(name, undefined, init.parameters, init.type, init.body, decl.getStart(sf), decl.getEnd(), exported);
          if (appRoutePath && exported && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(name)) {
            const sig = `${name} ${appRoutePath}`;
            const sLine = getLine(sf, decl.getStart(sf));
            const eLine = getLine(sf, decl.getEnd());
            symbols.push({ fqn: sig, name: sig, kind: 'route', signature: sig, startLine: sLine, endLine: eLine, isExported: true, loc: Math.max(1, eLine - sLine + 1) });
          }
        } else {
          const line = getLine(sf, decl.getStart(sf));
          const endLine = getLine(sf, decl.getEnd());
          if (exported && isLikelyStoreDecl(name, init, sf)) trackedStores.add(name);
          const constValue = /^[A-Z][A-Z0-9_]{2,}$/.test(name) ? extractLiteralConstValue(init, sf) : undefined;
          symbols.push({
            fqn: `${relPath}#${name}`,
            name,
            kind: 'constant',
            signature: `const ${name}`,
            startLine: line,
            endLine,
            isExported: exported,
            loc: Math.max(1, endLine - line + 1),
            constValue,
          });
        }
      }
    }
  }

  // Pass 2: Single recursive AST walk for routes, loop_io, calls, callSites, env_key, and swallowed_error hygiene.
  const walkAll = (node: ts.Node, inLoop: boolean, fnName?: string, ownerClass?: string): void => {
    const isLoop =
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node);
    const nextInLoop = inLoop || isLoop;
    let nextFn = fnName;
    let nextClass = ownerClass;
    if (ts.isClassDeclaration(node) && node.name) nextClass = node.name.text;
    if (ts.isFunctionDeclaration(node) && node.name) nextFn = node.name.text;
    else if (ts.isMethodDeclaration(node) && node.name) nextFn = node.name.getText(sf);

    // Web seam: env_key usage (process.env.KEY / import.meta.env.KEY) for env_drift check vs .env.example
    if (ts.isPropertyAccessExpression(node) && /^[A-Z][A-Z0-9_]{2,}$/.test(node.name.text)) {
      const exprText = node.expression.getText(sf).replace(/\s+/g, '');
      if (exprText === 'process.env' || exprText === 'import.meta.env') {
        const key = node.name.text;
        if (!BUILTIN_ENV_KEYS.has(key) && !seenEnvKeys.has(key)) {
          seenEnvKeys.add(key);
          hygieneIssues.push({ kind: 'env_key', line: getLine(sf, node.getStart(sf)), snippet: key });
        }
      }
    }

    // Route object literal pattern (skip test files to avoid E2E HTTP fixtures polluting ## Routes)
    if (!isTestFile && ts.isObjectLiteralExpression(node)) {
      let method = '';
      let routePath = '';
      let handler = '';
      let entity = '';
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = prop.name.getText(sf).replace(/['"`]/g, '');
        if (!ts.isStringLiteralLike(prop.initializer)) continue;
        const val = prop.initializer.text;
        if (key === 'method') method = val.toUpperCase();
        else if (key === 'path') routePath = val;
        else if (key === 'handler') handler = val;
        else if (key === 'entity') entity = val;
      }
      if (method && routePath.startsWith('/')) {
        const line = getLine(sf, node.getStart(sf));
        const sig = `${method} ${routePath}`;
        const fqn = `${sig}:${handler || 'route'}`;
        symbols.push({
          fqn,
          name: handler || sig,
          kind: 'route',
          signature: sig,
          startLine: line,
          endLine: getLine(sf, node.getEnd()),
          isExported: true,
          loc: 1,
        });
        if (entity) {
          edges.push({
            fromSymbolFqn: fqn,
            toFqn: normalizeEntityName(entity),
            kind: 'queries_entity',
            confidence: 'inferred',
            line,
          });
        }
      }
    }

    // TS shared-state dataflow: track cross-file mutations on exported/imported stores for forbid_multi_writer_state.
    if (trackedStores.size > 0) {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) &&
        ts.isIdentifier(node.left.expression) &&
        trackedStores.has(node.left.expression.text)
      ) {
        const sName = node.left.expression.text;
        const key = `${sName}:assign`;
        if (!seenStateMuts.has(key)) {
          seenStateMuts.add(key);
          edges.push({ fromSymbolFqn: nextFn, toFqn: `state:${sName}`, kind: 'mutates_entity', confidence: 'extracted', line: getLine(sf, node.getStart(sf)) });
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        trackedStores.has(node.expression.expression.text) &&
        STORE_MUT_METHODS.has(node.expression.name.text)
      ) {
        const sName = node.expression.expression.text;
        const key = `${sName}:call`;
        if (!seenStateMuts.has(key)) {
          seenStateMuts.add(key);
          edges.push({ fromSymbolFqn: nextFn, toFqn: `state:${sName}`, kind: 'mutates_entity', confidence: 'extracted', line: getLine(sf, node.getStart(sf)) });
        }
      }
    }

    // Swallowed error hygiene: empty catch {} block without opt-out comment
    if (ts.isCatchClause(node) && node.block.statements.length === 0) {
      const blockText = source.slice(node.block.getStart(sf), node.block.getEnd());
      if (!SWALLOW_IGNORE_RE.test(blockText)) {
        hygieneIssues.push({
          kind: 'swallowed_error',
          line: getLine(sf, node.getStart(sf)),
          snippet: node.getText(sf).replace(/\s+/g, ' ').slice(0, 100),
        });
      }
    }

    if (ts.isCallExpression(node)) {
      const line = getLine(sf, node.getStart(sf));

      // app.get/post/put/patch/delete/all/head/options('/api/...', ...) route pattern (skip test files)
      if (
        !isTestFile &&
        ts.isPropertyAccessExpression(node.expression) &&
        /^(get|post|put|patch|delete|all|head|options)$/.test(node.expression.name.text.toLowerCase()) &&
        node.arguments.length >= 1 &&
        ts.isStringLiteralLike(node.arguments[0]!) &&
        node.arguments[0]!.text.startsWith('/')
      ) {
        const sig = `${node.expression.name.text.toUpperCase()} ${node.arguments[0]!.text}`;
        symbols.push({
          fqn: sig,
          name: sig,
          kind: 'route',
          signature: sig,
          startLine: line,
          endLine: getLine(sf, node.getEnd()),
          isExported: true,
          loc: 1,
        });
      }

      // loop_io detection (callee-only AST check + per-line dedup)
      if (nextInLoop) {
        const hit = classifyLoopIoCall(node.expression, sf);
        if (hit) {
          const dedupKey = `${line}:${hit.ioKind}:${hit.method}`;
          if (!seenLoopIo.has(dedupKey)) {
            seenLoopIo.add(dedupKey);
            const text = node.getText(sf).replace(/\s+/g, ' ').slice(0, 120);
            loopIoSites.push({ symbolFqn: nextFn, line, ioKind: hit.ioKind, snippet: text });
          }
        }
      }

      // Same-class `this.method(...)` callSites for pure-WASM broken_call
      if (
        nextClass &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.kind === ts.SyntaxKind.ThisKeyword
      ) {
        const methodFqn = `${nextClass}.${node.expression.name.text}`;
        if (classMethodNames.has(methodFqn)) {
          let hasSpread = false;
          for (const arg of node.arguments) if (ts.isSpreadElement(arg)) hasSpread = true;
          callSites.push({
            calleeName: methodFqn,
            calleeFilePath: relPath,
            positionalCount: node.arguments.length,
            keywordNames: [],
            hasStarArgs: hasSpread,
            hasDoubleStar: false,
            line,
          });
        }
      }

      // Cross-file callSites + resolved `calls` edges
      if (tsImportedFns.size > 0 || tsImportedNs.size > 0) {
        let target: { file: string; name: string } | null = null;
        if (ts.isIdentifier(node.expression)) {
          target = tsImportedFns.get(node.expression.text) ?? null;
        } else if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression)
        ) {
          const nsFile = tsImportedNs.get(node.expression.expression.text);
          if (nsFile) target = { file: nsFile, name: node.expression.name.text };
        }
        if (target) {
          let hasSpread = false;
          for (const arg of node.arguments) {
            if (ts.isSpreadElement(arg)) hasSpread = true;
          }
          callSites.push({
            calleeName: target.name,
            calleeFilePath: target.file,
            positionalCount: node.arguments.length,
            keywordNames: [],
            hasStarArgs: hasSpread,
            hasDoubleStar: false,
            line,
          });
          const ck = `${target.file}#${target.name}`;
          if (!seenCallEdges.has(ck)) {
            seenCallEdges.add(ck);
            edges.push({
              fromSymbolFqn: nextFn,
              toFqPath: target.file,
              toFqn: target.name,
              kind: 'calls',
              confidence: 'extracted',
              line,
            });
          }
        } else if (ts.isPropertyAccessExpression(node.expression)) {
          const methodName = node.expression.name.text;
          const recvExpr = node.expression.expression;
          let callTarget: string | null = null;
          if (ts.isIdentifier(recvExpr)) {
            callTarget = `${recvExpr.text}.${methodName}`;
          } else if (ts.isPropertyAccessExpression(recvExpr)) {
            callTarget = `${recvExpr.name.text}.${methodName}`;
          } else if (ts.isCallExpression(recvExpr)) {
            callTarget = methodName;
          }
          if (callTarget) {
            const ck = `recv:${nextFn ?? ''}:${callTarget}:${line}`;
            if (!seenCallEdges.has(ck)) {
              seenCallEdges.add(ck);
              edges.push({
                fromSymbolFqn: nextFn,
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

    ts.forEachChild(node, (child) => walkAll(child, nextInLoop, nextFn, nextClass));
  };
  walkAll(sf, false, undefined, undefined);

  // Run registered TS hooks (AI contracts, Drizzle tables, etc.)
  for (const hook of tsHooks) {
    const extra = hook(sf, relPath, importedEntityStems);
    symbols.push(...extra.symbols);
    edges.push(...extra.edges);
    entities.push(...extra.entities);
    entityRelations.push(...extra.entityRelations);
  }

  for (const stem of importedEntityStems) {
    if (!edges.some((e) => e.kind === 'queries_entity' && e.toFqn === stem)) {
      edges.push({ toFqn: stem, kind: 'queries_entity', confidence: 'inferred', line: 1 });
    }
  }

  const fileLayer = inferLayer(relPath);
  if (fileLayer !== 'test') {
    const seenSeam = new Set<string>();
    const srcLines = source.split(/\r?\n/);
    for (let i = 0; i < srcLines.length; i++) {
      const ln = srcLines[i]!;
      const ipcRe = /\binvoke\s*(?:<[^>]*>)?\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_-]*)['"]/g;
      let im: RegExpExecArray | null;
      while ((im = ipcRe.exec(ln)) !== null) {
        const target = `ipc:${im[1]!}`;
        if (!seenSeam.has(target)) {
          seenSeam.add(target);
          edges.push({ toFqn: target, kind: 'calls', confidence: 'extracted', line: i + 1 });
        }
      }
      for (const normApi of extractApiCallPathsFromLine(ln)) {
        const target = `api:${normApi}`;
        if (!seenSeam.has(target)) {
          seenSeam.add(target);
          edges.push({ toFqn: target, kind: 'calls', confidence: 'extracted', line: i + 1 });
        }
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
    layer: fileLayer,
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

/**
 * Extracts <script ...> blocks from Vue / Svelte single-file components while padding
 * preceding lines with newlines so extracted symbol line numbers match the original SFC 1-to-1.
 */
export function extractSfcFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: 'vue' | 'svelte' | 'astro',
): ExtractedFileRecord {
  const parts: string[] = [];
  let cursorLine = 0;
  let hasTs = lang === 'astro';
  let scanFrom = 0;

  if (lang === 'astro') {
    const fmMatch = /^\uFEFF?\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
    if (fmMatch && fmMatch[1] !== undefined) {
      const bodyStart = source.indexOf('\n', fmMatch.index) + 1;
      const lineBefore = countLines(source.slice(0, bodyStart)) - 1;
      const pad = Math.max(0, lineBefore - cursorLine);
      parts.push('\n'.repeat(pad) + fmMatch[1]);
      cursorLine = lineBefore + countLines(fmMatch[1]) - 1;
      scanFrom = fmMatch.index + fmMatch[0].length;
    }
  }

  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  scriptRe.lastIndex = scanFrom;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(source)) !== null) {
    const attrs = m[1] ?? '';
    const body = m[2] ?? '';
    if (/\blang\s*=\s*["']tsx?["']/i.test(attrs)) hasTs = true;
    const openEndIdx = m.index + m[0].indexOf('>') + 1;
    const lineBefore = countLines(source.slice(0, openEndIdx)) - 1;
    const pad = Math.max(0, lineBefore - cursorLine);
    parts.push('\n'.repeat(pad) + body);
    cursorLine = lineBefore + countLines(body) - 1;
  }

  const templateEdges: ExtractedEdge[] = [];
  const compRe = /<([A-Z][A-Za-z0-9_.]*)(?=[\s/>])/g;
  const seenComp = new Set<string>();
  while ((m = compRe.exec(source)) !== null) {
    const name = m[1];
    if (!name || name === 'DOCTYPE' || name === 'Fragment' || name === 'Slot' || seenComp.has(name)) continue;
    seenComp.add(name);
    templateEdges.push({
      toFqn: name,
      kind: 'imports',
      confidence: 'extracted',
      line: countLines(source.slice(0, m.index)),
    });
  }

  if (parts.length === 0) {
    return {
      relPath,
      lang,
      mtimeMs: stat.mtimeMs,
      byteSize: stat.byteSize,
      contentHash: sha1Hex(source),
      loc: countLines(source),
      layer: inferLayer(relPath),
      parseError: null,
      symbols: [],
      edges: templateEdges,
      entities: [],
      entityRelations: [],
      loopIoSites: [],
      callSites: [],
      hygieneIssues: [],
      reexports: [],
    };
  }

  const virtualName = hasTs ? `${relPath}.ts` : `${relPath}.js`;
  const virtualSource = parts.join('\n');
  const rec = extractTsFile(repoRoot, virtualName, virtualSource, stat, lang);
  // Restore real SFC path and contentHash / loc.
  const fixedSymbols = rec.symbols.map((s) => ({
    ...s,
    fqn: s.fqn.replace(virtualName, relPath),
  }));
  return {
    ...rec,
    relPath,
    lang,
    contentHash: sha1Hex(source),
    loc: countLines(source),
    symbols: fixedSymbols,
    edges: templateEdges.length > 0 ? [...rec.edges, ...templateEdges] : rec.edges,
  };
}
