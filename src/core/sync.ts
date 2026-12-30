import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { openRepoStore, type BesraStore } from '../adapters/sqlite-store.js';
import {
  formatRustKernelProfile,
  hasRustPostPass,
  probeRustKernel,
  resetRustKernelProfile,
  runTsJsBatchPrePassWithRustKernel,
  runTsJsPrePassWithRustKernel,
  tryExtractBatchWithRustKernel,
  tryExtractDiskBatchWithRustKernel,
  tryExtractWithRustKernel,
} from '../adapters/rust-kernel.js';
import { resolveGitDir } from './cochange.js';
import { loadBesraConfig, resolveAllowNativeBinary, resolveEffectiveFastKernel } from './config.js';
import { beginSyncProbeCache, endSyncProbeCache } from './file-probe-cache.js';
import {
  detectFileLang,
  inferLayer,
  isIgnoredRelPath,
  normalizeRepoRoot,
  walkRepoSourceFiles,
  type SupportedLang,
} from './paths.js';
import { extractAiContractsFromTs } from '../extractors/ai-contract-extractor.js';
import { extractJavaFile, extractKotlinFile } from '../extractors/android-extractor.js';
import { extractAndroidManifestFile, extractGradleFile } from '../extractors/android-seams.js';
import { extractCppFile } from '../extractors/cpp-extractor.js';
import { extractCSharpFile } from '../extractors/csharp-extractor.js';
import { extractDartFile } from '../extractors/dart-extractor.js';
import { extractDrizzleTablesFromTs } from '../extractors/entities/drizzle.js';
import { extractPrismaFile } from '../extractors/entities/prisma.js';
import { getCachedActiveProviders } from '../extractors/entities/registry.js';
import { extractSqlFile } from '../extractors/entities/sql-ddl.js';
import { extractGoFile } from '../extractors/go-extractor.js';
import { extractDockerComposeFile, extractTerraformFile } from '../extractors/infra-seams.js';
import { extractLiquidFile } from '../extractors/liquid-extractor.js';
import { extractLuaFile } from '../extractors/lua-extractor.js';
import { detectSubprojects } from '../extractors/manifest-extractor.js';
import { extractGraphQlFile, extractOpenApiFile } from '../extractors/manifest-extractor.js';
import { extractMarkdownFile } from '../extractors/markdown-extractor.js';
import { extractPhpFile } from '../extractors/php-extractor.js';
import { extractPowerShellFile } from '../extractors/powershell-extractor.js';
import { countLines, extractInlineDocTags, findUnreasonedSuppressions, sha1Hex, type ExtractedFileRecord, type ExtractedHygieneIssue } from '../extractors/protocol.js';
import { extractPythonFile } from '../extractors/python-extractor.js';
import { extractRubyFile } from '../extractors/ruby-extractor.js';
import { extractRustFile } from '../extractors/rust-extractor.js';
import { extractSolidityFile } from '../extractors/solidity-extractor.js';
import { extractSwiftFile } from '../extractors/swift-extractor.js';
import { tierToExtractedFileRecord } from '../extractors/tier-adapter.js';
import { extractSfcFile, extractTsFile, registerTsSourceHook } from '../extractors/ts-extractor.js';
import { recomputeCommunities } from '../store/communities.js';

export type LanguageFileExtractor = (
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang,
) => Promise<ExtractedFileRecord> | ExtractedFileRecord;

const extraExtractors = new Map<SupportedLang, LanguageFileExtractor>();

export function registerLanguageExtractor(langs: readonly SupportedLang[], fn: LanguageFileExtractor): void {
  for (const lang of langs) {
    extraExtractors.set(lang, fn);
  }
}

// Wire built-in polyglot, entity, and AI contract extractors.
registerTsSourceHook(extractAiContractsFromTs);
registerTsSourceHook(extractDrizzleTablesFromTs);
registerLanguageExtractor(['php'], extractPhpFile);
registerLanguageExtractor(['kotlin'], extractKotlinFile);
registerLanguageExtractor(['java'], extractJavaFile);
registerLanguageExtractor(['sql'], extractSqlFile);
registerLanguageExtractor(['prisma'], extractPrismaFile);
registerLanguageExtractor(['python'], extractPythonFile);
registerLanguageExtractor(['go'], extractGoFile);
registerLanguageExtractor(['rust'], extractRustFile);
registerLanguageExtractor(['csharp'], extractCSharpFile);
registerLanguageExtractor(['c', 'cpp'], extractCppFile);
registerLanguageExtractor(['markdown'], extractMarkdownFile);
registerLanguageExtractor(['openapi'], extractOpenApiFile);
registerLanguageExtractor(['graphql'], extractGraphQlFile);
registerLanguageExtractor(['vue', 'svelte', 'astro'], (root, rel, src, st, lang) =>
  extractSfcFile(root, rel, src, st, lang === 'svelte' ? 'svelte' : lang === 'astro' ? 'astro' : 'vue'),
);
registerLanguageExtractor(['swift'], (_root, rel, src, st, lang) =>
  tierToExtractedFileRecord(rel, src, st, lang, extractSwiftFile(rel, src)),
);
registerLanguageExtractor(['dart'], (_root, rel, src, st, lang) =>
  tierToExtractedFileRecord(rel, src, st, lang, extractDartFile(rel, src)),
);
registerLanguageExtractor(['ruby'], (_root, rel, src, st, lang) =>
  tierToExtractedFileRecord(rel, src, st, lang, extractRubyFile(rel, src)),
);
registerLanguageExtractor(['lua', 'luau'], (_root, rel, src, st, lang) =>
  tierToExtractedFileRecord(rel, src, st, lang, extractLuaFile(rel, src)),
);
registerLanguageExtractor(['solidity'], (_root, rel, src, st, lang) =>
  tierToExtractedFileRecord(rel, src, st, lang, extractSolidityFile(rel, src)),
);
registerLanguageExtractor(['liquid'], (_root, rel, src, st, lang) =>
  tierToExtractedFileRecord(rel, src, st, lang, extractLiquidFile(rel, src)),
);
registerLanguageExtractor(['gradle'], extractGradleFile);
registerLanguageExtractor(['manifest'], extractAndroidManifestFile);
registerLanguageExtractor(['terraform'], extractTerraformFile);
registerLanguageExtractor(['compose'], extractDockerComposeFile);
registerLanguageExtractor(['powershell'], extractPowerShellFile);

function detectPolyglotSwallowedErrors(
  lang: SupportedLang,
  source: string,
): ExtractedHygieneIssue[] {
  const out: ExtractedHygieneIssue[] = [];
  let re: RegExp | null = null;
  if (lang === 'php' || lang === 'kotlin' || lang === 'java' || lang === 'csharp') {
    re = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  } else if (lang === 'go') {
    re = /\bif\s+err\s*!=\s*nil\s*\{\s*\}/g;
  } else if (lang === 'rust') {
    re = /\bErr\s*\([^)]*\)\s*=>\s*\{\s*\}/g;
  }
  if (!re) return out;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    if (/besra-ignore|allow-swallow/i.test(m[0])) continue;
    out.push({
      kind: 'swallowed_error',
      line: countLines(source.slice(0, m.index)),
      snippet: m[0].replace(/\s+/g, ' ').slice(0, 100),
    });
  }
  return out;
}

