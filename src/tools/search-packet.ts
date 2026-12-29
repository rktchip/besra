import * as fs from 'node:fs';
import * as path from 'node:path';
import { runBatchSearch, type SearchQuery } from '../adapters/agy-fast.js';
import { openRepoStore, type BesraStore } from '../adapters/sqlite-store.js';
import { enforceByteBudget } from '../core/budget.js';
import { isGeneratedOrMinifiedFile, isSecretEnvFile } from '../core/paths.js';
import { findTsCompilerReferences } from '../core/semantic-escalator.js';
import { ensureRepoSynced } from '../core/sync.js';
import { queryLinkedTests, queryDirectCallers } from '../store/queries.js';
import { isDocPath, queryTokens, allocateDocsBucket, scoreDocPath, scanDocFileMatches } from './rank-budget.js';

export type PacketQueryType =
  | 'packet'
  | 'definition_of'
  | 'callers_of'
  | 'callees_of'
  | 'writers_of'
  | 'readers_of'
  | 'fills_of'
  | 'intent'
  | 'refactor_plan'
  | 'refs';

export const PACKET_QUERY_TYPES = new Set<string>([
  'packet',
  'definition_of',
  'callers_of',
  'callees_of',
  'writers_of',
  'readers_of',
  'fills_of',
  'intent',
  'refactor_plan',
  'refs',
]);

export interface PacketHelperDeps {
  DEFAULT_RG_EXCLUDE_GLOB: string;
  BINARY_MEDIA_RE: RegExp;
  classifyPathRank: (relPath: string) => number;
  extractLinePath: (line: string, cwd: string) => string | null;
}

interface SymbolRow {
  id: number;
  file_id: number;
  rel_path: string;
  fqn: string;
  name: string;
  kind: string;
  signature: string;
  start_line: number;
  end_line: number;
  layer: string;
  parse_error: string | null;
}

const INTENT_STOPWORDS = new Set([
  'the', 'is', 'are', 'was', 'were', 'where', 'what', 'when', 'which', 'how', 'why', 'does', 'do', 'did',
  'for', 'of', 'in', 'to', 'on', 'at', 'by', 'from', 'with', 'and', 'or', 'handle', 'handled', 'handling',
  'file', 'files', 'code', 'find', 'show', 'much', 'work',
]);

const INTENT_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  quant: ['quantize', 'quantization', 'quantized', 'fp4', 'nvfp4', 'mxfp4', 'int4', 'int8', 'gguf'],
  quantization: ['quant', 'quantize', 'quantized', 'fp4', 'nvfp4', 'mxfp4', 'int4', 'int8'],
  quantize: ['quant', 'quantization', 'fp4', 'nvfp4', 'mxfp4'],
  auth: ['login', 'session', 'token', 'jwt', 'oauth', 'rbac', 'permission'],
  cfg: ['config', 'configuration', 'settings', 'env', 'options'],
  config: ['cfg', 'settings', 'env', 'options'],
  fmt: ['format', 'layout', 'dtype', 'type', 'encoding', 'schema'],
  format: ['fmt', 'layout', 'dtype', 'type', 'encoding', 'schema'],
  perf: ['bench', 'benchmark', 'latency', 'cache', 'throughput', 'speed'],
  db: ['sql', 'sqlite', 'postgres', 'pocketbase', 'migration', 'schema'],
  route: ['routes', 'controller', 'handler', 'api', 'endpoint'],
  weight: ['weights', 'tensor', 'blob', 'loader', 'pack'],
  weights: ['weight', 'tensor', 'blob', 'loader', 'pack'],
  kv: ['cache', 'paged', 'pooled', 'evict', 'eviction', 'slot', 'sequence'],
  cache: ['kv', 'evict', 'eviction', 'lru', 'pool', 'pooled', 'ttl'],
  evict: ['eviction', 'lru', 'cache', 'kv', 'pool', 'reclaim', 'free'],
  eviction: ['evict', 'lru', 'cache', 'kv', 'pool', 'reclaim'],
  deploy: ['docker', 'dockerfile', 'compose', 'coolify', 'vercel', 'nixpacks', 'ci'],
  memory: ['alloc', 'allocator', 'arena', 'pool', 'buffer', 'vram', 'kv'],
  scheduler: ['schedule', 'batch', 'queue', 'dispatch', 'slot', 'prefill', 'decode'],
};

function buildIntentGroups(raw: string): string[][] {
  const tokens = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length >= 2 && !INTENT_STOPWORDS.has(t));
  const groups: string[][] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    const syns = INTENT_SYNONYMS[tok] ?? [];
    groups.push([tok, ...syns]);
    if (groups.length >= 6) break;
  }
  return groups;
}

const SKIP_IDENT_RE =
  /^(?:if|for|while|switch|return|const|auto|void|int|float|double|bool|char|size_t|uint\w*|int\w*|true|false|nullptr|NULL|this|self|std|sizeof|static_cast|reinterpret_cast|const_cast|move|forward)$/i;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveSymbolIdent(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\\([().[\]{}+*?^$|])/g, '$1')
    .replace(/\([^)]*$/, '')
    .replace(/\\b/g, '')
    .trim();
  const m = /[A-Za-z_][A-Za-z0-9_:]*$/.exec(cleaned);
  return m?.[0] ?? cleaned;
}

function extractLeadingComment(lines: readonly string[], anchorLine1: number, maxLines = 2): string[] {
  const out: string[] = [];
  let i = anchorLine1 - 2;
  let blankSeen = false;
  while (i >= 0 && anchorLine1 - 1 - i <= 6 && out.length < maxLines) {
    const t = lines[i]!.trim();
    if (!t) {
      if (out.length > 0 || blankSeen) break;
      blankSeen = true;
      i--;
      continue;
    }
    if (
      t.startsWith('//') ||
      t.startsWith('#') ||
      t.startsWith('/*') ||
      t.startsWith('*') ||
      t.endsWith('*/') ||
      t.startsWith('"""') ||
      t.startsWith("'''")
    ) {
      const clean = t
        .replace(/^\/\/\/?\s?|^\/\*\*?\s?|\s?\*\/$|^\*\s?|^#\s?|^"""|"""$/g, '')
        .trim();
      if (clean && !clean.startsWith('---')) out.unshift(clean.slice(0, 120));
      i--;
      continue;
    }
    break;
  }
  return out;
}

function findEnclosingSymbol(
  store: BesraStore,
  relPath: string,
  lineNum: number,
  fileSymCache: Map<string, { fileId: number; parseError: string | null; syms: SymbolRow[] }>,
): { sym: SymbolRow | null; parseError: string | null; fileId: number | null } {
  let entry = fileSymCache.get(relPath);
  if (!entry) {
    const fRow = store.db
      .prepare('SELECT id, parse_error FROM files WHERE rel_path = ? LIMIT 1')
      .get(relPath) as { id: number; parse_error: string | null } | undefined;
    if (!fRow) {
      entry = { fileId: -1, parseError: null, syms: [] };
    } else {
      const syms = store.db
        .prepare(
          `SELECT s.id, s.file_id, ? AS rel_path, s.fqn, s.name, s.kind, s.signature, s.start_line, s.end_line, 'core' AS layer, ? AS parse_error
           FROM symbols s WHERE s.file_id = ? ORDER BY s.start_line ASC`,
        )
        .all(relPath, fRow.parse_error, Number(fRow.id)) as unknown as SymbolRow[];
      entry = { fileId: Number(fRow.id), parseError: fRow.parse_error, syms };
    }
    fileSymCache.set(relPath, entry);
  }
  if (entry.fileId < 0) return { sym: null, parseError: null, fileId: null };
  let best: SymbolRow | null = null;
  let bestSpan = Number.MAX_SAFE_INTEGER;
  for (const s of entry.syms) {
    if (lineNum >= s.start_line && lineNum <= s.end_line) {
      const span = s.end_line - s.start_line;
      if (span <= bestSpan) {
        best = s;
        bestSpan = span;
      }
    }
  }
  return { sym: best, parseError: entry.parseError, fileId: entry.fileId };
}

function resolveMatchingSymbols(store: BesraStore, symQuery: string, rawCwd: string, repoRoot: string): SymbolRow[] {
  const sym = symQuery.trim();
  if (!sym) return [];
  const isQual = sym.includes('::');
  const bare = isQual ? (sym.split('::').pop() ?? sym) : sym;
  const rows = store.db
    .prepare(
      `SELECT s.id, s.file_id, f.rel_path, s.fqn, s.name, s.kind, s.signature, s.start_line, s.end_line, f.layer, f.parse_error
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE lower(s.fqn) = lower(?) OR lower(s.fqn) LIKE lower(?) OR lower(s.name) = lower(?)
       LIMIT 32`,
    )
    .all(sym, `%::${sym}`, bare) as unknown as SymbolRow[];

  const filtered = isQual
    ? rows.filter((r) => r.fqn.toLowerCase() === sym.toLowerCase() || r.fqn.toLowerCase().endsWith(`::${sym.toLowerCase()}`))
    : rows;

  const absRaw = path.resolve(rawCwd);
  const sub = absRaw.toLowerCase().startsWith(repoRoot.toLowerCase())
    ? path.relative(repoRoot, absRaw).replaceAll('\\', '/').replace(/^\.\/?$/, '')
    : '';

  return filtered.sort((a, b) => {
    const score = (r: SymbolRow): number => {
      let s = 0;
      if (r.fqn === sym) s += 1000;
      else if (r.fqn.toLowerCase() === sym.toLowerCase()) s += 900;
      else if (r.fqn.toLowerCase().endsWith(`::${sym.toLowerCase()}`)) s += 750;
      else if (r.name === sym) s += 600;
      else s += 450;
      if (sub && r.rel_path.toLowerCase().startsWith(`${sub.toLowerCase()}/`)) s += 250;
      if (r.layer !== 'test') s += 80;
      if (!/bench/i.test(r.rel_path)) s += 40;
      if (r.kind === 'class' || r.kind === 'struct' || r.kind === 'interface' || r.kind === 'function') s += 30;
      return s;
    };
    return score(b) - score(a) || a.rel_path.localeCompare(b.rel_path) || a.start_line - b.start_line;
  });
}

function extractCallArguments(lineText: string): Array<{ full: string; field: string }> {
  const openIdx = lineText.indexOf('(');
  if (openIdx < 0) return [];
  const after = lineText.slice(openIdx + 1);
  const closeIdx = after.lastIndexOf(')');
  const argStr = closeIdx >= 0 ? after.slice(0, closeIdx) : after;
  const parts = argStr.split(',').map((p) => p.trim()).filter(Boolean);
  const out: Array<{ full: string; field: string }> = [];
  const seen = new Set<string>();
  for (const part of parts) {
    // Extract identifier or member expression like `w.ex_ptr` or `dm->ptr`
    const m = /([A-Za-z_][A-Za-z0-9_]*(?:(?:\.|->)[A-Za-z_][A-Za-z0-9_]*)?)\s*$/.exec(part.replace(/\[[^\]]*\]/g, ''));
    const token = m?.[1];
    if (!token) continue;
    const field = token.split(/\.|->/).pop() ?? token;
    if (field.length < 2 || SKIP_IDENT_RE.test(field) || seen.has(token)) continue;
    seen.add(token);
    out.push({ full: token, field });
    if (out.length >= 4) break;
  }
  return out;
}

