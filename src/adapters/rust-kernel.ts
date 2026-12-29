/**
 * Opt-in adapter for Besra's native Rust extraction kernel (`besra-kernel.node`).
 * MIT License — Copyright (c) 2026 Besra Contributors; core AST walkers adapted from
 * MIT codegraph-kernel (Copyright (c) 2026 Google LLC; Copyright (c) 2026 Colby Mchenry).
 *
 * Rules:
 * - Default OFF (enabled only via --fast-kernel or .besra.json "fastKernel": true, when ALLOW_NATIVE_BINARY !== false).
 * - Zero artificial handicaps across Python, Go, Rust, C#, PHP, Kotlin, Java, C, C++/CUDA, and JS/TS pre-pass.
 * - NEVER compiles Rust during npm install and NEVER copies .node binaries into Besra's node_modules.
 * - Falls back silently to WASM/TS on syntax errors where canonical error recovery differs, ORM/DI AST-only files,
 *   or missing native binaries.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import * as path from 'node:path';
import { getDataDir, inferLayer, type SupportedLang } from '../core/paths.js';
import { resolveLocalInclude } from '../extractors/cpp-extractor.js';
import { resolveCsUsing } from '../extractors/csharp-extractor.js';
import { extractEfCoreEntities, hasEfCoreMarkers } from '../extractors/entities/efcore.js';
import { extractPythonOrmEntities } from '../extractors/entities/sqlalchemy-django.js';
import { resolveGoImport } from '../extractors/go-extractor.js';
import { resolvePsr4Class } from '../extractors/php-extractor.js';
import {
  countLines,
  extractApiCallPathsFromLine,
  normalizeEntityName,
  sha1Hex,
  type BesraTsPrePass,
  type EdgeKind,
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
  type SymbolKind,
  type SymbolParamSpec,
} from '../extractors/protocol.js';
import { resolvePythonImport } from '../extractors/python-extractor.js';
import { resolveRustUsePath } from '../extractors/rust-extractor.js';
import { resolveTsImport } from '../extractors/ts-extractor.js';

const EXPECTED_ABI_VERSION = 2;
const NONE = 0xffffffff;
const META_SIZE = 36;
const NODE_ROW_SIZE = 96;
const REF_ROW_SIZE = 40;
const META_NODE_COUNT = 4;
const META_REF_COUNT = 12;
const META_ERRORS_OFF = 20;

interface KernelBuffers {
  meta: Buffer;
  nodes: Buffer;
  edges: Buffer;
  refs: Buffer;
  arena: Buffer;
}

interface BesraNativeParamSpec {
  params: string[];
  minArgs: number;
  maxArgs?: number | null;
  hasKwargs: boolean;
}

interface BesraNativeSymbol {
  fqn: string;
  name: string;
  kind: string;
  signature: string;
  startLine: number;
  endLine: number;
  isExported: boolean;
  loc: number;
  bodyHash?: string;
  normAstHash?: string;
  shingles?: string[];
  lshBands?: string;
  constValue?: string;
  paramSpec?: BesraNativeParamSpec;
}

interface BesraNativeEdge {
  fromSymbolFqn?: string;
  toFqn: string;
  kind: string;
  line: number;
  confidence?: string | null;
}

interface BesraNativeInclude {
  path: string;
  line: number;
}

interface BesraNativeLoopIo {
  symbolFqn?: string;
  line: number;
  ioKind: string;
  snippet: string;
}

interface BesraNativeHygieneIssue {
  kind: string;
  line: number;
  snippet: string;
}

interface BesraNativeCallSite {
  calleeName: string;
  positionalCount: number;
  keywordNames: string[];
  hasStarArgs: boolean;
  hasDoubleStar: boolean;
  line: number;
}

export interface BesraNativeResult {
  parseError?: string;
  isCuda: boolean;
  isClientDirective: boolean;
  symbols: BesraNativeSymbol[];
  edges: BesraNativeEdge[];
  includes: BesraNativeInclude[];
  loopIoSites: BesraNativeLoopIo[];
  hygieneIssues: BesraNativeHygieneIssue[];
  callSites: BesraNativeCallSite[];
  contentHash?: string;
  loc?: number;
  byteSize?: number;
  postPassApplied?: boolean | null;
}

interface KernelContractInfo {
  abiVersion: number;
  kernelVersion: string;
  besraNative?: boolean;
  nodeKinds: string[];
  edgeKinds: string[];
  languages: string[];
}

interface NativeKernelModule {
  extractFile(filePath: string, content: string, language: string): KernelBuffers;
  extractBesraFile?(filePath: string, content: string, language: string): BesraNativeResult;
  extractBesraBatch?(
    files: Array<{ filePath: string; content: string; language: string }>,
  ): Array<{ filePath: string; result?: BesraNativeResult | null; error?: string | null }>;
  extractDiskBatch?(
    files: Array<{ filePath: string; absPath: string; language: string }>,
  ): Array<{ filePath: string; result?: BesraNativeResult | null; error?: string | null }>;
  contractInfo(): KernelContractInfo;
}

export interface RustKernelProbeResult {
  available: boolean;
  path: string | null;
  kernelVersion: string | null;
  abiVersion: number | null;
  besraNative: boolean;
  batchSupported?: boolean;
  languages: string[];
  reason?: string;
}

export type { BesraTsPrePass };

const require = createRequire(import.meta.url);
const probeCache = new Map<string, { mod: NativeKernelModule | null; info: RustKernelProbeResult }>();
const rustPostPassRecords = new WeakSet<ExtractedFileRecord>();

/**
 * Returns true if the native Rust kernel already ran common file post-pass
 * (TYPE_CHECKING, enrichSelfAttrCallReceivers, @doc tags, swallowed errors,
 * unreasoned suppressions) on this record so JS must not duplicate it.
 */
export function hasRustPostPass(record: ExtractedFileRecord): boolean {
  return rustPostPassRecords.has(record);
}

interface DiskBatchProfileStats {
  calls: number;
  filesTotal: number;
  filesSourceRead: number;
  nativeExtractMs: number;
  jsReadSourceMs: number;
  jsMapRecordsMs: number;
}