export async function extractOneFileFromSource(
  repoRoot: string,
  relPath: string,
  source: string,
  meta: { mtimeMs: number; byteSize: number } = { mtimeMs: 0, byteSize: Buffer.byteLength(source, 'utf8') },
  opts?: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): Promise<ExtractedFileRecord | null> {
  const lang = detectFileLang(relPath);
  if (!lang) return null;
  let record: ExtractedFileRecord;
  if (lang === 'ts' || lang === 'js') {
    const kernelRec =
      lang === 'js'
        ? tryExtractWithRustKernel(repoRoot, relPath, source, meta, lang, {
            fastKernel: opts?.fastKernel,
            forceWasm: opts?.forceWasm,
            env: opts?.env,
          })
        : null;
    if (kernelRec) {
      record = kernelRec;
    } else {
      const prePass =
        opts?.fastKernel && !opts?.forceWasm
          ? runTsJsPrePassWithRustKernel(relPath, source, lang, opts)
          : null;
      record = extractTsFile(repoRoot, relPath, source, meta, lang, prePass ?? undefined);
    }
  } else {
    const kernelRec = tryExtractWithRustKernel(repoRoot, relPath, source, meta, lang, {
      fastKernel: opts?.fastKernel,
      forceWasm: opts?.forceWasm,
      env: opts?.env,
    });
    if (kernelRec) {
      record = kernelRec;
    } else {
      const ext = extraExtractors.get(lang);
      record = ext
        ? await ext(repoRoot, relPath, source, meta, lang)
        : makeStubRecord(repoRoot, relPath, meta, lang);
    }
  }
  return hasRustPostPass(record) ? record : applyCommonFilePostPass(record, lang, source);
}

export interface SyncResult {
  repoRoot: string;
  indexed: number;
  reparsed: number;
  deleted: number;
  skipped: boolean;
  strategy: 'debounced' | 'cold' | 'git' | 'mtime' | 'touched';
  engine: string;
  durationMs: number;
  /** Set when the index was built by a different kernel than the current one (recommend init --force). */
  kernelChanged?: { from: string; to: string };
}

const lastSyncByDb = new Map<string, { atMs: number; fileCount: number }>();

function makeStubRecord(
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang,
): ExtractedFileRecord {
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
    edges: [],
    entities: [],
    entityRelations: [],
    loopIoSites: [],
  };
}

async function extractOneFile(
  repoRoot: string,
  relPath: string,
  opts?: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): Promise<ExtractedFileRecord | null> {
  const lang = detectFileLang(relPath);
  if (!lang) return null;
  const abs = path.join(repoRoot, relPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  const source = fs.readFileSync(abs, 'utf8');
  const meta = { mtimeMs: Math.trunc(stat.mtimeMs), byteSize: stat.size };
  return extractOneFileFromSource(repoRoot, relPath, source, meta, opts);
}

const gitStatusCache = new Map<string, { atMs: number; indexMtime: number; value: { head: string; dirtyPaths: string[] } | null }>();

function getGitDirtyPaths(repoRoot: string, bypassCache = false): { head: string; dirtyPaths: string[] } | null {
  try {
    // Support standard .git dirs as well as git worktrees / submodules (.git file).
    const gitDirs = resolveGitDir(repoRoot);
    if (!gitDirs) {
      return null;
    }
    let indexMtime = 0;
    try {
      const idxPath = path.join(gitDirs.gitDir, 'index');
      if (fs.existsSync(idxPath)) indexMtime = Math.trunc(fs.statSync(idxPath).mtimeMs);
    } catch {
      indexMtime = 0;
    }
    const cached = gitStatusCache.get(repoRoot);
    if (!bypassCache && cached && cached.indexMtime === indexMtime && Date.now() - cached.atMs < 200) {
      return cached.value;
    }
    const head = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const statusRaw = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain=v1', '-z'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const dirtyPaths: string[] = [];
    const tokens = statusRaw.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const code = entry.slice(0, 2);
      const filePart = entry.slice(3).replaceAll('\\', '/');
      if (filePart) dirtyPaths.push(filePart);
      if (code.includes('R') || code.includes('C')) {
        const next = tokens[i + 1];
        if (next) {
          dirtyPaths.push(next.replaceAll('\\', '/'));
          i++;
        }
      }
    }
    const value = { head, dirtyPaths };
    gitStatusCache.set(repoRoot, { atMs: Date.now(), indexMtime, value });
    return value;
  } catch {
    return null;
  }
}

const BATCH_SKIP_LANGS = new Set<SupportedLang>([
  'ts',
  'markdown',
  'sql',
  'prisma',
  'openapi',
  'graphql',
  'vue',
  'svelte',
  'astro',
  'gradle',
  'manifest',
  'terraform',
  'compose',
  'powershell',
]);

const PY_TYPE_CHECKING_IF_RE = /^([ \t]*)if\s+(?:[A-Za-z_][A-Za-z0-9_]*\.)?TYPE_CHECKING\b[^#]*:/;

/**
 * Returns 1-based line numbers inside Python `if TYPE_CHECKING:` / `if t.TYPE_CHECKING:` blocks
 * so type-only imports are tagged `confidence = 'type_only'` and excluded from runtime cycles.
 */
function findPythonTypeCheckingLines(source: string): Set<number> {
  const out = new Set<number>();
  if (!source.includes('TYPE_CHECKING')) return out;
  const lines = source.split(/\r?\n/);
  let inBlock = false;
  let blockIndent = -1;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      if (inBlock) out.add(i + 1);
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    if (inBlock) {
      if (indent > blockIndent) {
        out.add(i + 1);
        continue;
      }
      inBlock = false;
      blockIndent = -1;
    }
    const m = PY_TYPE_CHECKING_IF_RE.exec(raw);
    if (m) {
      inBlock = true;
      blockIndent = (m[1] ?? '').length;
      out.add(i + 1);
    }
  }
  return out;
}

const SELF_CHAIN_NOISE_ATTRS = new Set([
  'self', 'this', 'super', 'cls', 'obj', 'item', 'node', 'res', 'ret', 'val', 'tmp', 'ctx', 'req', 'app',
  'data', 'list', 'dict', 'set', 'map', 'str', 'int', 'args', 'kwargs', 'self', 'cls', 'out', 'err', 'log',
  'logger', 'config', 'conf', 'opts', 'options', 'params', 'state', 'result', 'results', 'response',
  'client', 'server', 'path', 'file', 'dir', 'name', 'type', 'key', 'value', 'values', 'keys', 'items',
  'text', 'body', 'line', 'lines', 'headers', 'meta', 'info', 'json', 'yaml', 'xml', 'http', 'url', 'env',
  'os', 'sys', 're', 'io', 'math', 'time', 'pytest', 'mock', 'unittest', 'assert', 'typing', 'asyncio',
]);