// A wiring constant is declared at file/namespace scope: constexpr/#define, or an
// unindented file-scope const — and the declaration line must mention the arg.
// Function-local `const auto dot = ...` / `const int cores = ...` must NOT pass,
// or the bundle lists unrelated locals as "validation/wiring readers".
function isNamedConstantDecl(text: string, field: string): boolean {
  const fieldRe = new RegExp(`\\b${escapeRegex(field)}\\b`);
  const t = text.trimStart();
  if (/^(?:constexpr|static\s+constexpr)\b/.test(t)) return fieldRe.test(text);
  if (/^#\s*define\b/.test(t)) return fieldRe.test(text);
  if (!/^\s/.test(text) && /^(?:static\s+)?const\b/.test(t)) return fieldRe.test(text);
  return false;
}

// Call-arg provenance only makes sense in code files; cmake/toml/md hits would
// otherwise feed junk args (foreach(...) tokens, filename fragments) into the
// provenance + wiring-bundle sweeps.
const CODE_FILE_RE = /\.(?:c|cc|cpp|cxx|cu|cuh|h|hh|hpp|hxx|py|js|jsx|ts|tsx|mjs|cjs|php|go|rs|java|rb|cs|swift|kt|scala|m|mm)$/i;

function findLocalAssignment(
  lines: readonly string[],
  arg: { full: string; field: string },
  fromLine1: number,
  beforeLine1: number,
): { line: number; text: string } | null {
  const start = Math.max(0, fromLine1 - 1);
  const fullEsc = escapeRegex(arg.full);
  const fieldEsc = escapeRegex(arg.field);
  const assignRe = new RegExp(
    `(?:(?:->|\\.|\\b)${fieldEsc}|\\b${fullEsc})\\s*(?:\\[[^\\]]*\\]\\s*)?=(?!=)\\s*(.+)|\\b${fieldEsc}\\s*\\(([^)]+)\\)\\s*;?$`,
  );
  for (let idx = beforeLine1 - 2; idx >= start; idx--) {
    const raw = lines[idx]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#')) continue;
    if (assignRe.test(trimmed)) {
      return { line: idx + 1, text: trimmed.replace(/\s+/g, ' ').slice(0, 110) };
    }
  }
  return null;
}

function parseRgMatchLines(
  rawText: string,
  cwd: string,
  deps: PacketHelperDeps,
  includeGenerated: boolean,
  genSkipCache?: Map<string, boolean>,
): Array<{ relPath: string; line: number; text: string }> {
  const hits: Array<{ relPath: string; line: number; text: string }> = [];
  const skipCache = genSkipCache ?? new Map<string, boolean>();
  let curFile: string | null = null;
  for (const rawLine of rawText.split('\n')) {
    const t = rawLine.trim();
    if (!t || t.startsWith('##') || t.startsWith('(') || t.startsWith('...')) continue;
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
      const cand = deps.extractLinePath(t, cwd) ?? t.replace(/:\d+.*$/, '').replaceAll('\\', '/');
      if (!includeGenerated) {
        let skip = skipCache.get(cand);
        if (skip === undefined) {
          skip = isGeneratedOrMinifiedFile(path.join(cwd, cand), cand).skip || deps.BINARY_MEDIA_RE.test(cand);
          skipCache.set(cand, skip);
        }
        if (skip) {
          curFile = null;
          continue;
        }
      }
      curFile = cand;
      continue;
    }
    if (curFile) {
      const lm = /^\s*(\d+)[:-]\s?(.*)$/.exec(rawLine);
      if (lm?.[1]) {
        hits.push({ relPath: curFile, line: Number.parseInt(lm[1], 10), text: lm[2] ?? '' });
      }
    }
  }
  return hits;
}

async function runServeRankedSweep(
  cwd: string,
  rgQuery: Omit<SearchQuery, 'maxResults'>,
  deps: PacketHelperDeps,
  includeGenerated: boolean,
  capMatches: number,
  allowNativeBinary = true,
): Promise<{
  kept: Array<{ relPath: string; line: number; text: string }>;
  hiddenFooter: string;
  allMatchedFiles: string[];
}> {
  const res = await runBatchSearch(
    {
      cwd,
      queries: [{ ...rgQuery, maxResults: 90 }],
      maxChars: 24_000,
    },
    allowNativeBinary ? undefined : { forceNodeFallback: true },
  );
  const genSkipCache = new Map<string, boolean>();
  const parsed = parseRgMatchLines(res.text, cwd, deps, includeGenerated, genSkipCache);
  const byFile = new Map<string, Array<{ relPath: string; line: number; text: string }>>();
  for (const h of parsed) {
    const list = byFile.get(h.relPath) ?? [];
    list.push(h);
    byFile.set(h.relPath, list);
  }
  // Stratified budget (unified with the text pathway): primary files (code/bench/test) keep
  // the existing rank+cap ordering; docs get a reserved, non-starved bucket (top-N files x
  // maxLines) competing only against each other, so a decisive doc is not truncated behind
  // plentiful code hits.
  const allFiles = [...byFile.keys()];
  const qTokens = queryTokens(rgQuery.pattern ?? '');
  const countMap = new Map<string, number>();
  if (res.text.includes('... [truncated')) {
    try {
      const cntRes = await runBatchSearch(
        {
          cwd,
          queries: [{ ...rgQuery, outputMode: 'count', maxResults: 200 }],
          maxChars: 8192,
        },
        allowNativeBinary ? undefined : { forceNodeFallback: true },
      );
      const missedDocCandidates: Array<{ relPath: string; count: number }> = [];
      const missedCodeCandidates: Array<{ relPath: string; count: number }> = [];
      for (const cl of cntRes.text.split('\n')) {
        const trimmed = cl.trim();
        if (!trimmed || trimmed.startsWith('##') || trimmed.startsWith('...') || trimmed.startsWith('[')) continue;
        const cm = /^(.+?):\s*(\d+)(?:\s+matching\s+lines?)?$/i.exec(trimmed);
        if (!cm?.[1] || !cm[2]) continue;
        const rel = cm[1].replaceAll('\\', '/');
        if (isSecretEnvFile(rel)) continue;
        if (!includeGenerated) {
          let skip = genSkipCache.get(rel);
          if (skip === undefined) {
            skip = isGeneratedOrMinifiedFile(path.join(cwd, rel), rel).skip || deps.BINARY_MEDIA_RE.test(rel);
            genSkipCache.set(rel, skip);
          }
          if (skip) continue;
        }
        const total = Number.parseInt(cm[2], 10);
        countMap.set(rel, total);
        if (isDocPath(rel) && !byFile.has(rel)) {
          missedDocCandidates.push({ relPath: rel, count: total });
        } else if (deps.classifyPathRank(rel) === 0 && !byFile.has(rel)) {
          missedCodeCandidates.push({ relPath: rel, count: total });
        }
      }
      const isRegexQ = rgQuery.type !== 'text';
      const caseSensQ = Boolean(rgQuery.caseSensitive);
      if (missedCodeCandidates.length > 0) {
        missedCodeCandidates.sort((a, b) => b.count - a.count || a.relPath.localeCompare(b.relPath));
        for (const cand of missedCodeCandidates.slice(0, 10)) {
          const hits = scanDocFileMatches(path.join(cwd, cand.relPath), rgQuery.pattern ?? '', isRegexQ, caseSensQ, 12, false);
          if (hits.length > 0) {
            byFile.set(
              cand.relPath,
              hits.map((h) => ({ relPath: cand.relPath, line: h.line, text: h.text })),
            );
            allFiles.push(cand.relPath);
          }
        }
      }
      if (missedDocCandidates.length > 0) {
        missedDocCandidates.sort(
          (a, b) => scoreDocPath(b.relPath, b.count, qTokens) - scoreDocPath(a.relPath, a.count, qTokens) || a.relPath.localeCompare(b.relPath),
        );
        for (const cand of missedDocCandidates.slice(0, 6)) {
          const hits = scanDocFileMatches(path.join(cwd, cand.relPath), rgQuery.pattern ?? '', isRegexQ, caseSensQ, 10);
          if (hits.length > 0) {
            byFile.set(
              cand.relPath,
              hits.map((h) => ({ relPath: cand.relPath, line: h.line, text: h.text })),
            );
            allFiles.push(cand.relPath);
          }
        }
      }
    } catch {
      // ignore fallback count errors
    }
  }

  // Stratified budget (unified with the text pathway): primary files (code/bench/test) keep
  // the existing rank+cap ordering; docs get a reserved, non-starved bucket (top-N files x
  // maxLines) competing only against each other, so a decisive doc is not truncated behind
  // plentiful code hits.
  const docFiles = allFiles.filter((f) => isDocPath(f));
  const rankedFiles = allFiles
    .filter((f) => !isDocPath(f))
    .sort((a, b) => deps.classifyPathRank(a) - deps.classifyPathRank(b) || a.localeCompare(b));
  const maxPerFile = rankedFiles.length > 1 ? Math.max(3, Math.ceil(capMatches / Math.min(rankedFiles.length, 4))) : capMatches;
  const kept: Array<{ relPath: string; line: number; text: string }> = [];
  const hiddenByFile = new Map<string, number>();

  for (const f of rankedFiles) {
    const list = byFile.get(f)!;
    const avail = Math.max(0, capMatches - kept.length);
    const take = Math.min(list.length, avail, maxPerFile);
    kept.push(...list.slice(0, take));
    if (list.length > take) hiddenByFile.set(f, list.length - take);
  }

  if (docFiles.length > 0) {
    const docBlocks = docFiles.map((f) => {
      const list = byFile.get(f)!;
      return { relPath: f, matchLines: list.map((h) => `  ${h.line}: ${h.text}`), omittedInBlock: 0 };
    });
    const bucket = allocateDocsBucket(docBlocks, qTokens, 3, 2);
    const keptDocPaths = new Set<string>();
    for (const slot of bucket.slots) {
      keptDocPaths.add(slot.relPath);
      const list = byFile.get(slot.relPath)!;
      const picked = slot.selectedIndices
        .map((idx) => list[idx])
        .filter((h): h is { relPath: string; line: number; text: string } => Boolean(h));
      kept.push(...picked);
      if (list.length > picked.length) hiddenByFile.set(slot.relPath, list.length - picked.length);
    }
    for (const f of docFiles) {
      if (!keptDocPaths.has(f)) {
        hiddenByFile.set(f, byFile.get(f)!.length);
      }
    }
  }

  if (countMap.size > 0) {
    const shownPerFile = new Map<string, number>();
    for (const k of kept) shownPerFile.set(k.relPath, (shownPerFile.get(k.relPath) ?? 0) + 1);
    for (const [rel, total] of countMap.entries()) {
      const rem = total - (shownPerFile.get(rel) ?? 0);
      if (rem > 0) hiddenByFile.set(rel, rem);
      else hiddenByFile.delete(rel);
    }
  }

  const hiddenFooter = summarizeHiddenDistribution(kept.length, hiddenByFile, deps.classifyPathRank);
  const sortedAll = [...allFiles].sort((a, b) => deps.classifyPathRank(a) - deps.classifyPathRank(b) || a.localeCompare(b));
  return { kept, hiddenFooter, allMatchedFiles: sortedAll };
}