const diskBatchProfile: DiskBatchProfileStats = {
  calls: 0,
  filesTotal: 0,
  filesSourceRead: 0,
  nativeExtractMs: 0,
  jsReadSourceMs: 0,
  jsMapRecordsMs: 0,
};

export function resetRustKernelProfile(): void {
  diskBatchProfile.calls = 0;
  diskBatchProfile.filesTotal = 0;
  diskBatchProfile.filesSourceRead = 0;
  diskBatchProfile.nativeExtractMs = 0;
  diskBatchProfile.jsReadSourceMs = 0;
  diskBatchProfile.jsMapRecordsMs = 0;
}

export function formatRustKernelProfile(): string {
  const f = (n: number) => `${Math.round(n * 10) / 10}ms`;
  return `disk_calls=${diskBatchProfile.calls} files=${diskBatchProfile.filesTotal} js_src_reads=${diskBatchProfile.filesSourceRead} native_extract=${f(diskBatchProfile.nativeExtractMs)} js_read_src=${f(diskBatchProfile.jsReadSourceMs)} js_map_rec=${f(diskBatchProfile.jsMapRecordsMs)}`;
}

export function candidateKernelPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const candidates: string[] = [];
  const explicit = env.BESRA_KERNEL_PATH?.trim();
  if (explicit) {
    candidates.push(explicit);
    return candidates;
  }
  const joinPath = platform === 'win32' ? path.win32.join : path.posix.join;
  const platArch = `${platform}-${arch}`;
  const besraRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const rootForJoin = platform === 'win32' ? besraRoot : besraRoot.replaceAll('\\', '/');
  candidates.push(
    joinPath(rootForJoin, 'native', 'besra-kernel', 'prebuilds', platArch, 'besra-kernel.node'),
  );
  candidates.push(joinPath(getDataDir(platform, env), 'kernel', platArch, 'besra-kernel.node'));
  return candidates;
}

function loadKernelCached(env: NodeJS.ProcessEnv = process.env): { mod: NativeKernelModule | null; info: RustKernelProbeResult } {
  if (env.BESRA_KERNEL_DISABLE === '1') {
    return {
      mod: null,
      info: {
        available: false,
        path: null,
        kernelVersion: null,
        abiVersion: null,
        besraNative: false,
        languages: [],
        reason: 'disabled via BESRA_KERNEL_DISABLE=1',
      },
    };
  }

  const key = `${env.BESRA_KERNEL_PATH ?? ''}|${env.BESRA_DATA_DIR ?? ''}|${env.LOCALAPPDATA ?? ''}|${env.XDG_DATA_HOME ?? ''}`;
  const cached = probeCache.get(key);
  if (cached) return cached;

  const candidates = candidateKernelPaths(env);
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const mod = require(candidate) as NativeKernelModule;
      if (typeof mod?.extractFile !== 'function' || typeof mod?.contractInfo !== 'function') {
        continue;
      }
      const contract = mod.contractInfo();
      if (contract.abiVersion !== EXPECTED_ABI_VERSION) {
        const res = {
          mod: null,
          info: {
            available: false,
            path: candidate,
            kernelVersion: contract.kernelVersion,
            abiVersion: contract.abiVersion,
            besraNative: Boolean(contract.besraNative),
            languages: [],
            reason: `ABI mismatch (got ${contract.abiVersion}, expected ${EXPECTED_ABI_VERSION})`,
          },
        };
        probeCache.set(key, res);
        return res;
      }
      const res = {
        mod,
        info: {
          available: true,
          path: candidate,
          kernelVersion: contract.kernelVersion,
          abiVersion: contract.abiVersion,
          besraNative: Boolean(contract.besraNative),
          batchSupported: typeof mod.extractBesraBatch === 'function',
          languages: contract.languages,
        },
      };
      probeCache.set(key, res);
      return res;
    } catch (err) {
      const res = {
        mod: null,
        info: {
          available: false,
          path: candidate,
          kernelVersion: null,
          abiVersion: null,
          besraNative: false,
          languages: [],
          reason: err instanceof Error ? err.message : String(err),
        },
      };
      probeCache.set(key, res);
      return res;
    }
  }

  const missing = {
    mod: null,
    info: {
      available: false,
      path: null,
      kernelVersion: null,
      abiVersion: null,
      besraNative: false,
      languages: [],
      reason: 'no prebuilt besra-kernel.node found (WASM fallback active)',
    },
  };
  probeCache.set(key, missing);
  return missing;
}

export function probeRustKernel(env: NodeJS.ProcessEnv = process.env): RustKernelProbeResult {
  return loadKernelCached(env).info;
}

export function resetRustKernelCache(): void {
  probeCache.clear();
}