const PY_ATTR_CTOR_RE = /\b(?:self|this|[A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)\s*(?:new\s+)?([A-Z][A-Za-z0-9_]*)\s*(?:::\s*new\s*)?\(/g;
const PY_VAR_CTOR_RE = /^\s*(?:(?:const|let|var|val|mut)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*([A-Z][A-Za-z0-9_]*))?\s*:?=(?!=)\s*(?:new\s+)?([A-Z][A-Za-z0-9_]*)\s*(?:::\s*new\s*)?\(/gm;
const VAR_FACTORY_CALL_RE =
  /^\s*(?:(?:const|let|var|val|mut|auto)\s+)?(?:(?:self|this)\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?\s*:?=(?!=)\s*(?:await\s+)?(?:[A-Za-z_][A-Za-z0-9_]*(?:\.|::))?([a-z_][A-Za-z0-9_]*)\s*\(/gm;

const FACTORY_NOISE_VARS = new Set([
  'self', 'this', 'super', 'cls', 'i', 'j', 'k', 'x', 'y', 'v', 'ok', 'err', 'tmp', 'ret', 'val',
  'out', 'line', 'item', 'row', 'key', 'str', 'num', 'len', 'idx', 'pos', 'end', 'start', 'count',
  'total', 'flag', 'done', 'true', 'false', 'null', 'none', 'args', 'kwargs', 'data', 'list', 'dict',
]);

const FACTORY_NOISE_FNS = new Set([
  'len', 'str', 'int', 'float', 'bool', 'list', 'dict', 'set', 'tuple', 'open', 'range', 'print',
  'super', 'type', 'isinstance', 'issubclass', 'getattr', 'setattr', 'hasattr', 'delattr', 'next',
  'iter', 'sorted', 'reversed', 'filter', 'map', 'zip', 'enumerate', 'sum', 'min', 'max', 'abs',
  'round', 'format', 'repr', 'ord', 'chr', 'hex', 'bin', 'bytes', 'bytearray', 'any', 'all', 'vars',
  'dir', 'id', 'hash', 'input', 'eval', 'exec', 'compile', 'require', 'import', 'parseInt',
  'parseFloat', 'fetch', 'console', 'log', 'warn', 'error', 'debug', 'info', 'assert', 'panic',
  'vec', 'format', 'println', 'eprintln', 'todo', 'unimplemented', 'unreachable', 'sizeof', 'typeof',
]);

function extractDirectFactoryCallBeforeDot(lineText: string, dotIdx: number): string | null {
  // Matches `...get_service(...).method(` where `lineText[dotIdx - 1] === ')'`.
  if (dotIdx < 4 || lineText[dotIdx - 1] !== ')') return null;
  let depth = 0;
  let p = dotIdx - 1;
  while (p >= 0) {
    const ch = lineText[p]!;
    if (ch === ')') depth++;
    else if (ch === '(') {
      depth--;
      if (depth === 0) break;
    }
    p--;
  }
  if (p <= 0 || depth !== 0) return null;
  let end = p - 1;
  while (end >= 0 && lineText[end] === ' ') end--;
  let start = end;
  while (start >= 0 && /[A-Za-z0-9_]/.test(lineText[start]!)) start--;
  const fnName = lineText.slice(start + 1, end + 1);
  if (fnName.length < 3 || !/^[a-z_]/.test(fnName) || FACTORY_NOISE_FNS.has(fnName)) return null;
  return fnName;
}

/**
 * For chained attribute calls like `self.inventory.add_child(...)`, `inventory_module.inventory.add_host(...)`,
 * `this.controller.step(...)`, or 1-hop factory return bindings like `svc = get_service(); svc.process(...)`,
 * enriches call edges with either the constructor-bound class (`InventoryData.add_host`), a 1-hop factory
 * return-type hint (`svc:get_service()::process`), or the immediate receiver attribute (`inventory.add_child`)
 * so cross-file resolution binds them to the exact target class method.
 */
function enrichSelfAttrCallReceivers(record: ExtractedFileRecord, source: string): void {
  if (!source.includes('.')) return;
  const attrToClass = new Map<string, string>();
  PY_ATTR_CTOR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PY_ATTR_CTOR_RE.exec(source)) !== null) {
    const attr = m[1]!;
    const cls = m[2]!;
    if (attr.length >= 2 && cls.length >= 3 && !FACTORY_NOISE_VARS.has(attr.replace(/^_+/, '').toLowerCase())) {
      attrToClass.set(attr, cls);
    }
  }
  PY_VAR_CTOR_RE.lastIndex = 0;
  while ((m = PY_VAR_CTOR_RE.exec(source)) !== null) {
    const v = m[1]!;
    const cls = m[2] || m[3]!;
    if (v.length >= 2 && cls.length >= 3 && !FACTORY_NOISE_VARS.has(v.replace(/^_+/, '').toLowerCase())) {
      if (!attrToClass.has(v)) attrToClass.set(v, cls);
    }
  }

  const attrToFactoryFn = new Map<string, string>();
  VAR_FACTORY_CALL_RE.lastIndex = 0;
  while ((m = VAR_FACTORY_CALL_RE.exec(source)) !== null) {
    const v = m[1]!;
    const fn = m[2]!;
    const cleanV = v.replace(/^_+/, '').toLowerCase();
    if (
      v.length >= 1 &&
      fn.length >= 3 &&
      !FACTORY_NOISE_VARS.has(cleanV) &&
      !FACTORY_NOISE_FNS.has(fn) &&
      !attrToClass.has(v) &&
      !attrToFactoryFn.has(v)
    ) {
      attrToFactoryFn.set(v, fn);
    }
  }

  let lines: string[] | null = null;
  for (const edge of record.edges) {
    if (edge.kind !== 'calls') continue;
    const fn = edge.toFqn;
    if (!fn || fn.includes(':') || fn.includes('/') || edge.line < 1) continue;
    // Upgrade `inventory.add_host` or `holder.inventory.add_host` -> `InventoryData.add_host` or `inventory:get_inv()::add_host`.
    if (fn.includes('.')) {
      const dot = fn.lastIndexOf('.');
      const recv = fn.slice(0, dot);
      const lastSeg = recv.includes('.') ? recv.slice(recv.lastIndexOf('.') + 1) : recv;
      const method = fn.slice(dot + 1);
      if (!method) continue;
      const boundCls = attrToClass.get(recv) ?? attrToClass.get(lastSeg);
      if (boundCls) {
        edge.toFqn = `${boundCls}.${method}`;
        continue;
      }
      // Don't overwrite already-PascalCase class/module qualifiers.
      if (!/^[A-Z]/.test(lastSeg)) {
        const factoryFn = attrToFactoryFn.get(recv) ?? attrToFactoryFn.get(lastSeg);
        if (factoryFn) {
          edge.toFqn = `${lastSeg}:${factoryFn}()::${method}`;
        }
      }
      continue;
    }
    if (!lines) lines = source.split(/\r?\n/);
    const lineText = lines[edge.line - 1];
    if (!lineText) continue;
    const needle = `.${fn}(`;
    const idx = lineText.indexOf(needle);
    if (idx <= 0) continue;

    // Case 1: Direct chained factory call `get_service(...).process(...)`
    const directFactory = extractDirectFactoryCallBeforeDot(lineText, idx);
    if (directFactory) {
      edge.toFqn = `${directFactory}()::${fn}`;
      continue;
    }

    let start = idx - 1;
    while (start >= 0 && /[A-Za-z0-9_]/.test(lineText[start]!)) start--;
    const attr = lineText.slice(start + 1, idx);
    if (attr.length < 1) continue;
    const boundCls = attrToClass.get(attr);
    if (boundCls) {
      edge.toFqn = `${boundCls}.${fn}`;
      continue;
    }
    const factoryFn = attrToFactoryFn.get(attr);
    if (factoryFn) {
      edge.toFqn = `${attr}:${factoryFn}()::${fn}`;
      continue;
    }
    if (attr.length < 3 || start < 1 || lineText[start] !== '.') continue;
    // Must be a chained attribute `<obj>.<attr>.<fn>(` where `<obj>` is an identifier.
    if (!/[A-Za-z0-9_\])]/.test(lineText[start - 1]!)) continue;
    const cleanAttr = attr.replace(/^_+/, '').toLowerCase();
    if (cleanAttr.length < 3 || SELF_CHAIN_NOISE_ATTRS.has(cleanAttr)) continue;
    edge.toFqn = `${attr}.${fn}`;
  }
}

function applyCommonFilePostPass(
  record: ExtractedFileRecord,
  lang: SupportedLang,
  source: string,
): ExtractedFileRecord {
  if (lang === 'python' && source.includes('TYPE_CHECKING')) {
    const tcLines = findPythonTypeCheckingLines(source);
    if (tcLines.size > 0) {
      for (const edge of record.edges) {
        if (edge.kind === 'imports' && tcLines.has(edge.line)) {
          edge.confidence = 'type_only';
        }
      }
    }
  }
  if (
    lang === 'python' ||
    lang === 'ts' ||
    lang === 'js' ||
    lang === 'rust' ||
    lang === 'go' ||
    lang === 'php' ||
    lang === 'java' ||
    lang === 'kotlin' ||
    lang === 'csharp'
  ) {
    enrichSelfAttrCallReceivers(record, source);
  }
  if (lang !== 'markdown' && lang !== 'openapi' && lang !== 'graphql' && lang !== 'manifest') {
    const tags = extractInlineDocTags(source);
    for (const tag of tags) {
      record.edges.push({ toFqn: `doc:${tag.target}`, kind: 'documents', confidence: 'extracted', line: tag.line });
    }
    const extraHygiene: ExtractedHygieneIssue[] = [
      ...detectPolyglotSwallowedErrors(lang, source),
      ...findUnreasonedSuppressions(source).map((s) => ({
        kind: 'unreasoned_suppression' as const,
        line: s.line,
        snippet: s.snippet,
      })),
    ];
    if (extraHygiene.length > 0) {
      record.hygieneIssues = [...(record.hygieneIssues ?? []), ...extraHygiene];
    }
  }
  return record;
}

function getGitChangedSinceCommit(repoRoot: string, fromHead: string, toHead: string): string[] | null {
  try {
    const raw = execFileSync('git', ['-C', repoRoot, 'diff', '--name-only', '--no-renames', fromHead, toHead], {
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const paths = raw
      .split(/\r?\n/)
      .map((l) => l.trim().replaceAll('\\', '/'))
      .filter(Boolean);
    if (paths.length > 500) return null;
    return paths;
  } catch {
    return null;
  }
}

export const INDEX_SCHEMA_VERSION = '12';
// WASM kernel version stamp. Bump when the parsing modules (web-tree-sitter,
// @repomix/tree-sitter-wasms, @lumis-sh/wasm-sql) are updated so the index
// kernel_signature changes and sync recommends `init --force` to rebuild.
const WASM_KERNEL_VERSION = '0.1.0';
const inFlightSyncByKey = new Map<string, Promise<SyncResult>>();

export interface SyncProgressEvent {
  phase: 'scan' | 'parse' | 'store' | 'link' | 'communities' | 'done';
  current?: number;
  total?: number;
  label?: string;
}

/** Normalize a kernel signature — new r:/w: form or legacy besra-kernel@/wasm — to
 *  {cls, ver} so both a wasm↔rust class flip and a same-kernel version bump are detected,
 *  while the signature-format migration itself does not read as a kernel change. */
export function normalizeKernelSig(sig: string | null | undefined): { cls: 'r' | 'w'; ver: string } {
  const s = (sig ?? '').trim();
  if (s.startsWith('r:besra-kernel@')) return { cls: 'r', ver: s.slice('r:besra-kernel@'.length) };
  if (s.startsWith('w:')) {
    const rest = s.slice('w:'.length);
    const at = rest.indexOf('@');
    return { cls: 'w', ver: at >= 0 ? rest.slice(at + 1) : '' };
  }
  if (s.startsWith('besra-kernel@')) return { cls: 'r', ver: s.slice('besra-kernel@'.length) };
  if (s === 'wasm') return { cls: 'w', ver: '' };
  return { cls: 'r', ver: s };
}

export async function ensureRepoSynced(
  rawRepoRoot: string,
  opts?: {
    force?: boolean;
    store?: BesraStore;
    env?: NodeJS.ProcessEnv;
    fastKernel?: boolean;
    forceWasm?: boolean;
    onProgress?: (event: SyncProgressEvent) => void;
  },
): Promise<SyncResult> {
  const repoRoot = normalizeRepoRoot(rawRepoRoot);
  const key = `${repoRoot}|${opts?.env?.BESRA_DATA_DIR ?? ''}`;
  if (!opts?.force && !opts?.onProgress) {
    const inFlight = inFlightSyncByKey.get(key);
    if (inFlight) return inFlight;
  }
  const promise = ensureRepoSyncedImpl(repoRoot, opts);
  inFlightSyncByKey.set(key, promise);
  try {
    return await promise;
  } finally {
    if (inFlightSyncByKey.get(key) === promise) {
      inFlightSyncByKey.delete(key);
    }
  }
}

async function ensureRepoSyncedImpl(
  repoRoot: string,
  opts?: {
    force?: boolean;
    store?: BesraStore;
    env?: NodeJS.ProcessEnv;
    fastKernel?: boolean;
    forceWasm?: boolean;
    onProgress?: (event: SyncProgressEvent) => void;
  },
): Promise<SyncResult> {
  const t0 = performance.now();
  const cfg = loadBesraConfig(repoRoot);
  const store = opts?.store ?? openRepoStore(repoRoot, { env: opts?.env });
  const prevKernelSig = store.getMeta('kernel_signature');
  const prevKernelNorm = normalizeKernelSig(prevKernelSig);
  const useFastKernel = opts?.forceWasm
    ? false
    : typeof opts?.fastKernel === 'boolean'
      ? opts.fastKernel
      : resolveEffectiveFastKernel(undefined, repoRoot, opts?.env) ||
        (Boolean(prevKernelSig) && prevKernelNorm.cls === 'r' && resolveAllowNativeBinary(undefined, opts?.env));
  const probe = useFastKernel ? probeRustKernel(opts?.env) : null;
  const kernelAvailable = Boolean(probe?.available);
  const engineLabel = kernelAvailable ? `Rust kernel v${probe!.kernelVersion ?? '0.2.0'}` : 'pure WASM';
  const curKernelSig = kernelAvailable ? `r:besra-kernel@${probe!.kernelVersion ?? '0.2.0'}` : `w:wasm@${WASM_KERNEL_VERSION}`;

  const prevSync = lastSyncByDb.get(store.dbPath);
  const indexedCount = store.getFileCount();

  // Only debounce large repos (> 500 files) so small/medium repos reflect immediate uncommitted edits.
  if (
    !opts?.force &&
    prevSync &&
    prevSync.fileCount > 500 &&
    indexedCount > 0 &&
    Date.now() - prevSync.atMs < 1500
  ) {
    return {
      repoRoot,
      indexed: indexedCount,
      reparsed: 0,
      deleted: 0,
      skipped: true,
      strategy: 'debounced',
      engine: engineLabel,
      durationMs: Math.round((performance.now() - t0) * 10) / 10,
    };
  }

  const storedStats = store.getAllFileStats();
  const toReparse: string[] = [];
  const toDelete: string[] = [];
  let strategy: SyncResult['strategy'] = 'mtime';
  let gitHeadToSave: string | null = null;
  let allWalkedFiles: string[] | null = null;

  const curKernelNorm = normalizeKernelSig(curKernelSig);
  // Recommend (do not silently auto-rebuild) whenever the kernel differs from the one that
  // built the index — a wasm↔rust class flip OR a new version of the same kernel.
  const kernelChanged =
    Boolean(prevKernelSig) &&
    (prevKernelNorm.cls !== curKernelNorm.cls || prevKernelNorm.ver !== curKernelNorm.ver);
  if (kernelChanged) {
    process.stderr.write(
      `  (besra: kernel changed ${prevKernelSig} → ${curKernelSig} — this index was parsed by a different kernel; run \`besra init --force\` to rebuild)\n`,
    );
  }
  const schemaVerMismatch = store.getMeta('index_schema_version') !== INDEX_SCHEMA_VERSION;
  const forceFullRebuild = Boolean(opts?.force || schemaVerMismatch);
  if (forceFullRebuild) {
    // An interrupted/killed run can strand a large WAL and leave the DB bloated or
    // fragmented, which makes this rebuild's upsert crawl (observed: 90MB DB with a
    // 25MB stranded WAL dropped the upsert to ~120KB/s). Detect via WAL size, then
    // checkpoint (truncate the WAL) and VACUUM (rebuild the file, clearing bloat) so
    // the rebuild starts from a clean DB. Best-effort throughout.
    let strandedWal = 0;
    try { strandedWal = fs.statSync(`${store.dbPath}-wal`).size; } catch { /* no WAL */ }
    store.checkpoint();
    if (strandedWal > 2 * 1024 * 1024) {
      process.stderr.write(`  (besra: stranded ${(strandedWal / 1048576).toFixed(0)}MB WAL from an interrupted run — vacuuming DB before rebuild)\n`);
      store.vacuum();
    }
  }

  if (storedStats.size === 0 || forceFullRebuild) {
    strategy = 'cold';
    const coldGit = getGitDirtyPaths(repoRoot, Boolean(opts?.force));
    if (coldGit) gitHeadToSave = coldGit.head;
    const prevKeys = [...storedStats.keys()];
    if (forceFullRebuild) {
      storedStats.clear();
      store.setMeta('active_providers_json', '');
    }
    opts?.onProgress?.({ phase: 'scan', label: 'Scanning files...' });
    allWalkedFiles = walkRepoSourceFiles(repoRoot, cfg.ignore);
    const diskSet = new Set(allWalkedFiles);
    toReparse.push(...allWalkedFiles);
    for (const existingRel of prevKeys) {
      if (
        existingRel.startsWith('pb_data/') ||
        existingRel.startsWith('vendor/pb_data/') ||
        existingRel === 'pb_schema.json' ||
        existingRel === 'vendor/pb_schema.json' ||
        existingRel.startsWith('pb_migrations/') ||
        existingRel.startsWith('vendor/pb_migrations/') ||
        existingRel.startsWith('pb_hooks/') ||
        existingRel.startsWith('vendor/pb_hooks/')
      ) {
        continue;
      }
      if (!diskSet.has(existingRel)) {
        toDelete.push(existingRel);
      }
    }
    opts?.onProgress?.({ phase: 'scan', current: allWalkedFiles.length, total: allWalkedFiles.length });
  } else {
    const gitState = getGitDirtyPaths(repoRoot, Boolean(opts?.force));
    const savedHead = store.getMeta('git_head');
    const diffSinceSaved =
      gitState && savedHead && savedHead !== gitState.head
        ? getGitChangedSinceCommit(repoRoot, savedHead, gitState.head)
        : null;
    if (gitState && (savedHead === gitState.head || diffSinceSaved !== null)) {
      strategy = 'git';
      gitHeadToSave = gitState.head;
      const candidates = diffSinceSaved !== null ? [...diffSinceSaved, ...gitState.dirtyPaths] : gitState.dirtyPaths;
      const seen = new Set<string>();
      for (const rel of candidates) {
        if (seen.has(rel) || isIgnoredRelPath(rel, cfg.ignore)) continue;
        if (!detectFileLang(rel)) continue;
        seen.add(rel);
        const abs = path.join(repoRoot, rel);
        if (!fs.existsSync(abs)) {
          if (storedStats.has(rel)) toDelete.push(rel);
          continue;
        }
        const st = fs.statSync(abs);
        const prev = storedStats.get(rel);
        if (!prev || Math.trunc(st.mtimeMs) !== prev.mtimeMs || st.size !== prev.byteSize) {
          toReparse.push(rel);
        }
      }
    } else {
      strategy = 'mtime';
      if (gitState) gitHeadToSave = gitState.head;
      const diskFiles = walkRepoSourceFiles(repoRoot, cfg.ignore);
      allWalkedFiles = diskFiles;
      const diskSet = new Set(diskFiles);
      for (const rel of diskFiles) {
        const abs = path.join(repoRoot, rel);
        let st: fs.Stats;
        try {
          st = fs.statSync(abs);
        } catch {
          continue;
        }
        const prev = storedStats.get(rel);
        if (!prev || Math.trunc(st.mtimeMs) !== prev.mtimeMs || st.size !== prev.byteSize) {
          toReparse.push(rel);
        }
      }
      for (const existingRel of storedStats.keys()) {
        // Keep provider-synthesized records (e.g., pb_data/data.db, vendor/pb_data/data.db, pb_schema.json, pb_migrations/, pb_hooks/) managed by provider.extractRepo.
        if (
          existingRel.startsWith('pb_data/') ||
          existingRel.startsWith('vendor/pb_data/') ||
          existingRel === 'pb_schema.json' ||
          existingRel === 'vendor/pb_schema.json' ||
          existingRel.startsWith('pb_migrations/') ||
          existingRel.startsWith('vendor/pb_migrations/') ||
          existingRel.startsWith('pb_hooks/') ||
          existingRel.startsWith('vendor/pb_hooks/')
        ) {
          continue;
        }
        if (!diskSet.has(existingRel)) {
          toDelete.push(existingRel);
        }
      }
    }
  }

  const records: ExtractedFileRecord[] = [];
  const parseTotal = toReparse.length;
  let parseDone = 0;
  let lastProgressAt = 0;
  const emitParseProgress = (rel: string): void => {
    parseDone++;
    if (opts?.onProgress && parseTotal > 0) {
      const now = performance.now();
      if (parseDone === parseTotal || now - lastProgressAt >= 45) {
        lastProgressAt = now;
        opts.onProgress({ phase: 'parse', current: parseDone, total: parseTotal, label: rel });
      }
    }
  };
  const pushIfChanged = (rel: string, rec: ExtractedFileRecord | null): void => {
    if (!rec) return;
    if (!forceFullRebuild) {
      const prev = storedStats.get(rel);
      if (prev && prev.contentHash === rec.contentHash && prev.mtimeMs === rec.mtimeMs && prev.byteSize === rec.byteSize) {
        return;
      }
    }
    records.push(rec);
  };

  const profileEnabled = (opts?.env?.BESRA_PROFILE ?? process.env.BESRA_PROFILE) === '1';
  if (profileEnabled) resetRustKernelProfile();
  const prof = { readHashMs: 0, rustCallMs: 0, postPassMs: 0, tsBatchMs: 0, fallbackMs: 0, storeMs: 0, linkMs: 0, communitiesMs: 0 };

  beginSyncProbeCache(repoRoot, allWalkedFiles);
  try {
    if (useFastKernel && !opts?.forceWasm && toReparse.length >= 8) {
      const CHUNK_SIZE = 512;
      for (let i = 0; i < toReparse.length; i += CHUNK_SIZE) {
        const tChunkReadStart = profileEnabled ? performance.now() : 0;
        const slice = toReparse.slice(i, i + CHUNK_SIZE);
        const diskBatchInput: Array<{
          relPath: string;
          absPath: string;
          stat: { mtimeMs: number; byteSize: number };
          lang: SupportedLang;
        }> = [];
        const batchInput: Array<{
          relPath: string;
          source: string;
          stat: { mtimeMs: number; byteSize: number };
          lang: SupportedLang;
        }> = [];
        const tsBatchItems: Array<{ relPath: string; source: string; meta: { mtimeMs: number; byteSize: number }; lang: 'ts' }> = [];
        const fallbackItems: Array<{ rel: string; source: string; meta: { mtimeMs: number; byteSize: number }; lang: SupportedLang }> = [];
        for (const rel of slice) {
          const lang = detectFileLang(rel);
          if (!lang) {
            emitParseProgress(rel);
            continue;
          }
          const abs = path.join(repoRoot, rel);
          let st: fs.Stats;
          try {
            st = fs.statSync(abs);
            if (!st.isFile()) {
              emitParseProgress(rel);
              continue;
            }
          } catch {
            emitParseProgress(rel);
            continue;
          }
          const meta = { mtimeMs: Math.trunc(st.mtimeMs), byteSize: st.size };
          if (
            lang === 'c' ||
            lang === 'cpp' ||
            lang === 'go' ||
            lang === 'rust' ||
            lang === 'csharp' ||
            lang === 'python' ||
            lang === 'java' ||
            lang === 'kotlin' ||
            lang === 'php' ||
            lang === 'js' ||
            lang === 'ts'
          ) {
            diskBatchInput.push({ relPath: rel, absPath: abs, stat: meta, lang });
            continue;
          }
          const source = fs.readFileSync(abs, 'utf8');
          if (BATCH_SKIP_LANGS.has(lang)) {
            fallbackItems.push({ rel, source, meta, lang });
          } else {
            batchInput.push({ relPath: rel, source, stat: meta, lang });
          }
        }

        if (profileEnabled) prof.readHashMs += performance.now() - tChunkReadStart;
        const tRustDiskStart = profileEnabled ? performance.now() : 0;
        if (diskBatchInput.length > 0) {
          const diskRecords = tryExtractDiskBatchWithRustKernel(repoRoot, diskBatchInput, {
            fastKernel: useFastKernel,
            forceWasm: opts?.forceWasm,
            env: opts?.env,
          });
          for (const item of diskBatchInput) {
            const hit = diskRecords.get(item.relPath);
            if (hit) {
              // Compat: older prebuilt .node binaries without postPassApplied fall back to JS post-pass.
              if (!hasRustPostPass(hit)) {
                try {
                  const source = fs.readFileSync(item.absPath, 'utf8');
                  applyCommonFilePostPass(hit, item.lang, source);
                } catch {
                  // keep record without JS post-pass if unreadable
                }
              }
              pushIfChanged(item.relPath, hit);
              emitParseProgress(item.relPath);
            } else {
              try {
                const source = fs.readFileSync(item.absPath, 'utf8');
                if (item.lang === 'ts') {
                  tsBatchItems.push({ relPath: item.relPath, source, meta: item.stat, lang: 'ts' });
                } else {
                  fallbackItems.push({ rel: item.relPath, source, meta: item.stat, lang: item.lang });
                }
              } catch {
                emitParseProgress(item.relPath);
              }
            }
          }
        }

        const tRustBatchStart = profileEnabled ? performance.now() : 0;
        if (profileEnabled) prof.rustCallMs += tRustBatchStart - tRustDiskStart;
        const batchRecords = tryExtractBatchWithRustKernel(repoRoot, batchInput, {
          fastKernel: useFastKernel,
          forceWasm: opts?.forceWasm,
          env: opts?.env,
        });
        const tPostStart = profileEnabled ? performance.now() : 0;
        if (profileEnabled) prof.rustCallMs += tPostStart - tRustBatchStart;

        for (const item of batchInput) {
          const hit = batchRecords.get(item.relPath);
          if (hit) {
            if (!hasRustPostPass(hit)) {
              applyCommonFilePostPass(hit, item.lang, item.source);
            }
            pushIfChanged(item.relPath, hit);
            emitParseProgress(item.relPath);
          } else {
            fallbackItems.push({ rel: item.relPath, source: item.source, meta: item.stat, lang: item.lang });
          }
        }
        if (profileEnabled) prof.postPassMs += performance.now() - tPostStart;

        if (tsBatchItems.length > 0) {
          const tTsBatchStart = profileEnabled ? performance.now() : 0;
          const tsPrePasses = runTsJsBatchPrePassWithRustKernel(tsBatchItems, {
            fastKernel: useFastKernel,
            forceWasm: opts?.forceWasm,
            env: opts?.env,
          });
          for (const item of tsBatchItems) {
            const rec = extractTsFile(repoRoot, item.relPath, item.source, item.meta, 'ts', tsPrePasses.get(item.relPath));
            applyCommonFilePostPass(rec, 'ts', item.source);
            pushIfChanged(item.relPath, rec);
            emitParseProgress(item.relPath);
          }
          if (profileEnabled) prof.tsBatchMs += performance.now() - tTsBatchStart;
        }

        const tFbStart = profileEnabled ? performance.now() : 0;
        for (const fb of fallbackItems) {
          const rec = await extractOneFileFromSource(repoRoot, fb.rel, fb.source, fb.meta, {
            fastKernel: useFastKernel,
            forceWasm: opts?.forceWasm,
            env: opts?.env,
          });
          pushIfChanged(fb.rel, rec);
          emitParseProgress(fb.rel);
        }
        if (profileEnabled) prof.fallbackMs += performance.now() - tFbStart;
      }
    } else {
      for (const rel of toReparse) {
        const rec = await extractOneFile(repoRoot, rel, {
          fastKernel: useFastKernel,
          forceWasm: opts?.forceWasm,
          env: opts?.env,
        });
        pushIfChanged(rel, rec);
        emitParseProgress(rel);
      }
    }
  } finally {
    endSyncProbeCache();
  }

  // Run repo-level EntityProviders (e.g., PocketBase 3-tier schema + hooks) ONLY when detected (cached in SQLite meta).
  const knownFiles = allWalkedFiles ?? [...storedStats.keys()];
  if (strategy === 'cold' || records.length > 0 || toDelete.length > 0) {
    store.setMeta('active_providers_json', '');
  }
  const recordIndexByPath = new Map<string, number>();
  for (let i = 0; i < records.length; i++) {
    recordIndexByPath.set(records[i]!.relPath, i);
  }
  const activeProviders = getCachedActiveProviders(store, repoRoot, knownFiles);
  for (const provider of activeProviders) {
    if (!provider.extractRepo) continue;
    const providerRecords = await provider.extractRepo(repoRoot, storedStats);
    for (const rec of providerRecords) {
      const existingIdx = recordIndexByPath.get(rec.relPath);
      if (existingIdx !== undefined) {
        const base = records[existingIdx]!;
        const seenSyms = new Set(base.symbols.map((s) => `${s.fqn}|${s.kind}`));
        for (const s of rec.symbols) {
          if (!seenSyms.has(`${s.fqn}|${s.kind}`)) base.symbols.push(s);
        }
        base.edges.push(...rec.edges);
        const seenEnts = new Set(base.entities.map((e) => `${e.normName}|${e.sourceKind}`));
        for (const e of rec.entities) {
          if (!seenEnts.has(`${e.normName}|${e.sourceKind}`)) base.entities.push(e);
        }
        base.entityRelations.push(...rec.entityRelations);
        base.loopIoSites.push(...rec.loopIoSites);
      } else {
        recordIndexByPath.set(rec.relPath, records.length);
        records.push(rec);
      }
    }
  }

  if (forceFullRebuild) {
    store.clearForFullRebuild();
  } else if (toDelete.length > 0) {
    store.deleteFiles(toDelete);
  }
  let upsertedIds: number[] = [];
  if (records.length > 0) {
    opts?.onProgress?.({ phase: 'store', label: 'Writing index...' });
    let lastStoreAt = 0;
    const tStoreStart = profileEnabled ? performance.now() : 0;
    upsertedIds = store.upsertFiles(records, (done, total) => {
      const now = performance.now();
      if (now - lastStoreAt >= 45 || done === total) {
        lastStoreAt = now;
        opts?.onProgress?.({ phase: 'store', current: done, total, label: 'index' });
      }
    });
    if (profileEnabled) prof.storeMs = performance.now() - tStoreStart;
  }
  if (records.length > 0 || toDelete.length > 0) {
    opts?.onProgress?.({ phase: 'link', label: 'Connecting references...' });
    let lastLinkAt = 0;
    const tLinkStart = profileEnabled ? performance.now() : 0;
    store.resolveCrossFileLinks(strategy === 'cold' ? undefined : upsertedIds, (done, total) => {
      const now = performance.now();
      if (now - lastLinkAt >= 45 || done === total) {
        lastLinkAt = now;
        opts?.onProgress?.({ phase: 'link', current: done, total, label: 'references' });
      }
    });
    if (profileEnabled) prof.linkMs = performance.now() - tLinkStart;
    if (!(strategy !== 'cold' && records.length + toDelete.length <= 5 && indexedCount > 2500)) {
      opts?.onProgress?.({ phase: 'communities', label: 'Clustering subsystems...' });
      let lastComAt = 0;
      let comTotal = 0;
      const tComStart = profileEnabled ? performance.now() : 0;
      recomputeCommunities(store, (done, total) => {
        comTotal = total;
        const now = performance.now();
        if (now - lastComAt >= 45 || done === total) {
          lastComAt = now;
          opts?.onProgress?.({ phase: 'communities', current: done, total, label: 'subsystems' });
        }
      });
      if (comTotal > 0) {
        opts?.onProgress?.({ phase: 'communities', current: comTotal, total: comTotal, label: 'subsystems' });
      }
      if (profileEnabled) prof.communitiesMs = performance.now() - tComStart;
    }
    gitStatusCache.delete(repoRoot);
  }
  if (gitHeadToSave) {
    store.setMeta('git_head', gitHeadToSave);
  }
  store.setMeta('index_schema_version', INDEX_SCHEMA_VERSION);
  store.setMeta('kernel_signature', curKernelSig);
  if (strategy === 'cold' || !store.getMeta('subprojects_json')) {
    try {
      store.setMeta('subprojects_json', JSON.stringify(detectSubprojects(repoRoot)));
    } catch {
      // ignore subproject scan errors
    }
  }
  if (forceFullRebuild) {
    // Flush + truncate the WAL after the big rebuild write so a completed rebuild
    // never strands a large WAL for the next run to choke on.
    store.checkpoint();
  }

  const finalCount = store.getFileCount();
  lastSyncByDb.set(store.dbPath, { atMs: Date.now(), fileCount: finalCount });
  opts?.onProgress?.({ phase: 'done', current: finalCount, total: finalCount });

  const totalMs = Math.round((performance.now() - t0) * 10) / 10;
  if (profileEnabled) {
    const f = (n: number) => `${Math.round(n * 10) / 10}ms`;
    process.stderr.write(
      `[besra:profile] strategy=${strategy} engine="${engineLabel}" total=${totalMs}ms read_hash=${f(prof.readHashMs)} rust_call=${f(prof.rustCallMs)} (${formatRustKernelProfile()}) post_pass=${f(prof.postPassMs)} ts_batch=${f(prof.tsBatchMs)} fallback=${f(prof.fallbackMs)} store=${f(prof.storeMs)} link=${f(prof.linkMs)} communities=${f(prof.communitiesMs)}\n`,
    );
  }
  return {
    repoRoot,
    indexed: finalCount,
    reparsed: records.length,
    deleted: toDelete.length,
    skipped: false,
    strategy,
    engine: engineLabel,
    durationMs: totalMs,
    kernelChanged: kernelChanged ? { from: prevKernelSig as string, to: curKernelSig } : undefined,
  };
}

export async function syncTouchedFiles(
  rawRepoRoot: string,
  relPaths: readonly string[],
  opts?: { store?: BesraStore; env?: NodeJS.ProcessEnv; forceWasm?: boolean },
): Promise<SyncResult> {
  const t0 = performance.now();
  const repoRoot = normalizeRepoRoot(rawRepoRoot);
  const cfg = loadBesraConfig(repoRoot);
  const store = opts?.store ?? openRepoStore(repoRoot, { env: opts?.env });

  const unique = [...new Set(relPaths.map((p) => p.replaceAll('\\', '/')))].filter(
    (rel) => !isIgnoredRelPath(rel, cfg.ignore) && detectFileLang(rel) !== null,
  );
  const toDelete: string[] = [];
  const records: ExtractedFileRecord[] = [];

  const useFastKernel = opts?.forceWasm ? false : resolveEffectiveFastKernel(undefined, repoRoot, opts?.env);
  const kernelAvailable = useFastKernel && probeRustKernel(opts?.env).available;
  const BATCH_SKIP_LANGS = new Set<string>(['sql', 'markdown', 'yaml', 'dockerfile', 'gradle', 'xml', 'powershell']);
  if (kernelAvailable && unique.length >= 3) {
    const batchInput: Array<{ relPath: string; source: string; stat: { mtimeMs: number; byteSize: number }; lang: SupportedLang }> = [];
    const tsBatchItems: Array<{ relPath: string; source: string; meta: { mtimeMs: number; byteSize: number }; lang: 'ts' }> = [];
    const fallbackRels: string[] = [];

    for (const rel of unique) {
      const abs = path.join(repoRoot, rel);
      if (!fs.existsSync(abs)) {
        toDelete.push(rel);
        continue;
      }
      const lang = detectFileLang(rel);
      if (!lang) continue;
      try {
        const stat = fs.statSync(abs);
        const meta = { mtimeMs: Math.trunc(stat.mtimeMs), byteSize: stat.size };
        const source = fs.readFileSync(abs, 'utf8');
        if (lang === 'ts') {
          tsBatchItems.push({ relPath: rel, source, meta, lang: 'ts' });
        } else if (BATCH_SKIP_LANGS.has(lang)) {
          fallbackRels.push(rel);
        } else {
          batchInput.push({ relPath: rel, source, stat: meta, lang });
        }
      } catch {
        fallbackRels.push(rel);
      }
    }

    if (batchInput.length > 0) {
      const batchRecords = tryExtractBatchWithRustKernel(repoRoot, batchInput, {
        fastKernel: useFastKernel,
        forceWasm: opts?.forceWasm,
        env: opts?.env,
      });
      for (const item of batchInput) {
        const hit = batchRecords.get(item.relPath);
        if (hit) {
          if (!hasRustPostPass(hit)) {
            applyCommonFilePostPass(hit, item.lang, item.source);
          }
          records.push(hit);
        } else {
          fallbackRels.push(item.relPath);
        }
      }
    }

    if (tsBatchItems.length > 0) {
      const tsPrePasses = runTsJsBatchPrePassWithRustKernel(tsBatchItems, {
        fastKernel: useFastKernel,
        forceWasm: opts?.forceWasm,
        env: opts?.env,
      });
      for (const item of tsBatchItems) {
        const rec = extractTsFile(repoRoot, item.relPath, item.source, item.meta, 'ts', tsPrePasses.get(item.relPath));
        applyCommonFilePostPass(rec, 'ts', item.source);
        records.push(rec);
      }
    }

    for (const rel of fallbackRels) {
      const rec = await extractOneFile(repoRoot, rel, {
        fastKernel: useFastKernel,
        forceWasm: opts?.forceWasm,
        env: opts?.env,
      });
      if (rec) records.push(rec);
    }
  } else {
    for (const rel of unique) {
      const abs = path.join(repoRoot, rel);
      if (!fs.existsSync(abs)) {
        toDelete.push(rel);
        continue;
      }
      const rec = await extractOneFile(repoRoot, rel, {
        fastKernel: useFastKernel,
        forceWasm: opts?.forceWasm,
        env: opts?.env,
      });
      if (rec) records.push(rec);
    }
  }

  if (toDelete.length > 0) store.deleteFiles(toDelete);
  const upsertedIds = records.length > 0 ? store.upsertFiles(records) : [];
  if (records.length > 0 || toDelete.length > 0) {
    store.resolveCrossFileLinks(upsertedIds.length > 0 ? upsertedIds : undefined);
    store.setMeta('active_providers_json', '');
    if (store.getFileCount() <= 2500) {
      recomputeCommunities(store);
    }
  }

  const finalCount = store.getFileCount();
  gitStatusCache.delete(repoRoot);
  lastSyncByDb.set(store.dbPath, { atMs: Date.now(), fileCount: finalCount });

  return {
    repoRoot,
    indexed: finalCount,
    reparsed: records.length,
    deleted: toDelete.length,
    skipped: false,
    strategy: 'touched',
    engine: useFastKernel && probeRustKernel(opts?.env).available ? 'Rust kernel' : 'pure WASM',
    durationMs: Math.round((performance.now() - t0) * 10) / 10,
  };
}

export function invalidateSyncCache(dbPath?: string): void {
  if (dbPath) lastSyncByDb.delete(dbPath);
  else lastSyncByDb.clear();
}