function isDeclOrPrototypeLine(
  trimmed: string,
  bare: string,
  lines?: readonly string[],
  lineNum?: number,
): boolean {
  const esc = escapeRegex(bare);
  const kwRetPrefix =
    `(?:template\\s*<[^>]*>\\s*|\\[\\[[^\\]]+\\]\\]\\s*|(?:inline|static|virtual|extern|constexpr|consteval|explicit|friend|__global__|__device__|__host__|__forceinline__|[A-Z][A-Z0-9_]*_API|[A-Z][A-Z0-9_]*_EXPORT)\\s+|(?:void|bool|int|long|short|unsigned|signed|float|double|char|size_t|auto|[A-Za-z_][\\w:<>]*[*&]*)\\s+)`;
  // A call statement like `moe_plan(ctx, p, pool);` has NO return type, NO decl keyword, NO `~`, NO trailing `{`/`const`/`->`.
  const declWithPrefixRe = new RegExp(
    `^${kwRetPrefix}+(?:[A-Za-z_][\\w:]*::)?~?${esc}(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?:const\\s*)?(?:noexcept(?:\\([^)]*\\))?\\s*)?(?:override\\s*)?(?:final\\s*)?(?:->\\s*[^;{]+)?(?:=\\s*(?:0|default|delete)\\s*)?(?:;|\\{|$)`,
  );
  const ctorDtorOrTrailingDeclRe = new RegExp(
    `^(?:[A-Za-z_][\\w:]*::)?(?:~${esc}|${esc}(?:<[^>]*>)?)\\s*\\([^)]*\\)\\s*(?:(?:const|noexcept(?:\\([^)]*\\))?|override|final)\\s*)+(?:=\\s*(?:0|default|delete)\\s*)?(?:;|\\{)|^(?:[A-Za-z_][\\w:]*::)?~?${esc}(?:<[^>]*>)?\\s*\\([^)]*\\)\\s*(?:->\\s*[^;{]+|=\\s*(?:0|default|delete)\\s*)(?:;|\\{)|^(?:[A-Za-z_][\\w:]*::)?~${esc}\\s*\\([^)]*\\)\\s*;`,
  );
  if (declWithPrefixRe.test(trimmed) || ctorDtorOrTrailingDeclRe.test(trimmed)) return true;

  // Multi-line C/C++ prototype or definition header spanning subsequent lines before `;` or `{`:
  if (lines && lineNum && lineNum >= 1 && new RegExp(`\\b~?${esc}(?:<[^>]*>)?\\s*\\(`).test(trimmed)) {
    const beforeCallee = trimmed.slice(0, trimmed.search(new RegExp(`\\b~?${esc}`))).trim();
    const looksCallExpr = /(?:=|return|await|throw|yield|\?\s*$|,\s*$|(?:\.|->)$)/.test(beforeCallee) || /^(?:if|for|while|switch)\b/.test(trimmed);
    if (!looksCallExpr) {
      let joined = trimmed;
      for (let i = lineNum; i < Math.min(lines.length, lineNum + 6); i++) {
        joined += ' ' + lines[i]!.trim();
        if (/[;{]/.test(joined)) break;
      }
      if (declWithPrefixRe.test(joined) || ctorDtorOrTrailingDeclRe.test(joined)) return true;
    }
  }
  return false;
}

function isTrivialNullWrite(lineText: string): boolean {
  return /=\s*(?:nullptr|NULL|0|false|""|\{\})\s*;/.test(lineText);
}

function topDirArea(relPath: string): string {
  const parts = relPath.replaceAll('\\', '/').split('/');
  if (parts.length <= 1) return '.';
  if (parts.length >= 3 && (parts[0] === 'src' || parts[0] === 'tests')) return `${parts[0]}/${parts[1]}`;
  return parts[0]!;
}

export function summarizeHiddenDistribution(
  shownCount: number,
  hiddenByFile: ReadonlyMap<string, number>,
  classifyPathRank: (relPath: string) => number,
): string {
  const totalHidden = [...hiddenByFile.values()].reduce((a, b) => a + b, 0);
  if (totalHidden <= 0) return '';
  const dirCounts = new Map<string, number>();
  for (const [f, n] of hiddenByFile.entries()) {
    const dir = topDirArea(f);
    dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + n);
  }
  const topHidden = [...hiddenByFile.entries()]
    .sort((a, b) => classifyPathRank(a[0]) - classifyPathRank(b[0]) || b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([f, n]) => `${f} (${n})`);
  const extra = hiddenByFile.size - topHidden.length;
  const dirPart =
    dirCounts.size >= 2
      ? `; dirs: ${[...dirCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 4)
          .map(([d, n]) => `${d} (${n})`)
          .join(', ')}`
      : '';
  return `... [${shownCount} shown; +${totalHidden} hidden across ${hiddenByFile.size} file(s): ${topHidden.join(', ')}${extra > 0 ? `, +${extra} more` : ''}${dirPart}]`;
}