// Only framework/schema declarations whose AST-heavy entity extractors live in php-extractor/android-extractor defer to WASM;
// general code, loops, long files, and all C/C++/Python/Go/Rust/C#/JS stay 100% on besra-kernel.
const PHP_ENTITY_MARKER_RE = /\$table\b|\$fillable\b|\b(?:belongsTo|hasMany|hasOne|belongsToMany)\s*\(|Schema::|Route::/;
const KOTLIN_FRAMEWORK_MARKER_RE =
  /@(?:Entity|Dao|Query|Insert|Update|Delete|Composable|Provides|Binds|Inject|GET|POST|PUT|PATCH|DELETE)\b|\bdata\s+class\b|\bForeignKey\b/;
const JAVA_FRAMEWORK_MARKER_RE =
  /@(?:GET|POST|PUT|PATCH|DELETE|Entity|Dao|Provides|Inject)\b|\b[A-Z]\w*(?:Dto|DTO|Entity)\b/;
const JS_COMPLEX_MARKER_RE =
  /\b(?:pgTable|mysqlTable|sqliteTable|outputSchema|defineStore|createStore)\b|^\s*['"]use (?:client|server)['"]|this\.[A-Za-z_]/m;
const TS_COMPLEX_MARKER_RE =
  /\b(?:pgTable|mysqlTable|sqliteTable|pgEnum|outputSchema|inputSchema|defineStore|createStore|createTool|z\.object|prisma\.)\b|^\s*['"]use (?:client|server)['"]|export\s+(?:\*|\{[^}]+\})\s+from\b|export\s+(?:interface|type)\s+[A-Z]|this\.[A-Za-z_]/m;
const TS_COMPLEX_PATH_RE = /(?:^|\/)(?:route|api|schema|drizzle|dto|models?)\.(?:ts|tsx)$/i;

function mapSupportedLangToKernel(relPath: string, lang: SupportedLang): string | null {
  switch (lang) {
    case 'c':
    case 'cpp':
    case 'python':
    case 'go':
    case 'rust':
    case 'csharp':
    case 'php':
    case 'kotlin':
    case 'java':
    case 'swift':
    case 'dart':
    case 'ruby':
    case 'lua':
    case 'luau':
    case 'solidity':
    case 'liquid':
      return lang;
    case 'js':
      return relPath.endsWith('.jsx') ? 'jsx' : 'javascript';
    case 'ts':
      return relPath.endsWith('.tsx') ? 'tsx' : 'typescript';
    default:
      return null;
  }
}

export function canRouteToRustKernel(
  lang: SupportedLang,
  source: string,
  opts: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): boolean {
  if (!opts.fastKernel || opts.forceWasm) return false;
  const loaded = loadKernelCached(opts.env);
  if (!loaded.mod) return false;
  const hasRichBesraApi = typeof loaded.mod.extractBesraFile === 'function';

  if (hasRichBesraApi) {
    if (
      lang === 'c' ||
      lang === 'cpp' ||
      lang === 'python' ||
      lang === 'go' ||
      lang === 'rust' ||
      lang === 'csharp' ||
      lang === 'swift' ||
      lang === 'dart' ||
      lang === 'ruby' ||
      lang === 'lua' ||
      lang === 'luau' ||
      lang === 'solidity' ||
      lang === 'liquid'
    ) {
      return loaded.info.languages.includes(lang);
    }
    if (lang === 'js') {
      return loaded.info.languages.includes('javascript') && !JS_COMPLEX_MARKER_RE.test(source);
    }
    if (lang === 'php') return !PHP_ENTITY_MARKER_RE.test(source);
    if (lang === 'kotlin') return !KOTLIN_FRAMEWORK_MARKER_RE.test(source);
    if (lang === 'java') return !JAVA_FRAMEWORK_MARKER_RE.test(source);
    return false;
  }

  // Legacy buffer-only kernel support
  if (lang !== 'php' && lang !== 'kotlin' && lang !== 'java') return false;
  if (!loaded.info.languages.includes(lang)) return false;
  if (lang === 'php' && PHP_ENTITY_MARKER_RE.test(source)) return false;
  if (lang === 'kotlin' && KOTLIN_FRAMEWORK_MARKER_RE.test(source)) return false;
  if (lang === 'java' && JAVA_FRAMEWORK_MARKER_RE.test(source)) return false;
  return true;
}

/**
 * Runs a fast native Rust pre-pass for TS/JS files (syntax check, client directive,
 * loop_io, hygiene, and normalized AST symbol hashes) with zero WASM overhead.
 */
function buildTsPrePassFromNativeResult(res: BesraNativeResult): BesraTsPrePass {
  const hashByNameLine = new Map<
    string,
    { bodyHash?: string; normAstHash?: string; shingles?: string[]; lshBands?: string }
  >();
  for (const s of res.symbols) {
    hashByNameLine.set(`${s.name}:${s.startLine}`, {
      bodyHash: s.bodyHash ?? undefined,
      normAstHash: s.normAstHash ?? undefined,
      shingles: s.shingles && s.shingles.length > 0 ? s.shingles : undefined,
      lshBands: s.lshBands ?? undefined,
    });
  }
  return {
    isClientDirective: res.isClientDirective,
    parseError: res.parseError ?? null,
    loopIoSites: res.loopIoSites.map((io) => ({
      symbolFqn: io.symbolFqn ?? undefined,
      line: io.line,
      ioKind:
        io.ioKind === 'http' || io.ioKind === 'orm_lazy' || io.ioKind === 'llm'
          ? io.ioKind
          : 'db_query',
      snippet: io.snippet,
    })),
    hygieneIssues: res.hygieneIssues.map((h) => ({
      kind:
        h.kind === 'unreasoned_suppression' || h.kind === 'env_key' || h.kind === 'client_server_leak'
          ? h.kind
          : 'swallowed_error',
      line: h.line,
      snippet: h.snippet,
    })),
    hashByNameLine,
  };
}

export function runTsJsBatchPrePassWithRustKernel(
  items: ReadonlyArray<{ relPath: string; source: string; lang: 'ts' | 'js' }>,
  opts: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): Map<string, BesraTsPrePass> {
  const out = new Map<string, BesraTsPrePass>();
  if (items.length === 0 || !opts.fastKernel || opts.forceWasm) return out;
  const loaded = loadKernelCached(opts.env);
  if (!loaded.mod || typeof loaded.mod.extractBesraBatch !== 'function') return out;
  const batchInput: Array<{ filePath: string; content: string; language: string }> = [];
  for (const item of items) {
    const kLang = mapSupportedLangToKernel(item.relPath, item.lang);
    if (kLang) batchInput.push({ filePath: item.relPath, content: item.source, language: kLang });
  }
  if (batchInput.length === 0) return out;
  try {
    const results = loaded.mod.extractBesraBatch(batchInput);
    for (const r of results) {
      if (r?.result && !r.error) {
        out.set(r.filePath, buildTsPrePassFromNativeResult(r.result));
      }
    }
  } catch {
    return out;
  }
  return out;
}

export function runTsJsPrePassWithRustKernel(
  relPath: string,
  source: string,
  lang: 'ts' | 'js',
  opts: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): BesraTsPrePass | null {
  if (!opts.fastKernel || opts.forceWasm) return null;
  const loaded = loadKernelCached(opts.env);
  if (!loaded.mod || typeof loaded.mod.extractBesraFile !== 'function') return null;
  const kLang = mapSupportedLangToKernel(relPath, lang);
  if (!kLang) return null;

  try {
    const res = loaded.mod.extractBesraFile(relPath, source, kLang);
    return buildTsPrePassFromNativeResult(res);
  } catch {
    return null;
  }
}

function readArenaStr(arena: Buffer, row: Buffer, offset: number): string | undefined {
  const off = row.readUInt32LE(offset);
  if (off === NONE) return undefined;
  const len = row.readUInt32LE(offset + 4);
  if (off + len > arena.length) return undefined;
  return arena.toString('utf8', off, off + len);
}

function mapKernelKind(raw: string | undefined): SymbolKind {
  switch (raw) {
    case 'class':
    case 'enum':
    case 'trait':
      return 'class';
    case 'interface':
      return 'interface';
    case 'struct':
      return 'struct';
    case 'method':
    case 'constructor':
      return 'method';
    case 'constant':
      return 'constant';
    case 'route':
      return 'route';
    case 'composable':
    case 'component':
      return 'composable';
    case 'dto':
      return 'dto';
    default:
      return 'function';
  }
}

function mapEdgeKind(raw: string): EdgeKind | null {
  if (raw === 'calls' || raw === 'imports' || raw === 'extends' || raw === 'implements' || raw === 'documents') {
    return raw;
  }
  return null;
}

function extractBraceDtoEntities(
  source: string,
  headerRe: RegExp,
  fieldRe: RegExp,
): ExtractedEntity[] {
  const entities: ExtractedEntity[] = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = headerRe.exec(lines[i]!);
    if (!m?.[1]) continue;
    const name = m[1];
    const startLine = i + 1;
    let endLine = startLine;
    let depth = (lines[i]!.match(/\{/g) ?? []).length - (lines[i]!.match(/\}/g) ?? []).length;
    const fields: ExtractedEntityField[] = [];
    for (let j = i + 1; j < lines.length && depth > 0; j++) {
      const ln = lines[j]!;
      depth += (ln.match(/\{/g) ?? []).length - (ln.match(/\}/g) ?? []).length;
      endLine = j + 1;
      const fm = fieldRe.exec(ln.trim());
      if (fm?.[1] && fm[2]) {
        const ft = fm[2].trim();
        fields.push({ name: fm[1], type: ft, required: !ft.startsWith('*') && !ft.startsWith('Option<') && !ft.endsWith('?') });
      }
    }
    if (fields.length >= 2) {
      entities.push({ name, normName: normalizeEntityName(name), sourceKind: 'api_dto', startLine, endLine, fields });
    }
  }
  return entities;
}

function applyPythonPostPass(
  repoRoot: string,
  relPath: string,
  source: string,
  symbols: ExtractedSymbol[],
  edges: ExtractedEdge[],
  callSitesIn: BesraNativeCallSite[],
): {
  entities: ExtractedEntity[];
  entityRelations: ExtractedEntityRelation[];
  callSites: ExtractedCallSite[];
  reexports: ExtractedReexport[];
} {
  const absFile = path.resolve(repoRoot, relPath);
  const lines = source.split(/\r?\n/);
  const isInitFile = path.posix.basename(relPath) === '__init__.py';

  // Detect `if TYPE_CHECKING:` line ranges so type-only imports don't emit dependency cycle edges.
  const typeCheckLines = new Set<number>();
  let tcIndent: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.search(/\S/);
    if (tcIndent !== null && indent <= tcIndent) tcIndent = null;
    if (/^if\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?TYPE_CHECKING\b[^#]*:/.test(trimmed)) {
      tcIndent = indent;
      typeCheckLines.add(i + 1);
      continue;
    }
    if (tcIndent !== null && indent > tcIndent) typeCheckLines.add(i + 1);
  }

  // Canonicalize Python FQNs to `relPath#Name` and apply decorator semantics (`@mcp.tool`, `@router.get`, `@dataclass`, mutating decorators).
  for (const sym of symbols) {
    if (!sym.fqn.includes('#')) {
      sym.fqn = `${relPath}#${sym.fqn}`;
    }
    const decLines: string[] = [];
    for (let ln = sym.startLine - 2; ln >= 0 && decLines.length < 6; ln--) {
      const dt = lines[ln]?.trim() ?? '';
      if (dt.startsWith('@')) decLines.push(dt);
      else if (dt !== '') break;
    }
    if (decLines.some((d) => /@(?:mcp\.tool|tool)\b/.test(d))) sym.kind = 'ai_tool';
    else if (decLines.some((d) => /@(?:app|router|bp|blueprint)\.(?:get|post|put|patch|delete|route)\b/i.test(d))) {
      sym.kind = 'route';
    }
    if (sym.kind === 'class') {
      const header = lines[sym.startLine - 1] ?? '';
      if (decLines.some((d) => /\bdataclass\b/.test(d)) || /\b(?:BaseModel|TypedDict|Schema)\b/.test(header)) {
        sym.kind = 'dto';
      }
    }
    if (sym.kind === 'method' || sym.kind === 'function') {
      const hasMutating = decLines.some(
        (d) =>
          !/^@(?:staticmethod|classmethod|lru_cache|cache|override|dataclass|property|[A-Za-z_]+\.setter)\b/.test(d) &&
          !/@(?:mcp\.tool|tool|app|router|bp|blueprint)\b/i.test(d),
      );
      if (decLines.some((d) => /^@(?:property|[A-Za-z_]+\.setter)\b/.test(d)) || hasMutating) {
        sym.paramSpec = undefined;
      }
    }
  }

  const importedFns = new Map<string, { file: string; name: string }>();
  const importedMods = new Map<string, string>();
  const reexports: ExtractedReexport[] = [];
  const seenImports = new Set<string>();
  let pyTripleQuote: '"""' | "'''" | null = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i]!;
    const wasInTriple = pyTripleQuote !== null;
    // Update Python triple-quoted string state (ignoring `#` comment portions when outside strings).
    let scanIdx = 0;
    let openedOrClosedHere = false;
    while (scanIdx < rawLine.length) {
      if (pyTripleQuote === null) {
        if (rawLine[scanIdx] === '#') break;
        const ch = rawLine[scanIdx]!;
        if (ch === '"' || ch === "'") {
          const tri = rawLine.slice(scanIdx, scanIdx + 3);
          if (tri === '"""' || tri === "'''") {
            pyTripleQuote = tri;
            openedOrClosedHere = true;
            scanIdx += 3;
            continue;
          }
          // Skip single-quoted string so triple quotes inside "..." don't toggle docstring mode.
          scanIdx++;
          while (scanIdx < rawLine.length) {
            if (rawLine[scanIdx] === '\\') { scanIdx += 2; continue; }
            if (rawLine[scanIdx] === ch) { scanIdx++; break; }
            scanIdx++;
          }
          continue;
        }
        scanIdx++;
      } else {
        if (rawLine[scanIdx] === '\\') { scanIdx += 2; continue; }
        if (rawLine.startsWith(pyTripleQuote, scanIdx)) {
          pyTripleQuote = null;
          openedOrClosedHere = true;
          scanIdx += 3;
          continue;
        }
        scanIdx++;
      }
    }
    if (wasInTriple || pyTripleQuote !== null || openedOrClosedHere) continue;
    const isTypeCheckLine = typeCheckLines.has(lineNum);
    const impConf = isTypeCheckLine ? ('type_only' as const) : ('extracted' as const);
    const t = rawLine.trim();
    if (!t || t.startsWith('#')) continue;

    const impM = /^import\s+([A-Za-z0-9_.]+)(?:\s+as\s+([A-Za-z0-9_]+))?/.exec(t);
    if (impM?.[1]) {
      const target = resolvePythonImport(repoRoot, absFile, impM[1], 0);
      if (target && !seenImports.has(`${target}:${lineNum}`)) {
        seenImports.add(`${target}:${lineNum}`);
        edges.push({ toFqPath: target, toFqn: impM[1], kind: 'imports', confidence: impConf, line: lineNum });
        const alias = impM[2] ?? impM[1].split('.').pop() ?? impM[1];
        importedMods.set(alias, target);
      }
      continue;
    }

    const fromHead = /^from\s+(\.*)\s*([A-Za-z0-9_.]*)\s+import\s+(.*)$/.exec(t);
    if (fromHead) {
      const dots = fromHead[1]?.length ?? 0;
      const modSpec = fromHead[2] ?? '';
      let rawSpec = (fromHead[3] ?? '').replace(/#.*$/, '').trim();
      // Accumulate multiline parenthesized imports: `from x import (\n  a,\n  b,\n)`
      if (rawSpec.includes('(') && !rawSpec.includes(')')) {
        const parts = [rawSpec];
        let j = i + 1;
        while (j < lines.length && j <= i + 40) {
          const cont = (lines[j] ?? '').replace(/#.*$/, '').trim();
          parts.push(cont);
          if (cont.includes(')')) {
            i = j;
            break;
          }
          j++;
        }
        rawSpec = parts.join(' ');
      }
      const rawItems = rawSpec.replace(/[()]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
      const isStar = rawItems.includes('*');
      const pairs = rawItems
        .filter((x) => x !== '*')
        .map((x) => {
          const [orig, alias] = x.split(/\s+as\s+/);
          return { orig: orig!.trim(), local: (alias ?? orig)!.trim() };
        });
      const target = resolvePythonImport(repoRoot, absFile, modSpec, dots, pairs.map((p) => p.orig));
      if (target) {
        if (!seenImports.has(`${target}:${lineNum}`)) {
          seenImports.add(`${target}:${lineNum}`);
          edges.push({
            toFqPath: target,
            toFqn: `${'.'.repeat(dots)}${modSpec}` || pairs[0]?.orig || target,
            kind: 'imports',
            confidence: impConf,
            line: lineNum,
          });
        }
        const canHaveSubmodules = dots > 0 || target.endsWith('/__init__.py');
        for (const p of pairs) {
          const subTarget = canHaveSubmodules ? resolvePythonImport(repoRoot, absFile, modSpec, dots, [p.orig]) : null;
          if (subTarget && subTarget.endsWith(`/${p.orig}.py`)) importedMods.set(p.local, subTarget);
          else importedFns.set(p.local, { file: target, name: p.orig });
          if (isInitFile && !isTypeCheckLine) {
            reexports.push({ exportName: p.local, targetFilePath: subTarget ?? target, origName: p.orig, isStar: false, line: lineNum });
          }
        }
        if (isInitFile && isStar && !isTypeCheckLine) {
          reexports.push({ exportName: '*', targetFilePath: target, origName: '*', isStar: true, line: lineNum });
        }
      }
    }
  }

  // Extract Python ORM + dataclass DTO entities in pure JS.
  const ormResult = extractPythonOrmEntities(relPath, source);
  const entities: ExtractedEntity[] = [...ormResult.entities];
  const ormNames = new Set(entities.map((e) => e.name));
  for (const sym of symbols) {
    if (sym.kind !== 'dto' || ormNames.has(sym.name)) continue;
    const fields: ExtractedEntityField[] = [];
    for (let ln = sym.startLine; ln < sym.endLine && ln < lines.length; ln++) {
      const fm = /^\s{2,}([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([^=]+?)(?:\s*=.*)?$/.exec(lines[ln]!);
      if (fm?.[1] && fm[2] && !fm[1].startsWith('_')) {
        fields.push({ name: fm[1], type: fm[2].trim(), required: !lines[ln]!.includes('=') && !/Optional|None/.test(fm[2]) });
      }
    }
    if (fields.length > 0) {
      entities.push({ name: sym.name, normName: normalizeEntityName(sym.name), sourceKind: 'api_dto', startLine: sym.startLine, endLine: sym.endLine, fields });
    }
  }

  // Bind callSites to resolved files (`importedFns` / `importedMods` / self-file).
  const localFnNames = new Set(symbols.filter((s) => s.kind === 'function' || s.kind === 'method').map((s) => s.name));
  const callSites: ExtractedCallSite[] = [];
  for (const cs of callSitesIn) {
    const lineText = lines[cs.line - 1] ?? '';
    const dotNeedle = `.${cs.calleeName}`;
    const dotPos = lineText.indexOf(dotNeedle);
    let dotMod: string | null = null;
    if (dotPos > 0) {
      const afterPos = dotPos + dotNeedle.length;
      let p = afterPos;
      while (p < lineText.length && (lineText[p] === ' ' || lineText[p] === '\t')) p++;
      if (lineText[p] === '(') {
        let s = dotPos - 1;
        while (s >= 0 && /[A-Za-z0-9_]/.test(lineText[s]!)) s--;
        const mod = lineText.slice(s + 1, dotPos);
        if (mod && /^[A-Za-z_]/.test(mod)) dotMod = mod;
      }
    }
    let calleeFile = relPath;
    let calleeName = cs.calleeName;
    if (dotMod && importedMods.has(dotMod)) {
      calleeFile = importedMods.get(dotMod)!;
    } else if (!dotMod && importedFns.has(cs.calleeName)) {
      const hit = importedFns.get(cs.calleeName)!;
      calleeFile = hit.file;
      calleeName = hit.name;
    } else if (dotMod || !localFnNames.has(cs.calleeName)) {
      continue;
    }
    callSites.push({
      calleeName,
      calleeFilePath: calleeFile,
      positionalCount: cs.positionalCount,
      keywordNames: cs.keywordNames,
      hasStarArgs: cs.hasStarArgs,
      hasDoubleStar: cs.hasDoubleStar,
      line: cs.line,
    });
  }

  return { entities, entityRelations: ormResult.entityRelations, callSites, reexports };
}

function buildRecordFromNativeResult(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang,
  rich: BesraNativeResult,
): ExtractedFileRecord | null {
  if (rich.parseError && !rich.isCuda && lang !== 'c' && lang !== 'cpp') {
    return null;
  }

  const symbols: ExtractedSymbol[] = rich.symbols.map((s) => ({
    fqn: s.fqn,
    name: s.name,
    kind: mapKernelKind(s.kind),
    signature: s.signature,
    startLine: s.startLine,
    endLine: s.endLine,
    isExported: s.isExported,
    loc: Math.max(1, s.loc),
    bodyHash: s.bodyHash ?? undefined,
    normAstHash: s.normAstHash ?? undefined,
    shingles: s.shingles && s.shingles.length > 0 ? s.shingles : undefined,
    lshBands: s.lshBands ?? undefined,
    constValue: s.constValue ?? undefined,
    paramSpec: s.paramSpec
      ? ({
          params: s.paramSpec.params,
          minArgs: s.paramSpec.minArgs,
          maxArgs: s.paramSpec.maxArgs ?? null,
          hasKwargs: s.paramSpec.hasKwargs,
        } satisfies SymbolParamSpec)
      : undefined,
  }));

  const edges: ExtractedEdge[] = [];
  const absFile = path.resolve(repoRoot, relPath);
  if (rich.includes.length > 0 && (lang === 'c' || lang === 'cpp')) {
    for (const inc of rich.includes) {
      const target = resolveLocalInclude(repoRoot, absFile, inc.path);
      if (target && target !== relPath) {
        edges.push({ toFqPath: target, toFqn: inc.path, kind: 'imports', confidence: 'extracted', line: inc.line });
      }
    }
  }

  for (const e of rich.edges) {
    const mapped = mapEdgeKind(e.kind);
    if (!mapped) continue;
    if (mapped === 'imports' && (lang === 'c' || lang === 'cpp' || lang === 'python')) continue;

    if (mapped === 'imports') {
      let resolved: string | null = null;
      if (lang === 'go') resolved = resolveGoImport(repoRoot, absFile, e.toFqn.replace(/^"|"$/g, ''));
      else if (lang === 'rust') resolved = resolveRustUsePath(repoRoot, absFile, e.toFqn);
      else if (lang === 'csharp') resolved = resolveCsUsing(repoRoot, absFile, e.toFqn);
      else if (lang === 'php') resolved = resolvePsr4Class(repoRoot, absFile, e.toFqn);
      else if (lang === 'js' || lang === 'ts') resolved = resolveTsImport(repoRoot, absFile, e.toFqn.replace(/^['"]|['"]$/g, ''));
      if (resolved && resolved !== relPath) {
        edges.push({ toFqPath: resolved, toFqn: e.toFqn, kind: 'imports', confidence: 'extracted', line: Math.max(1, e.line) });
      } else {
        edges.push({ toFqn: e.toFqn, kind: 'imports', confidence: 'extracted', line: Math.max(1, e.line) });
      }
      continue;
    }

    edges.push({
      fromSymbolFqn:
        e.fromSymbolFqn && lang === 'python' && !e.fromSymbolFqn.includes('#')
          ? `${relPath}#${e.fromSymbolFqn}`
          : e.fromSymbolFqn ?? undefined,
      toFqn: e.toFqn,
      kind: mapped,
      confidence: e.confidence === 'type_only' ? 'type_only' : 'extracted',
      line: Math.max(1, e.line),
    });
  }

  let entities: ExtractedEntity[] = [];
  let entityRelations: ExtractedEntityRelation[] = [];
  let callSites: ExtractedCallSite[] = [];
  let reexports: ExtractedReexport[] = [];

  if (lang === 'python') {
    const pyPost = applyPythonPostPass(repoRoot, relPath, source, symbols, edges, rich.callSites);
    entities = pyPost.entities;
    entityRelations = pyPost.entityRelations;
    callSites = pyPost.callSites;
    reexports = pyPost.reexports;
  } else if (lang === 'csharp') {
    if (hasEfCoreMarkers(source)) {
      const ef = extractEfCoreEntities(relPath, source);
      entities = ef.entities;
      entityRelations = ef.entityRelations;
    }
    if (entities.length === 0) {
      entities = extractBraceDtoEntities(
        source,
        /\b(?:public|internal)?\s*(?:sealed\s+)?(?:partial\s+)?(?:record|struct|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b[^{]*\{/,
        /^(?:public|internal)?\s*([A-Za-z_][A-Za-z0-9_<>,?]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/,
      ).map((e) => ({
        ...e,
        fields: e.fields.map((f) => ({ name: f.type, type: f.name, required: f.required })),
      }));
    }
  } else if (lang === 'go') {
    entities = extractBraceDtoEntities(
      source,
      /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+struct\s*\{/,
      /^([A-Za-z_][A-Za-z0-9_]*)\s+([*[\]A-Za-z0-9_.]+)(?:\s+`[^`]*`)?$/,
    );
  } else if (lang === 'rust') {
    entities = extractBraceDtoEntities(
      source,
      /^(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/,
      /^(?:pub(?:\([^)]*\))?\s+)?([a-z_][A-Za-z0-9_]*)\s*:\s*([^,]+),?$/,
    );
    // Rust `mod foo;` module edges and `#[tauri::command]` IPC route symbols
    const lines = source.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      const modM = /^(?:pub\s+)?mod\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*;/.exec(trimmed);
      if (modM?.[1]) {
        const modTarget = resolveRustUsePath(repoRoot, absFile, `use self::${modM[1]};`);
        if (modTarget) {
          edges.push({ toFqPath: modTarget, toFqn: `mod ${modM[1]}`, kind: 'imports', confidence: 'extracted', line: i + 1 });
        }
      }
      if (/#\[\s*tauri::command\b/.test(trimmed)) {
        for (let j = i + 1; j < Math.min(lines.length, i + 5); j++) {
          const fnM = /(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(lines[j]!);
          if (fnM?.[1]) {
            symbols.push({
              fqn: `ipc:${fnM[1]}`,
              name: `ipc:${fnM[1]}`,
              kind: 'route',
              signature: `#[tauri::command] fn ${fnM[1]}`,
              startLine: j + 1,
              endLine: j + 1,
              isExported: true,
              loc: 1,
            });
            break;
          }
        }
      }
    }
  }

  const fileLayer = inferLayer(relPath);
  if ((lang === 'js' || lang === 'ts') && fileLayer !== 'test') {
    const seenSeam = new Set<string>();
    const jsLines = source.split(/\r?\n/);
    for (let i = 0; i < jsLines.length; i++) {
      const ln = jsLines[i]!;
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

  const loopIoSites: ExtractedLoopIo[] = rich.loopIoSites.map((io) => ({
    symbolFqn:
      io.symbolFqn && lang === 'python' && !io.symbolFqn.includes('#')
        ? `${relPath}#${io.symbolFqn}`
        : io.symbolFqn ?? undefined,
    line: io.line,
    ioKind:
      io.ioKind === 'http' || io.ioKind === 'orm_lazy' || io.ioKind === 'llm'
        ? io.ioKind
        : 'db_query',
    snippet: io.snippet,
  }));

  const hygieneIssues: ExtractedHygieneIssue[] = rich.hygieneIssues.map((h) => ({
    kind:
      h.kind === 'unreasoned_suppression' || h.kind === 'env_key' || h.kind === 'client_server_leak'
        ? h.kind
        : 'swallowed_error',
    line: h.line,
    snippet: h.snippet,
  }));

  let effectiveParseError: string | null = rich.parseError ?? null;
  if (
    effectiveParseError &&
    !effectiveParseError.startsWith('partial:') &&
    (lang === 'c' || lang === 'cpp') &&
    symbols.length > 0 &&
    /\[\[\s*(?:nodiscard|maybe_unused|deprecated|likely|unlikely|no_unique_address|fallthrough|noreturn|gnu::|clang::|msvc::)[^\]]*\]\]|\b(?:requires|concept|consteval|constinit|co_await|co_return|co_yield|typename|WINAPI|APIENTRY|CALLBACK|CUDART_CB|CUDARTAPI|CUDA_CB|__stdcall|__cdecl|__fastcall|__declspec|__attribute__|__user|__init|__exit|__iomem|__force)\b|::\*|\{\s*\.[A-Za-z_]\w*\s*=|operator\s*(?:==|<=>)/m.test(
      source,
    )
  ) {
    effectiveParseError = null;
  }

  const record: ExtractedFileRecord = {
    relPath,
    lang,
    mtimeMs: stat.mtimeMs,
    byteSize: rich.byteSize ?? stat.byteSize,
    contentHash: rich.contentHash ?? sha1Hex(source),
    loc: rich.loc ?? countLines(source),
    layer: inferLayer(relPath),
    parseError: effectiveParseError,
    symbols,
    edges,
    entities,
    entityRelations,
    loopIoSites,
    callSites: callSites.length > 0 ? callSites : undefined,
    hygieneIssues: hygieneIssues.length > 0 ? hygieneIssues : undefined,
    reexports: reexports.length > 0 ? reexports : undefined,
  };
  if (rich.postPassApplied) {
    rustPostPassRecords.add(record);
  }
  return record;
}

export function tryExtractDiskBatchWithRustKernel(
  repoRoot: string,
  items: ReadonlyArray<{
    relPath: string;
    absPath: string;
    stat: { mtimeMs: number; byteSize: number };
    lang: SupportedLang;
  }>,
  opts: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): Map<string, ExtractedFileRecord> {
  const out = new Map<string, ExtractedFileRecord>();
  if (items.length === 0 || !opts.fastKernel || opts.forceWasm) return out;
  const loaded = loadKernelCached(opts.env);
  if (!loaded.mod || typeof loaded.mod.extractDiskBatch !== 'function') return out;

  const eligible: Array<{ item: (typeof items)[number]; kLang: string }> = [];
  for (const item of items) {
    if (
      item.lang !== 'c' &&
      item.lang !== 'cpp' &&
      item.lang !== 'go' &&
      item.lang !== 'rust' &&
      item.lang !== 'csharp' &&
      item.lang !== 'python' &&
      item.lang !== 'java' &&
      item.lang !== 'kotlin' &&
      item.lang !== 'php' &&
      item.lang !== 'js' &&
      item.lang !== 'ts'
    ) {
      continue;
    }
    const kLang = mapSupportedLangToKernel(item.relPath, item.lang);
    if (!kLang || !loaded.info.languages.includes(kLang)) continue;
    eligible.push({ item, kLang });
  }
  if (eligible.length === 0) return out;

  const profileEnabled = (opts.env?.BESRA_PROFILE ?? process.env.BESRA_PROFILE) === '1';
  try {
    const tNative0 = profileEnabled ? performance.now() : 0;
    const batchResults = loaded.mod.extractDiskBatch(
      eligible.map((e) => ({ filePath: e.item.relPath, absPath: e.item.absPath, language: e.kLang })),
    );
    if (profileEnabled) {
      diskBatchProfile.calls++;
      diskBatchProfile.filesTotal += eligible.length;
      diskBatchProfile.nativeExtractMs += performance.now() - tNative0;
    }
    const byPath = new Map<string, (typeof items)[number]>();
    for (const e of eligible) byPath.set(e.item.relPath, e.item);
    for (const res of batchResults) {
      if (!res?.result || res.error) continue;
      const item = byPath.get(res.filePath);
      if (!item) continue;
      // C/C++/Java/Kotlin/PHP need zero JS source copy when postPassApplied ran in Rust;
      // Go/Rust/C#/Python/JS/TS still read source for ORM/DTO/import/API post-pass in JS.
      const needsSource =
        item.lang === 'go' ||
        item.lang === 'rust' ||
        item.lang === 'csharp' ||
        item.lang === 'python' ||
        item.lang === 'js' ||
        item.lang === 'ts';
      const tRead0 = profileEnabled && needsSource ? performance.now() : 0;
      const source = needsSource ? fs.readFileSync(item.absPath, 'utf8') : '';
      if (profileEnabled && needsSource) {
        diskBatchProfile.filesSourceRead++;
        diskBatchProfile.jsReadSourceMs += performance.now() - tRead0;
      }
      // Defer schema/DTO/re-export/complex TS & JS files to full extractTsFile for 100% AST hook parity.
      if (item.lang === 'ts' && (res.result.parseError || TS_COMPLEX_PATH_RE.test(item.relPath) || TS_COMPLEX_MARKER_RE.test(source))) {
        continue;
      }
      if (item.lang === 'js' && (res.result.parseError || JS_COMPLEX_MARKER_RE.test(source))) {
        continue;
      }
      const tMap0 = profileEnabled ? performance.now() : 0;
      const rec = buildRecordFromNativeResult(repoRoot, item.relPath, source, item.stat, item.lang, res.result);
      if (profileEnabled) {
        diskBatchProfile.jsMapRecordsMs += performance.now() - tMap0;
      }
      if (rec) out.set(item.relPath, rec);
    }
  } catch {
    return out;
  }
  return out;
}

export function tryExtractBatchWithRustKernel(
  repoRoot: string,
  items: ReadonlyArray<{
    relPath: string;
    source: string;
    stat: { mtimeMs: number; byteSize: number };
    lang: SupportedLang;
  }>,
  opts: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): Map<string, ExtractedFileRecord> {
  const out = new Map<string, ExtractedFileRecord>();
  if (items.length === 0 || !opts.fastKernel || opts.forceWasm) return out;
  const loaded = loadKernelCached(opts.env);
  if (!loaded.mod || typeof loaded.mod.extractBesraBatch !== 'function') return out;

  const eligible: Array<{
    item: (typeof items)[number];
    kLang: string;
  }> = [];
  for (const item of items) {
    if (!canRouteToRustKernel(item.lang, item.source, opts)) continue;
    const kLang = mapSupportedLangToKernel(item.relPath, item.lang);
    if (!kLang) continue;
    eligible.push({ item, kLang });
  }
  if (eligible.length === 0) return out;

  try {
    const batchResults = loaded.mod.extractBesraBatch(
      eligible.map((e) => ({ filePath: e.item.relPath, content: e.item.source, language: e.kLang })),
    );
    const byPath = new Map<string, { item: (typeof items)[number] }>();
    for (const e of eligible) byPath.set(e.item.relPath, { item: e.item });
    for (const res of batchResults) {
      if (!res?.result || res.error) continue;
      const hit = byPath.get(res.filePath);
      if (!hit) continue;
      const rec = buildRecordFromNativeResult(
        repoRoot,
        hit.item.relPath,
        hit.item.source,
        hit.item.stat,
        hit.item.lang,
        res.result,
      );
      if (rec) out.set(hit.item.relPath, rec);
    }
  } catch {
    return out;
  }
  return out;
}

export function tryExtractWithRustKernel(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang,
  opts: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): ExtractedFileRecord | null {
  if (!canRouteToRustKernel(lang, source, opts)) return null;
  const loaded = loadKernelCached(opts.env);
  if (!loaded.mod) return null;

  try {
    if (typeof loaded.mod.extractBesraFile === 'function') {
      const kLang = mapSupportedLangToKernel(relPath, lang);
      if (!kLang) return null;
      const rich = loaded.mod.extractBesraFile(relPath, source, kLang);
      return buildRecordFromNativeResult(repoRoot, relPath, source, stat, lang, rich);
    }

    // Legacy raw-buffer fallback
    const contract = loaded.mod.contractInfo();
    const buffers = loaded.mod.extractFile(relPath, source, lang);
    if (!buffers || buffers.meta.length < META_SIZE) return null;
    if (buffers.meta.readUInt8(0) !== EXPECTED_ABI_VERSION) return null;
    if (buffers.meta.readUInt32LE(META_ERRORS_OFF) !== NONE) return null;

    const nodeCount = buffers.meta.readUInt32LE(META_NODE_COUNT);
    const refCount = buffers.meta.readUInt32LE(META_REF_COUNT);
    const symbols: ExtractedSymbol[] = [];
    const edges: ExtractedEdge[] = [];

    for (let i = 0; i < nodeCount; i++) {
      const row = buffers.nodes.subarray(i * NODE_ROW_SIZE, (i + 1) * NODE_ROW_SIZE);
      const rawKind = contract.nodeKinds[row.readUInt8(0)];
      if (rawKind === 'file' || rawKind === 'module' || rawKind === 'namespace' || rawKind === 'package') {
        continue;
      }
      const name = readArenaStr(buffers.arena, row, 20);
      if (!name) continue;
      const fqn = readArenaStr(buffers.arena, row, 28) ?? name;
      const startLine = row.readUInt32LE(4);
      const endLine = Math.max(startLine, row.readUInt32LE(8));
      const signature = readArenaStr(buffers.arena, row, 52) ?? `${rawKind ?? 'fn'} ${name}`;
      symbols.push({
        fqn,
        name,
        kind: mapKernelKind(rawKind),
        signature,
        startLine,
        endLine,
        isExported: true,
        loc: Math.max(1, endLine - startLine + 1),
      });
    }

    for (let i = 0; i < refCount; i++) {
      const row = buffers.refs.subarray(i * REF_ROW_SIZE, (i + 1) * REF_ROW_SIZE);
      const kindIdx = row.readUInt8(4);
      const edgeKind = contract.edgeKinds[kindIdx];
      if (edgeKind !== 'imports') continue;
      const refName = readArenaStr(buffers.arena, row, 16);
      const line = row.readUInt32LE(8);
      if (refName) {
        edges.push({ toFqn: refName, kind: 'imports', line });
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
      parseError: null,
      symbols,
      edges,
      entities: [],
      entityRelations: [],
      loopIoSites: [],
    };
  } catch {
    return null;
  }
}