export async function runPacketStyleQuery(opts: {
  queryIndex: number;
  type: PacketQueryType;
  pattern: string;
  queryPath?: string;
  glob?: string;
  cwd: string;
  rawCwd: string;
  includeGenerated: boolean;
  kind?: 'call' | 'decl' | 'ref';
  contextLines?: number;
  maxMatches?: number;
  budgetBytes: number;
  allowNativeBinary?: boolean;
  deps: PacketHelperDeps;
  env?: NodeJS.ProcessEnv;
  store?: BesraStore;
  skipSync?: boolean;
}): Promise<string> {
  const {
    queryIndex,
    type,
    pattern,
    queryPath,
    glob,
    cwd,
    rawCwd,
    includeGenerated,
    kind = 'call',
    contextLines = 2,
    maxMatches = 8,
    budgetBytes,
    allowNativeBinary = true,
    deps,
    env,
    store: sharedStore,
    skipSync,
  } = opts;

  const store = sharedStore ?? openRepoStore(cwd, { env });
  if (!skipSync) {
    await ensureRepoSynced(cwd, { store, env });
  }
  const fileSymCache = new Map<string, { fileId: number; parseError: string | null; syms: SymbolRow[] }>();
  const fileLinesCache = new Map<string, string[]>();
  const getFileLines = (rel: string): string[] => {
    const cached = fileLinesCache.get(rel);
    if (cached) return cached;
    try {
      const lines = fs.readFileSync(path.join(cwd, rel), 'utf8').split(/\r?\n/);
      fileLinesCache.set(rel, lines);
      return lines;
    } catch {
      fileLinesCache.set(rel, []);
      return [];
    }
  };

  const scopeSuffix = queryPath ? ` (in ${queryPath})` : '';
  const baseGlob = glob ?? (includeGenerated ? '!{.env,.env.local}' : deps.DEFAULT_RG_EXCLUDE_GLOB);

  if (type === 'refactor_plan' || type === 'refs') {
    const sym = pattern.trim();
    if (!sym) {
      return `## Query ${queryIndex} [refactor_plan] (empty pattern)`;
    }
    const bareSym = sym.includes('::') ? sym.split('::').pop()! : sym.includes('.') ? sym.split('.').pop()! : sym;
    const escaped = bareSym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // 1. AST definitions from SQLite
    const defRows = store.db
      .prepare(
        `SELECT s.name, s.fqn, s.kind, s.start_line, s.end_line, f.rel_path, f.layer
         FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE s.name = ? OR s.fqn = ? OR s.fqn LIKE ?
         ORDER BY (f.layer != 'test') DESC, f.rel_path ASC, s.start_line ASC
         LIMIT 12`,
      )
      .all(bareSym, sym, `%::${bareSym}`) as Array<{
      name: string;
      fqn: string;
      kind: string;
      start_line: number;
      end_line: number;
      rel_path: string;
      layer: string;
    }>;
    const defLineSet = new Set<string>(defRows.map((d) => `${d.rel_path}:${d.start_line}`));

    // 2. Exhaustive whole-word ripgrep sweep across code, tests, and docs
    const rgRes = await runBatchSearch(
      {
        cwd,
        queries: [
          {
            type: 'regex',
            pattern: `\\b${escaped}\\b`,
            path: queryPath,
            glob: baseGlob,
            caseSensitive: true,
            maxResults: Math.max(120, Math.min(400, maxMatches * 25)),
          } as SearchQuery,
        ],
        maxChars: 24_000,
      },
      allowNativeBinary ? undefined : { forceNodeFallback: true },
    );

    const defDeclRe = new RegExp(
      `^\\s*(?:export\\s+)?(?:default\\s+)?(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:def|function|fn|class|interface|type|enum|struct|trait|const|let|var)\\s+${escaped}\\b`,
    );
    const importRe = /^\s*(?:from\s+\S+\s+import\b|import\b|use\b|export\s+(?:type\s+)?\{|.*require\s*\()/;
    const callRe = new RegExp(`(?:::|\\b)${escaped}\\s*\\(|::${escaped}\\b`);
    const dotPropRe = new RegExp(`\\.${escaped}\\b(?!\\s*\\()`);
    const localBindRe = new RegExp(`\\b(?:let\\s+(?:mut\\s+)?|var\\s+)${escaped}\\b\\s*(?::|=)`);
    const fieldOrKeyRe = new RegExp(`(?:^\\s*pub\\s+${escaped}\\s*:|["']${escaped}["']\\s*:|\\b${escaped}\\s*:\\s*(?:u8|u16|u32|u64|usize|i32|i64|f32|f64|bool|str|String|number|string|boolean|int|float)\\b)`);

    type RefKind = 'def' | 'import' | 'call' | 'type' | 'doc' | 'field_or_local';
    const byFile = new Map<string, { kinds: Map<RefKind, number[]>; total: number }>();
    let curFile: string | null = null;
    for (const rawLine of rgRes.text.split('\n')) {
      if (!rawLine || rawLine.startsWith('## Query ') || rawLine.startsWith('... [')) continue;
      if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
        const candidate = rawLine.trim().replaceAll('\\', '/');
        if (candidate && !candidate.includes(' ') && !isSecretEnvFile(candidate)) {
          if (!includeGenerated && (deps.BINARY_MEDIA_RE.test(candidate) || isGeneratedOrMinifiedFile(path.join(cwd, candidate), candidate).skip)) {
            curFile = null;
          } else {
            curFile = candidate;
          }
        }
        continue;
      }
      if (!curFile) continue;
      const lm = /^\s+(\d+):\s*(.*)$/.exec(rawLine);
      if (!lm?.[1]) continue;
      const lineNum = Number.parseInt(lm[1], 10);
      const code = lm[2] ?? '';

      let rk: RefKind;
      if (isDocPath(curFile)) {
        rk = 'doc';
      } else if (defLineSet.has(`${curFile}:${lineNum}`) || (defDeclRe.test(code) && !localBindRe.test(code))) {
        rk = 'def';
      } else if (importRe.test(code)) {
        rk = 'import';
      } else if (!callRe.test(code) && (dotPropRe.test(code) || localBindRe.test(code) || fieldOrKeyRe.test(code))) {
        rk = 'field_or_local';
      } else if (callRe.test(code)) {
        rk = 'call';
      } else {
        rk = 'type';
      }

      let entry = byFile.get(curFile);
      if (!entry) {
        entry = { kinds: new Map(), total: 0 };
        byFile.set(curFile, entry);
      }
      entry.total++;
      const arr = entry.kinds.get(rk) ?? [];
      arr.push(lineNum);
      entry.kinds.set(rk, arr);
    }

    const editTargets: Array<{ rel: string; summary: string; hasMixedNoise: boolean; isDoc: boolean }> = [];
    const noiseOnly: Array<{ rel: string; summary: string }> = [];
    const fmtKinds = (m: Map<RefKind, number[]>): string => {
      const order: RefKind[] = ['def', 'import', 'call', 'type', 'doc', 'field_or_local'];
      return order
        .filter((k) => m.has(k))
        .map((k) => {
          const ls = m.get(k)!;
          const shown = ls.slice(0, 6).map((n) => `L${n}`).join(',');
          return `${k}:${shown}${ls.length > 6 ? `(+${ls.length - 6})` : ''}`;
        })
        .join(' ');
    };

    const sortedFiles = [...byFile.entries()].sort(
      ([a], [b]) => deps.classifyPathRank(a) - deps.classifyPathRank(b) || a.localeCompare(b),
    );
    for (const [rel, info] of sortedFiles) {
      const hasPrimary =
        info.kinds.has('def') ||
        info.kinds.has('import') ||
        info.kinds.has('call') ||
        info.kinds.has('type') ||
        info.kinds.has('doc');
      const summary = fmtKinds(info.kinds);
      if (hasPrimary) {
        editTargets.push({ rel, summary, hasMixedNoise: info.kinds.has('field_or_local'), isDoc: isDocPath(rel) });
      } else {
        noiseOnly.push({ rel, summary });
      }
    }

    const headerLines: string[] = [`## Query ${queryIndex} [refactor_plan] ${sym}${scopeSuffix}`];
    if (defRows.length > 0) {
      headerLines.push(
        `### Definitions (${defRows.length})`,
        ...defRows.slice(0, 6).map((d) => `- ${d.rel_path}:${d.start_line}-${d.end_line} [${d.kind}] ${d.fqn}`),
      );
    }
    const codeCnt = editTargets.filter((t) => !t.isDoc).length;
    const docCnt = editTargets.filter((t) => t.isDoc).length;
    const targetsHeading = `### Edit Targets (${codeCnt} code, ${docCnt} doc — exhaustive, no follow-up grep needed)`;
    const verboseTargetLines = editTargets.slice(0, 60).map((t) => `- ${t.rel} [${t.summary}]${t.hasMixedNoise ? ' *mixed*' : ''}`);
    if (editTargets.length > 60) {
      verboseTargetLines.push(`- ... +${editTargets.length - 60} more edit target files`);
    }
    const noiseLines: string[] = [];
    if (noiseOnly.length > 0) {
      noiseLines.push(`### Field / Local-Only Noise (${noiseOnly.length} files — skip unless renaming fields)`);
      for (const n of noiseOnly.slice(0, 16)) {
        noiseLines.push(`- ${n.rel} [${n.summary}]`);
      }
      if (noiseOnly.length > 16) noiseLines.push(`- ... +${noiseOnly.length - 16} more`);
    }
    const readyLines: string[] = [];
    if (editTargets.length > 0) {
      const pathsJson = JSON.stringify(editTargets.map((t) => t.rel));
      readyLines.push(`### apply_edits Ready`);
      readyLines.push(`paths: ${pathsJson}`);
      readyLines.push(`tip: apply directly with astRename:true (skips fields/locals/comments/strings atomically with undo; skip dryRun).`);
    } else if (defRows.length === 0) {
      readyLines.push('(no matches)');
    }

    const cap = Math.min(budgetBytes, 8800);
    const fullText = [...headerLines, targetsHeading, ...verboseTargetLines, ...noiseLines, ...readyLines].join('\n');
    if (Buffer.byteLength(fullText, 'utf8') <= cap) {
      return fullText;
    }

    // Reserve header + apply_edits Ready (with complete paths: [...]) first so paths are never truncated.
    const compactTargetLines = editTargets.slice(0, 60).map((t) => `- ${t.rel}`);
    if (editTargets.length > 60) {
      compactTargetLines.push(`- ... +${editTargets.length - 60} more edit target files`);
    }
    const withoutNoiseCompact = [...headerLines, targetsHeading, ...compactTargetLines, ...readyLines].join('\n');
    if (Buffer.byteLength(withoutNoiseCompact, 'utf8') <= cap) {
      // Fit as many verbose target lines or noise summary as space allows.
      const noiseNote = noiseOnly.length > 0 ? `\n### Field / Local-Only Noise (${noiseOnly.length} files — omitted for budget)` : '';
      const withNoiseNote = [...headerLines, targetsHeading, ...compactTargetLines, ...(noiseNote ? [noiseNote.slice(1)] : []), ...readyLines].join('\n');
      return Buffer.byteLength(withNoiseNote, 'utf8') <= cap ? withNoiseNote : withoutNoiseCompact;
    }

    // Tightest fallback: keep header + readyLines intact and pack as many compact targets as fit.
    const baseText = [...headerLines, targetsHeading, ...readyLines].join('\n');
    if (Buffer.byteLength(baseText, 'utf8') >= cap) {
      return enforceByteBudget([...headerLines, ...readyLines].join('\n'), cap);
    }
    const packedTargets: string[] = [];
    let used = Buffer.byteLength(baseText, 'utf8') + 64;
    for (const tl of compactTargetLines) {
      const len = Buffer.byteLength(tl, 'utf8') + 1;
      if (used + len > cap) break;
      packedTargets.push(tl);
      used += len;
    }
    if (packedTargets.length < compactTargetLines.length) {
      packedTargets.push(`- ... +${editTargets.length - packedTargets.length} more (all listed in paths below)`);
    }
    return enforceByteBudget([...headerLines, targetsHeading, ...packedTargets, ...readyLines].join('\n'), cap);
  }

  if (type === 'intent') {
    const groups = buildIntentGroups(pattern);
    if (groups.length === 0) {
      return `## Query ${queryIndex} [intent] ${pattern}${scopeSuffix}\n(no meaningful search terms)`;
    }
    const allTerms = [...new Set(groups.flat())].slice(0, 24);
    const orExpr = allTerms.map((t) => `"${t}"*`).join(' OR ');
    type IntentRow = {
      file_id: number;
      actual_path: string;
      kind: string;
      title: string;
      body_tokens: string;
      score: number;
    };
    const rowMap = new Map<string, IntentRow>();
    const runIntentFts = (expr: string, limit: number): IntentRow[] => {
      try {
        return store.db
          .prepare(
            `SELECT i.file_id, f.rel_path AS actual_path, i.kind, i.title, i.body_tokens,
                    bm25(intent_fts, 3.0, 2.5, 1.0) AS score
             FROM intent_fts i JOIN files f ON f.id = i.file_id
             WHERE intent_fts MATCH ?
             ORDER BY score ASC
             LIMIT ?`,
          )
          .all(expr, limit) as IntentRow[];
      } catch {
        return [];
      }
    };
    let nonDocStage1 = 0;
    if (groups.length >= 2) {
      const andExpr = groups
        .map((g) => `(${g.slice(0, 6).map((t) => `"${t}"*`).join(' OR ')})`)
        .join(' AND ');
      for (const r of runIntentFts(andExpr, 60)) {
        const key = `${r.file_id}\u0000${r.kind}\u0000${r.title}`;
        if (!rowMap.has(key)) {
          rowMap.set(key, r);
          if (r.kind !== 'doc') nonDocStage1++;
        }
      }
    }
    if (nonDocStage1 < 10 || groups.length < 2) {
      for (const r of runIntentFts(orExpr, 120)) {
        const key = `${r.file_id}\u0000${r.kind}\u0000${r.title}`;
        if (!rowMap.has(key)) rowMap.set(key, r);
      }
    }
    const rows = [...rowMap.values()];
    const scopePrefix = queryPath ? queryPath.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase() : '';
    const scored = rows
      .filter((r) => !scopePrefix || r.actual_path.toLowerCase().startsWith(scopePrefix))
      .map((r) => {
        const hay = `${r.actual_path} ${r.title} ${r.body_tokens}`.toLowerCase();
        let groupHits = 0;
        for (const g of groups) {
          if (g.some((term) => hay.includes(term) || (term.length >= 4 && hay.includes(term.slice(0, 4))))) {
            groupHits++;
          }
        }
        const rankPenalty = r.kind === 'doc' ? 0 : deps.classifyPathRank(r.actual_path) * 18;
        const composite = groupHits * 100 - r.score - rankPenalty;
        return { ...r, groupHits, composite };
      })
      .sort((a, b) => b.composite - a.composite || a.actual_path.localeCompare(b.actual_path));

    const codeHits: typeof scored = [];
    const seenFiles = new Set<string>();
    const docHits: typeof scored = [];
    const seenDocs = new Set<string>();
    for (const r of scored) {
      if (r.kind === 'doc') {
        const dk = `${r.actual_path}:${r.title}`;
        if (!seenDocs.has(dk) && docHits.length < 4) {
          seenDocs.add(dk);
          docHits.push(r);
        }
      } else if (!seenFiles.has(r.actual_path) && codeHits.length < maxMatches) {
        seenFiles.add(r.actual_path);
        codeHits.push(r);
      }
    }

    const out: string[] = [
      `## Query ${queryIndex} [intent] ${pattern}${scopeSuffix} (Porter FTS5 + identifier-split BM25)`,
    ];
    if (codeHits.length > 0) {
      out.push('### Matched Code Files');
      const symsByFileId = new Map<number, Array<{ name: string; kind: string; signature: string; start_line: number; end_line: number }>>();
      const uniqueFileIds = [...new Set(codeHits.map((c) => Number(c.file_id)))];
      const CHUNK = 200;
      for (let i = 0; i < uniqueFileIds.length; i += CHUNK) {
        const chunk = uniqueFileIds.slice(i, i + CHUNK);
        const ph = chunk.map(() => '?').join(',');
        const rows = store.db
          .prepare(`SELECT file_id, name, kind, signature, start_line, end_line FROM symbols WHERE file_id IN (${ph}) ORDER BY file_id, start_line`)
          .all(...chunk) as Array<{ file_id: number; name: string; kind: string; signature: string; start_line: number; end_line: number }>;
        for (const r of rows) {
          const fid = Number(r.file_id);
          let arr = symsByFileId.get(fid);
          if (!arr) {
            arr = [];
            symsByFileId.set(fid, arr);
          }
          arr.push({ name: r.name, kind: r.kind, signature: r.signature, start_line: r.start_line, end_line: r.end_line });
        }
      }
      const primaryKinds = new Set(['function', 'method', 'class', 'struct', 'interface', 'component', 'route', 'trait']);
      for (const c of codeHits) {
        const candidates = symsByFileId.get(Number(c.file_id)) ?? [];
        const topSyms = candidates
          .map((r) => {
            const hay = `${r.name} ${r.signature || ''}`.toLowerCase();
            let hits = 0;
            for (const g of groups) {
              if (g.some((term) => hay.includes(term) || (term.length >= 4 && hay.includes(term.slice(0, 4))))) {
                hits++;
              }
            }
            const kindBonus = primaryKinds.has(r.kind) ? 1 : 0;
            return { ...r, hits, kindBonus };
          })
          .sort((a, b) => b.hits - a.hits || b.kindBonus - a.kindBonus || a.start_line - b.start_line)
          .slice(0, 3)
          .sort((a, b) => a.start_line - b.start_line);
        const symSummary = topSyms.length > 0 ? ` — syms: ${topSyms.map((s) => `${s.name} [${s.start_line}-${s.end_line}]`).join(', ')}` : '';
        out.push(`- ${c.actual_path} (${c.groupHits}/${groups.length} terms)${symSummary}`);
      }
    }
    if (docHits.length > 0) {
      out.push('### Matched Docs & Decisions');
      for (const d of docHits) {
        out.push(`- ${d.actual_path} :: ${d.title} (${d.groupHits}/${groups.length} terms)`);
      }
    }
    if (codeHits.length === 0 && docHits.length === 0) out.push('(no matches)');
    return enforceByteBudget(out.join('\n'), budgetBytes);
  }

  if (type === 'definition_of') {
    const matches = resolveMatchingSymbols(store, pattern, rawCwd, cwd);
    if (matches.length === 0) {
      return `## Query ${queryIndex} [definition_of] ${pattern}${scopeSuffix}\n(not found)`;
    }
    const out: string[] = [`## Query ${queryIndex} [definition_of] ${pattern}${scopeSuffix}`];
    for (const sym of matches.slice(0, 4)) {
      const lines = getFileLines(sym.rel_path);
      const docs = extractLeadingComment(lines, sym.start_line, 2);
      const warn = sym.parse_error ? ` [incomplete_parse]` : '';
      out.push(`### [${sym.kind}] ${sym.fqn} (${sym.rel_path}:${sym.start_line}-${sym.end_line})${warn}`);
      out.push(`  sig: ${sym.signature}`);
      if (docs.length > 0) out.push(`  doc: ${docs.join(' / ')}`);
      const endShow = Math.min(sym.end_line, sym.start_line + Math.max(4, contextLines * 4));
      for (let ln = sym.start_line; ln <= endShow && ln <= lines.length; ln++) {
        out.push(`  ${ln}: ${lines[ln - 1]!}`);
      }
      if (sym.end_line > endShow) out.push(`  ... (${sym.end_line - endShow} more lines)`);
    }
    if (matches.length > 4) {
      out.push(`... [+${matches.length - 4} more candidates: ${matches.slice(4, 8).map((m) => `${m.rel_path}:${m.start_line}`).join(', ')}]`);
    }
    return enforceByteBudget(out.join('\n'), budgetBytes);
  }

  if (type === 'callees_of') {
    const matches = resolveMatchingSymbols(store, pattern, rawCwd, cwd);
    if (matches.length === 0) {
      return `## Query ${queryIndex} [callees_of] ${pattern}${scopeSuffix}\n(not found)`;
    }
    const sym = matches[0]!;
    const out: string[] = [
      `## Query ${queryIndex} [callees_of] ${sym.fqn} (${sym.rel_path}:${sym.start_line}-${sym.end_line})`,
    ];
    if (sym.parse_error) out.push(`  [incomplete_parse] ${sym.parse_error}`);
    const edgeCallees = store.db
      .prepare(
        `SELECT DISTINCT e.line, e.kind, e.to_fqn, tf.rel_path AS target_file
         FROM edges e LEFT JOIN files tf ON tf.id = e.to_file_id
         WHERE e.from_symbol_id = ? AND e.kind IN ('calls','queries_entity','mutates_entity')
         ORDER BY e.line LIMIT 24`,
      )
      .all(sym.id) as Array<{ line: number; kind: string; to_fqn: string; target_file: string | null }>;
    for (const c of edgeCallees) {
      out.push(`  L${c.line}: [${c.kind}] -> ${c.to_fqn}${c.target_file ? ` (${c.target_file})` : ''}`);
    }
    if (edgeCallees.length === 0) {
      const lines = getFileLines(sym.rel_path);
      const callRe = /\b([A-Za-z_][A-Za-z0-9_:]*)(?:<[^>]*>)?\s*(?:<<<[^>]*>>>\s*)?\(/g;
      const seen = new Set<string>();
      for (let ln = sym.start_line; ln <= sym.end_line && ln <= lines.length; ln++) {
        const text = lines[ln - 1]!;
        let cm: RegExpExecArray | null;
        while ((cm = callRe.exec(text)) !== null) {
          const callee = cm[1]!;
          if (callee === sym.name || SKIP_IDENT_RE.test(callee) || seen.has(callee)) continue;
          seen.add(callee);
          out.push(`  L${ln}: -> ${callee}(...)`);
          if (seen.size >= 20) break;
        }
      }
      if (seen.size === 0) out.push('  (no callees detected)');
    }
    return enforceByteBudget(out.join('\n'), budgetBytes);
  }

  if (type === 'fills_of') {
    const bareField = pattern.trim().split(/\.|->/).pop() ?? pattern.trim();
    const esc = escapeRegex(bareField);
    // 1. Find direct non-null writes AND output-arg / mutator calls passing `var` or `&var` (parallelized).
    const [directAssignSweep, outArgSweep, argPassSweep] = await Promise.all([
      runServeRankedSweep(
        cwd,
        {
          type: 'regex',
          pattern: `(?:->|\\.|\\b)${esc}\\s*(?:\\[[^\\]]*\\]\\s*)?=(?:[^=]|$)|(?:->|\\.|\\b)${esc}(?:\\[[^\\]]*\\])?\\.(?:assign|fill|zero|push_back|emplace_back|resize|set)\\(`,
          path: queryPath,
          glob: baseGlob,
        },
        deps,
        includeGenerated,
        Math.max(12, maxMatches * 2),
        allowNativeBinary,
      ),
      runServeRankedSweep(
        cwd,
        {
          type: 'regex',
          pattern: `\\b([A-Za-z_][A-Za-z0-9_:]*)\\s*\\(((?:[^()]|\\([^()]*\\))*(?:&\\s*(?:[A-Za-z_][\\w]*(?:\\.|->))?${esc}|(?:->|\\.|\\b)${esc}\\b)(?:[^()]|\\([^()]*\\))*)\\)`,
          path: queryPath,
          glob: baseGlob,
        },
        deps,
        includeGenerated,
        Math.max(12, maxMatches * 2),
        allowNativeBinary,
      ),
      runServeRankedSweep(
        cwd,
        {
          type: 'regex',
          pattern: `(?:->|\\.|\\b)${esc}\\b`,
          path: queryPath,
          glob: baseGlob,
        },
        deps,
        includeGenerated,
        Math.max(18, maxMatches * 3),
        allowNativeBinary,
      ),
    ]);

    const out: string[] = [`## Query ${queryIndex} [fills_of] ${pattern}${scopeSuffix}`];
    const directReal = directAssignSweep.kept.filter((h) => !isTrivialNullWrite(h.text));
    const seenLines = new Set<string>();
    for (const h of directReal.slice(0, maxMatches)) {
      const k = `${h.relPath}:${h.line}`;
      seenLines.add(k);
      const info = findEnclosingSymbol(store, h.relPath, h.line, fileSymCache);
      const enc = info.sym ? ` [${info.sym.fqn}]` : '';
      out.push(`- [direct_write] ${h.relPath}:${h.line}${enc} :: ${h.text.trim().slice(0, 110)}`);
    }

    const extractEnclosingCall = (
      lines: readonly string[],
      hitLine: number,
    ): { callee: string; argsPreview: string; callLine: number } | null => {
      const rawLine = lines[hitLine - 1]?.trim() ?? '';
      const single = new RegExp(
        `\\b([A-Za-z_][A-Za-z0-9_:]*)\\s*\\(((?:[^()]|\\([^()]*\\))*(?:&\\s*(?:[A-Za-z_][\\w]*(?:\\.|->))?${esc}|(?:->|\\.|\\b)${esc}\\b)(?:[^()]|\\([^()]*\\))*)\\)`,
      ).exec(rawLine);
      if (single?.[1] && !SKIP_IDENT_RE.test(single[1])) {
        return { callee: single[1], argsPreview: (single[2] ?? '').trim(), callLine: hitLine };
      }
      // Scan upward up to 6 lines for a multi-line call opener containing `field` as an argument.
      const start = Math.max(0, hitLine - 6);
      const windowSlice = lines.slice(start, Math.min(lines.length, hitLine + 2));
      let depth = 0;
      for (let ln = hitLine - 1; ln >= start; ln--) {
        const s = lines[ln] ?? '';
        for (let ci = s.length - 1; ci >= 0; ci--) {
          if (s[ci] === ')') depth++;
          else if (s[ci] === '(') {
            if (depth === 0) {
              const prefix = s.slice(0, ci).trim();
              const cm = /([A-Za-z_][A-Za-z0-9_:]*)$/.exec(prefix);
              if (cm?.[1] && !SKIP_IDENT_RE.test(cm[1])) {
                const snippet = windowSlice.slice(ln - start).map((x) => x.trim()).join(' ').slice(0, 90);
                return { callee: cm[1], argsPreview: snippet, callLine: ln + 1 };
              }
            } else {
              depth--;
            }
          }
        }
      }
      return null;
    };

    // Check output-arg & struct/pointer arg-passing calls (single-line & multi-line) + 2-hop target inspection.
    const hop2Notes: string[] = [];
    const mergedArgHits = [...outArgSweep.kept, ...argPassSweep.kept];
    for (const h of mergedArgHits) {
      const k = `${h.relPath}:${h.line}`;
      if (seenLines.has(k)) continue;
      const lines = getFileLines(h.relPath);
      const t = (lines[h.line - 1] ?? h.text).trim();
      if (t.startsWith('//') || t.startsWith('#') || t.startsWith('*') || isDeclOrPrototypeLine(t, bareField, lines, h.line)) continue;
      // Skip obvious non-mutating reads/comparisons (`if (w.ex_ptr ==`, `return w.ex_ptr;`).
      if (/^(?:return|if|while)\b/.test(t) && !t.includes('&')) continue;
      const callInfo = extractEnclosingCall(lines, h.line);
      if (!callInfo) continue;
      const callee = callInfo.callee;
      const hasAddrOf = new RegExp(`&\\s*(?:[A-Za-z_][\\w]*(?:\\.|->))?${esc}\\b`).test(callInfo.argsPreview);
      const hasObjPrefix = new RegExp(`(?:\\.|->)\\s*${esc}\\b`).test(callInfo.argsPreview);
      const hasMutName = /^(?:fill|plan|init|setup|alloc|bind|build|prepare|compute|populate|set|load|cuda|moe|dispatch|run)/i.test(
        callee.split('::').pop() ?? callee,
      );
      const targetSyms = resolveMatchingSymbols(store, callee, rawCwd, cwd);
      const targetWritesField = (() => {
        if (targetSyms.length === 0) return false;
        const tgt = targetSyms[0]!;
        const tgtLines = getFileLines(tgt.rel_path);
        const wRe = new RegExp(`(?:->|\\.|\\b)${esc}\\s*(?:\\[[^\\]]*\\]\\s*)?=(?:[^=]|$)`);
        for (let ln = tgt.start_line; ln <= tgt.end_line && ln <= tgtLines.length; ln++) {
          const lt = tgtLines[ln - 1]!.trim();
          if (wRe.test(lt) && !isTrivialNullWrite(lt)) {
            if (hop2Notes.length < 4) {
              hop2Notes.push(`    <- [2-hop fill @ ${tgt.fqn} ${tgt.rel_path}:${ln}] ${lt.slice(0, 100)}`);
            }
            return true;
          }
        }
        return false;
      })();
      if (!hasAddrOf && !hasMutName && !hasObjPrefix && !targetWritesField) continue;
      seenLines.add(k);
      const info = findEnclosingSymbol(store, h.relPath, h.line, fileSymCache);
      const enc = info.sym ? ` [${info.sym.fqn}]` : '';
      const tag = hasAddrOf || targetWritesField ? 'out_arg' : 'arg_pass';
      out.push(`- [${tag}] ${h.relPath}:${h.line}${enc} -> ${callee}(${callInfo.argsPreview.slice(0, 80)})`);
      if (out.length >= maxMatches * 2) break;
    }

    // Also trace callers of functions that directly write `field` (e.g. `moe_plan(w, pool)` -> `w.ex_ptr = ...`).
    const seenHop2 = new Set<string>();
    for (const dw of directReal.slice(0, 4)) {
      const dInfo = findEnclosingSymbol(store, dw.relPath, dw.line, fileSymCache);
      if (!dInfo.sym) continue;
      const callers = store.db
        .prepare(
          `SELECT DISTINCT sf.rel_path, e.line FROM edges e JOIN files sf ON sf.id = e.from_file_id
           WHERE (e.to_symbol_id = ? OR e.to_fqn = ? OR e.to_fqn = ?) AND e.kind = 'calls'
           ORDER BY sf.rel_path, e.line LIMIT 4`,
        )
        .all(dInfo.sym.id, dInfo.sym.fqn, dInfo.sym.name) as Array<{ rel_path: string; line: number }>;
      for (const c of callers) {
        const ck = `${c.rel_path}:${c.line}->${dInfo.sym.fqn}`;
        if (seenHop2.has(ck)) continue;
        seenHop2.add(ck);
        out.push(`- [2-hop caller] ${c.rel_path}:${c.line} calls ${dInfo.sym.fqn} -> writes ${bareField} (${dw.relPath}:${dw.line})`);
      }
    }

    if (hop2Notes.length > 0) out.push(...hop2Notes);
    if (out.length === 1) out.push('(no non-trivial writes or output-arg fills matched)');
    return enforceByteBudget(out.join('\n'), budgetBytes);
  }

  if (type === 'callers_of' || type === 'writers_of' || type === 'readers_of') {
    const bare = deriveSymbolIdent(pattern).split('::').pop() ?? pattern;
    const esc = escapeRegex(bare);
    let rgPattern: string;
    if (type === 'callers_of') {
      const callRe = `(?:\\.|->|::|\\b)${esc}(?:<[^>]*>)?\\s*(?:<<<[^>]*>>>\\s*)?\\(`;
      rgPattern = /^[A-Z]/.test(bare) ? `(?:${callRe}|<${esc}(?:\\s|/|>))` : callRe;
    } else if (type === 'writers_of') {
      rgPattern = `(?:->|\\.|\\b)${esc}\\s*(?:\\[[^\\]]*\\]\\s*)?=(?:[^=]|$)|(?:->|\\.|\\b)${esc}\\s*[+\\-*/&|^]=|(?:->|\\.|\\b)${esc}(?:\\+\\+|--)|(?:->|\\.|\\b)${esc}(?:\\[[^\\]]*\\])?\\.(?:push_back|emplace_back|assign|fill|zero|reset|clear|append|push|pop|resize|set)\\(`;
    } else {
      rgPattern = `\\b${esc}\\b`;
    }

    const sweep = await runServeRankedSweep(
      cwd,
      { type: 'regex', pattern: rgPattern, path: queryPath, glob: baseGlob },
      deps,
      includeGenerated,
      type === 'readers_of' || type === 'callers_of' ? maxMatches * 3 : maxMatches,
      allowNativeBinary,
    );

    const kindLabel = type === 'callers_of' ? ` kind=${kind}` : '';
    const out: string[] = [`## Query ${queryIndex} [${type}] ${pattern}${kindLabel}${scopeSuffix}`];
    const declOrWriteRe = new RegExp(`^(?:[\\w:*&<>]+\\s+)+${esc}\\s*(?:=|;|,|\\(|\\[)|(?:->|\\.|\\b)${esc}\\s*(?:\\[[^\\]]*\\]\\s*)?=(?!=)`);
    let emitted = 0;
    const emittedSites = new Set<string>();

    // Lazy TypeScript semantic escalation for ambiguous or low-recall TS/TSX `callers_of` queries.
    if (type === 'callers_of' && kind === 'call') {
      const syms = resolveMatchingSymbols(store, pattern, rawCwd, cwd);
      const tsSym = syms.find((s) => /\.(?:ts|tsx|mts|cts)$/i.test(s.rel_path));
      if (tsSym && (syms.length > 1 || sweep.kept.length === 0)) {
        const tscHits = findTsCompilerReferences(cwd, tsSym.rel_path, tsSym.start_line, tsSym.name, maxMatches);
        if (tscHits && tscHits.length > 0) {
          for (const th of tscHits) {
            if (emitted >= maxMatches) break;
            const key = `${th.relPath}:${th.line}`;
            if (emittedSites.has(key)) continue;
            emittedSites.add(key);
            emitted++;
            const info = findEnclosingSymbol(store, th.relPath, th.line, fileSymCache);
            const enc = info.sym ? ` [${info.sym.fqn} L${info.sym.start_line}-${info.sym.end_line}]` : '';
            out.push(`${th.relPath}:${th.line}${enc} [compiler:tsc]`);
            out.push(`> ${th.line}: ${th.text}`);
          }
        }
      }
    }

    for (const h of sweep.kept) {
      if (emitted >= maxMatches) break;
      const t = h.text.trim();
      if (t.startsWith('//') || t.startsWith('#') || t.startsWith('*')) continue;
      if (emittedSites.has(`${h.relPath}:${h.line}`)) continue;
      const lines = getFileLines(h.relPath);
      const info = findEnclosingSymbol(store, h.relPath, h.line, fileSymCache);
      if (type === 'callers_of') {
        const isDef = Boolean(
          info.sym &&
            info.sym.name === bare &&
            h.line >= info.sym.start_line &&
            h.line <= info.sym.start_line + 3,
        );
        const isDecl = isDef || isDeclOrPrototypeLine(t, bare, lines, h.line);
        if (kind === 'call' && isDecl) continue;
        if (kind === 'decl' && !isDecl) continue;
      }
      if (type === 'readers_of' && declOrWriteRe.test(t)) continue;

      emitted++;
      emittedSites.add(`${h.relPath}:${h.line}`);
      const enc = info.sym ? ` [${info.sym.fqn} L${info.sym.start_line}-${info.sym.end_line}]` : '';
      const parseFlag = info.parseError ? ' [incomplete_parse]' : '';
      out.push(`${h.relPath}:${h.line}${enc}${parseFlag}`);
      const ctxBefore = h.line >= 2 ? `  ${h.line - 1}: ${lines[h.line - 2]!}` : null;
      const hitLine = `> ${h.line}: ${lines[h.line - 1] ?? h.text}`;
      if (ctxBefore && contextLines >= 1) out.push(ctxBefore);
      out.push(hitLine);

      if (type === 'callers_of' && kind === 'call' && info.sym) {
        const args = extractCallArguments(lines[h.line - 1] ?? h.text);
        for (const a of args) {
          const prov = findLocalAssignment(lines, a, info.sym.start_line, h.line);
          if (prov) out.push(`    <- ${a.full} @ L${prov.line}: ${prov.text}`);
        }
      }
    }

    if (type === 'callers_of' && kind === 'call' && emitted < maxMatches) {
      const syms = resolveMatchingSymbols(store, pattern, rawCwd, cwd);
      if (syms.length > 0) {
        const symIds = syms.map((s) => s.id);
        const symFqns = [...new Set(syms.flatMap((s) => [s.fqn, s.name]))];
        const idPh = symIds.map(() => '?').join(',');
        const fqnPh = symFqns.map(() => '?').join(',');
        const graphRows = store.db
          .prepare(
            `SELECT DISTINCT sf.rel_path, e.line
             FROM edges e JOIN files sf ON sf.id = e.from_file_id
             WHERE (e.to_symbol_id IN (${idPh}) OR e.to_fqn IN (${fqnPh}))
               AND e.kind = 'calls' AND sf.layer != 'doc'
             ORDER BY sf.rel_path, e.line
             LIMIT ?`,
          )
          .all(...symIds, ...symFqns, maxMatches * 2) as Array<{ rel_path: string; line: number }>;
        graphRows.sort(
          (a, b) => deps.classifyPathRank(a.rel_path) - deps.classifyPathRank(b.rel_path) || a.rel_path.localeCompare(b.rel_path) || a.line - b.line,
        );
        for (const gr of graphRows) {
          if (emitted >= maxMatches) break;
          const siteKey = `${gr.rel_path}:${gr.line}`;
          if (emittedSites.has(siteKey)) continue;
          const lines = getFileLines(gr.rel_path);
          const lineText = lines[gr.line - 1] ?? '';
          const info = findEnclosingSymbol(store, gr.rel_path, gr.line, fileSymCache);
          if (info.sym && info.sym.name === bare && gr.line >= info.sym.start_line && gr.line <= info.sym.start_line + 3) continue;
          emitted++;
          emittedSites.add(siteKey);
          const enc = info.sym ? ` [${info.sym.fqn} L${info.sym.start_line}-${info.sym.end_line}]` : '';
          out.push(`${gr.rel_path}:${gr.line}${enc} [graph]`);
          if (lineText) out.push(`> ${gr.line}: ${lineText}`);
        }
      }
    }

    if (emitted === 0) {
      let fallbackEmitted = false;
      if (type === 'callers_of' && bare.length >= 2) {
        const modFiles = store.db
          .prepare(
            `SELECT id, rel_path FROM files
             WHERE lower(rel_path) LIKE lower(?) OR lower(rel_path) LIKE lower(?)
             ORDER BY (layer != 'test') DESC, length(rel_path) ASC
             LIMIT 3`,
          )
          .all(`%/${bare}.%`, `${bare}.%`) as Array<{ id: number; rel_path: string }>;
        const modCallers: string[] = [];
        for (const mf of modFiles) {
          for (const dc of queryDirectCallers(store, Number(mf.id))) {
            modCallers.push(`- [module caller] ${dc.rel_path} [${dc.kind}] (references ${mf.rel_path})`);
            if (modCallers.length >= maxMatches) break;
          }
          if (modCallers.length >= maxMatches) break;
        }
        if (modCallers.length > 0) {
          out.push(...modCallers);
          fallbackEmitted = true;
        } else {
          const nearby = store.db
            .prepare(
              `SELECT DISTINCT s.name, f.rel_path FROM symbols s JOIN files f ON f.id = s.file_id
               WHERE lower(s.name) LIKE lower(?)
               ORDER BY (f.layer != 'test') DESC, length(s.name) ASC
               LIMIT 6`,
            )
            .all(`%${bare}%`) as Array<{ name: string; rel_path: string }>;
          if (nearby.length > 0) {
            out.push(
              `(no exact callers matched; nearby symbols: ${nearby.map((n) => `${n.name} (${n.rel_path})`).join(', ')})`,
            );
            fallbackEmitted = true;
          }
        }
      }
      if (!fallbackEmitted) out.push('(no matches)');
    }
    if (sweep.hiddenFooter) out.push(sweep.hiddenFooter);
    return enforceByteBudget(out.join('\n'), budgetBytes);
  }

  // `type === 'packet'`: Self-pacing layered audit packet:
  //   Layer 1: Complete Hit Index (serve-ranked, never truncated behind details)
  //   Layer 2: Provenance (1-2 hops) + Symbol Graph + Linked Tests + Coverage
  //   Layer 3: Budgeted Context Details (stops cleanly between hits with resume instructions)
  const looksRegex = /[\\()[\]{}|^$+*?]/.test(pattern);
  const indexCap = Math.max(maxMatches, 20);
  const sweep = await runServeRankedSweep(
    cwd,
    { type: looksRegex ? 'regex' : 'text', pattern, path: queryPath, glob: baseGlob },
    deps,
    includeGenerated,
    indexCap,
    allowNativeBinary,
  );

  const hitFileIds: number[] = [];
  const hitSymNames: string[] = [];
  const incompleteFiles = new Set<string>();
  const ctxN = Math.max(0, Math.min(4, contextLines));
  const unresolvedArgs = new Map<string, { full: string; field: string }>();

  const indexLines: string[] = [`### Hit Index (${sweep.kept.length} shown)`];
  const detailBlocks: Array<{ header: string; lines: string[]; rel: string; line: number }> = [];

  for (let idx = 0; idx < sweep.kept.length; idx++) {
    const h = sweep.kept[idx]!;
    const lines = getFileLines(h.relPath);
    const info = findEnclosingSymbol(store, h.relPath, h.line, fileSymCache);
    if (info.fileId && !hitFileIds.includes(info.fileId)) hitFileIds.push(info.fileId);
    if (info.sym && !hitSymNames.includes(info.sym.name)) hitSymNames.push(info.sym.name);
    if (info.parseError) incompleteFiles.add(h.relPath);

    const encLabel = info.sym ? ` [${info.sym.fqn} L${info.sym.start_line}-${info.sym.end_line}]` : '';
    const snippet = (lines[h.line - 1] ?? h.text).trim().replace(/\s+/g, ' ').slice(0, 72);
    indexLines.push(`- ${h.relPath}:${h.line}${encLabel} :: ${snippet}`);

    const blockLines: string[] = [];
    const hitDoc = extractLeadingComment(lines, h.line, 2);
    const symDoc = hitDoc.length === 0 && info.sym ? extractLeadingComment(lines, info.sym.start_line, 2) : [];
    const docLines = hitDoc.length > 0 ? hitDoc : symDoc;
    if (docLines.length > 0) blockLines.push(`  doc: ${docLines.join(' | ')}`);

    const lo = Math.max(1, h.line - ctxN);
    const hi = Math.min(lines.length, h.line + ctxN);
    for (let ln = lo; ln <= hi; ln++) {
      blockLines.push(`${ln === h.line ? '>' : ' '} ${ln}: ${lines[ln - 1]!}`);
    }

    const isDefSig = Boolean(info.sym && h.line === info.sym.start_line);
    const args = isDefSig || !CODE_FILE_RE.test(h.relPath) ? [] : extractCallArguments(lines[h.line - 1] ?? h.text);
    const scanFrom = info.sym ? info.sym.start_line : Math.max(1, h.line - 60);
    for (const a of args) {
      const prov = findLocalAssignment(lines, a, scanFrom, h.line);
      if (prov) {
        blockLines.push(`  <- ${a.full} @ L${prov.line}: ${prov.text}`);
      } else if (!unresolvedArgs.has(a.field)) {
        unresolvedArgs.set(a.field, a);
      }
    }
    detailBlocks.push({ header: `#### ${h.relPath}:${h.line}${encLabel}`, lines: blockLines, rel: h.relPath, line: h.line });
  }

  if (sweep.hiddenFooter) indexLines.push(sweep.hiddenFooter);

  // Layer 2: Cross-file 1-2 hop provenance, Symbol Graph, Linked Tests, Coverage
  const metaSections: string[] = [];
  if (unresolvedArgs.size > 0 && sweep.kept.length > 0) {
    const provLines: string[] = [];
    const wiringConsts: string[] = [];
    const targetArgs = [...unresolvedArgs.entries()].slice(0, 4).map(([, arg]) => arg);
    const writerResults = await Promise.all(
      targetArgs.map(async (arg) => ({
        arg,
        wSweep: await runServeRankedSweep(
          cwd,
          {
            type: 'regex',
            pattern: `(?:->|\\.|\\b)${escapeRegex(arg.field)}\\s*(?:\\[[^\\]]*\\]\\s*)?=(?:[^=]|$)`,
            path: queryPath,
            glob: baseGlob,
          },
          deps,
          includeGenerated,
          5,
          allowNativeBinary,
        ),
      })),
    );
    for (const { arg, wSweep } of writerResults) {
      const rankedWriters = [...wSweep.kept].sort((a, b) => {
        const trivA = isTrivialNullWrite(a.text) || /\.(?:h|hpp|hh|cuh)$/i.test(a.relPath) ? 1 : 0;
        const trivB = isTrivialNullWrite(b.text) || /\.(?:h|hpp|hh|cuh)$/i.test(b.relPath) ? 1 : 0;
        return trivA - trivB || deps.classifyPathRank(a.relPath) - deps.classifyPathRank(b.relPath);
      });
      // Field-name writers only make sense in code files; toml/cmake/md matches
      // (e.g. `type = "string"` for a C++ field arg) are cross-language noise.
      const codeWriters = rankedWriters.filter((w) => CODE_FILE_RE.test(w.relPath));
      // A provenance-resolved arg that is a named constant (constexpr/#define/const) is a
      // wiring/type token — surface its readers (validation sites) in the bundle below.
      if (
        wiringConsts.length < 3 &&
        !wiringConsts.includes(arg.field) &&
        codeWriters.some((w) => isNamedConstantDecl(w.text, arg.field))
      ) {
        wiringConsts.push(arg.field);
      }
      for (const wh of codeWriters.slice(0, 2)) {
        const wInfo = findEnclosingSymbol(store, wh.relPath, wh.line, fileSymCache);
        const wEnc = wInfo.sym ? ` [${wInfo.sym.fqn}]` : '';
        provLines.push(`- ${arg.full} <- ${wh.relPath}:${wh.line}${wEnc} :: ${wh.text.trim().slice(0, 100)}`);
      }
    }
    if (provLines.length > 0) {
      metaSections.push(`### Cross-File Provenance (1-hop writers)\n${provLines.join('\n')}`);
    }
    // Wiring bundle: readers of resolved type/quantization constants (validation sites),
    // so a blind first pass sees construction + consumers in one packet. Gated on a
    // named-constant arg, so ordinary lookups pay no extra sweeps.
    const constResults = await Promise.all(
      wiringConsts.map(async (cname) => {
        const esc = escapeRegex(cname);
        const rSweep = await runServeRankedSweep(
          cwd,
          { type: 'regex', pattern: `\\b${esc}\\b`, path: queryPath, glob: baseGlob },
          deps,
          includeGenerated,
          8,
          allowNativeBinary,
        );
        return { cname, esc, rSweep };
      }),
    );
    for (const { cname, esc, rSweep } of constResults) {
      const declOrWriteRe = new RegExp(`^(?:[\\w:*&<>]+\\s+)${esc}\\s*(?:=|;|,|\\(|\\[)|(?:->|\\.|\\b)${esc}\\s*(?:\\[[^\\]]*\\]\\s*)?=(?!=)`);
      const consLines: string[] = [];
      for (const h of rSweep.kept) {
        if (consLines.length >= 6) break;
        const t = h.text.trim();
        if (t.startsWith('//') || t.startsWith('#') || t.startsWith('*')) continue;
        if (declOrWriteRe.test(t)) continue;
        const info = findEnclosingSymbol(store, h.relPath, h.line, fileSymCache);
        const enc = info.sym ? ` [${info.sym.fqn}]` : '';
        consLines.push(`- ${h.relPath}:${h.line}${enc} :: ${t.slice(0, 90)}`);
      }
      if (consLines.length > 0) {
        metaSections.push(`### Consumers of ${cname} (validation/wiring readers)\n${consLines.join('\n')}`);
      }
    }
  }

  const seedIdent = deriveSymbolIdent(pattern);
  const seedSyms = seedIdent.length >= 2 ? resolveMatchingSymbols(store, seedIdent, rawCwd, cwd) : [];
  if (seedSyms.length > 0) {
    const primary = seedSyms[0]!;
    const callers = store.db
      .prepare(
        `SELECT DISTINCT sf.rel_path, e.line FROM edges e JOIN files sf ON sf.id = e.from_file_id
         WHERE (e.to_symbol_id = ? OR e.to_fqn = ?) AND e.kind = 'calls'
         ORDER BY sf.rel_path, e.line LIMIT 6`,
      )
      .all(primary.id, primary.fqn) as Array<{ rel_path: string; line: number }>;
    if (callers.length > 0) {
      metaSections.push(
        `### Symbol Graph: ${primary.fqn} (${primary.rel_path}:${primary.start_line}-${primary.end_line})\n- Graph Callers: ${callers.map((c) => `${c.rel_path}:${c.line}`).join(', ')}`,
      );
    }
  }

  const tests = queryLinkedTests(store, hitFileIds, sweep.allMatchedFiles, [seedIdent, ...hitSymNames], [], 4);
  if (tests.length > 0) metaSections.push(`### Linked Tests\n${tests.join('\n')}`);
  if (incompleteFiles.size > 0) {
    metaSections.push(`[coverage note: partial/error tree-sitter parse in ${[...incompleteFiles].join(', ')}]`);
  }

  const headerStr = `## Audit Packet: ${pattern}${scopeSuffix}`;
  if (sweep.kept.length === 0) {
    return `${headerStr}\n(no matches)`;
  }

  // Fit Layer 1 (Index) + Layer 2 (Provenance/Tests/Graph) first, then greedily pack Layer 3 (Context Details).
  const coreParts = [headerStr, indexLines.join('\n'), ...metaSections];
  const coreText = coreParts.join('\n\n');
  const coreBytes = Buffer.byteLength(coreText, 'utf8');
  if (coreBytes >= budgetBytes) {
    return enforceByteBudget(coreText, budgetBytes);
  }

  const detailBlocksOut: string[] = [];
  let curBytes = coreBytes + 24;
  let shownDetails = 0;
  for (const blk of detailBlocks) {
    if (shownDetails >= maxMatches) break;
    const blockStr = `${blk.header}\n${blk.lines.join('\n')}`;
    const bLen = Buffer.byteLength(blockStr, 'utf8') + 2;
    if (curBytes + bLen > budgetBytes - 72 && shownDetails > 0) break;
    detailBlocksOut.push(blockStr);
    curBytes += bLen;
    shownDetails++;
  }

  const detailResume =
    shownDetails < detailBlocks.length
      ? `\n... [context details: ${shownDetails}/${detailBlocks.length} hits expanded; inspect others via read_slices lineRanges or maxBytes]`
      : '';
  const detailsStr =
    detailBlocksOut.length > 0
      ? `\n\n### Context Details (${shownDetails}/${detailBlocks.length})\n${detailBlocksOut.join('\n\n')}${detailResume}`
      : '';

  return enforceByteBudget(`${coreText}${detailsStr}`, budgetBytes);
}
