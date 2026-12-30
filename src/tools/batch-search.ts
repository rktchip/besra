import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runBatchSearch, type BatchSearchInput, type SearchQuery } from '../adapters/agy-fast.js';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { enforceByteBudget, TOOL_HARD_MAX_BYTES, utf8Bytes } from '../core/budget.js';
import { resolveAllowNativeBinary } from '../core/config.js';
import { DEFAULT_IGNORE_DIRS, isGeneratedOrMinifiedFile, isSecretEnvFile, normalizeRepoRoot } from '../core/paths.js';
import { ensureRepoSynced } from '../core/sync.js';
import {
  PACKET_QUERY_TYPES,
  runPacketStyleQuery,
  summarizeHiddenDistribution,
  type PacketQueryType,
} from './search-packet.js';
import {
  classifyPathRank,
  isDocPath,
  queryTokens,
  allocateDocsBucket,
  renderDocsBlock,
  scoreDocPath,
  scanDocFileMatches,
} from './rank-budget.js';

export type BesraQueryType = SearchQuery['type'] | PacketQueryType;

export type BesraQueryInput = Omit<BatchSearchInput['queries'][number], 'type'> & {
  type: BesraQueryType;
  maxMatches?: number;
  maxBytes?: number;
  kind?: 'call' | 'decl' | 'ref';
};

export interface BesraBatchSearchInput extends Omit<BatchSearchInput, 'queries'> {
  queries: BesraQueryInput[];
  includeGenerated?: boolean;
  packet?: boolean;
  maxBytes?: number;
}

interface ParsedFileBlock {
  relPath: string;
  headerLine: string;
  matchLines: string[];
  omittedInBlock: number;
}

function parseQueryFileBlocks(
  bodyLines: readonly string[],
  cwd: string,
  existsCache?: Map<string, boolean>,
): {
  blocks: ParsedFileBlock[];
  sawTruncated: boolean;
} {
  const blocks: ParsedFileBlock[] = [];
  let cur: ParsedFileBlock | null = null;
  let sawTruncated = false;

  for (const line of bodyLines) {
    const t = line.trim();
    if (!t) continue;
    if (t.startsWith('... [truncated') || t.startsWith('... [more files:')) {
      sawTruncated = true;
      continue;
    }
    if (t.startsWith('... [+')) {
      const m = /\+(\d+)/.exec(t);
      if (cur && m?.[1]) cur.omittedInBlock += Number.parseInt(m[1], 10);
      continue;
    }
    if (t.startsWith('... [')) continue; // any other ripgrep advisory (e.g. "... [tip: ...]") — not a file block
    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      const candidate = extractLinePath(t, cwd, existsCache) ?? t.replace(/:\d+.*$/, '').replaceAll('\\', '/');
      cur = { relPath: candidate, headerLine: line, matchLines: [], omittedInBlock: 0 };
      blocks.push(cur);
    } else if (cur) {
      cur.matchLines.push(line);
    }
  }
  return { blocks, sawTruncated };
}

function extractLinePath(line: string, cwd: string, existsCache?: Map<string, boolean>): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('##') || trimmed.startsWith('(') || trimmed.startsWith('[')) {
    return null;
  }
  // Format 1: ripgrep content match `path:line:text` or `path:count`
  const colonMatch = /^([A-Za-z0-9_.\-/\\]+?)(?::\d+|$)/.exec(trimmed);
  if (colonMatch?.[1]) {
    const candidate = colonMatch[1].replaceAll('\\', '/');
    if (candidate.includes('/') || /\.[A-Za-z0-9]{1,10}$/.test(candidate) || /^\.env/i.test(candidate)) {
      const abs = path.join(cwd, candidate);
      let ok = existsCache?.get(abs);
      if (ok === undefined) {
        ok = fs.existsSync(abs);
        existsCache?.set(abs, ok);
      }
      if (ok) return candidate;
    }
  }
  return null;
}

const DEFAULT_RG_EXCLUDE_GLOB =
  '!{pb_data/**,trash/**,.pbdev/**,.vercel/**,.tanstack/**,.svelte-kit/**,.astro/**,.output/**,.nitro/**,.wrangler/**,.tectum/**,.codex/**,third_party/**,build-*/**,cmake-build-*/**,archive/**,artifacts/**,*.ARCHIVE/**,bun.lock,bun.lockb,tsconfig.tsbuildinfo,.env,.env.local,.env.production,.env.development,*.min.js,*.min.css,*.bundle.js,package-lock.json,yarn.lock,pnpm-lock.yaml,composer.lock,Cargo.lock,poetry.lock,uv.lock,go.sum,Podfile.lock,*.png,*.jpg,*.jpeg,*.gif,*.ico,*.webp,*.woff,*.woff2,*.ttf,*.eot,*.pdf,*.zip,*.mp4,*.mp3}';

const PROMOTABLE_QUERY_TYPES = new Set([
  'text', 'regex', 'rg', 'grep', 'ripgrep', 'glob', 'git',
  'packet', 'intent', 'definition_of', 'callers_of', 'callees_of',
  'writers_of', 'readers_of', 'fills_of',
]);

const READONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'ls-tree',
  'blame', 'shortlog', 'describe', 'tag', 'remote', 'grep', 'rev-list', 'cat-file',
]);

const MUTATING_GIT_SUBCOMMANDS = new Set([
  'add', 'am', 'apply', 'bisect', 'checkout', 'cherry-pick', 'clean', 'clone',
  'commit', 'config', 'fetch', 'gc', 'init', 'merge', 'mv', 'pull', 'push',
  'rebase', 'reflog', 'reset', 'restore', 'revert', 'rm', 'stash', 'submodule',
  'switch', 'worktree',
]);

const GIT_TRUNC_RE = /\.\.\.\s*\[truncated:\s*showed\s+(\d+)\s+of\s+(\d+)\s+(chars|bytes)\]/i;

function tokenizeGitArgs(raw: string): string[] {
  const args: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    args.push(m[1] ?? m[2] ?? m[3]!);
  }
  return args[0]?.toLowerCase() === 'git' ? args.slice(1) : args;
}

function isHistoricalFileDump(pattern: string): boolean {
  const cleanPat = pattern.trim().replace(/^git\s+/i, '');
  return /^show\s+\S+:\S+/i.test(cleanPat);
}

function annotateTruncatedGitSection(sec: string, pattern: string, cwd: string, batchLen: number): string {
  const m = GIT_TRUNC_RE.exec(sec);
  if (!m) return sec;
  const shown = m[1]!;
  const total = m[2]!;
  const unit = m[3]!;
  const cleanPat = pattern.trim().replace(/^git\s+/i, '');

  if (isHistoricalFileDump(cleanPat)) {
    const revFile = /^show\s+(\S+?):(\S+)/i.exec(cleanPat);
    const diffHint = revFile ? `git diff -U2 ${revFile[1]} HEAD -- ${revFile[2]}` : 'git diff -U2 <rev> HEAD -- <file>';
    return sec.replace(
      GIT_TRUNC_RE,
      `... [truncated: showed ${shown} of ${total} ${unit} — historical file dump; use "${diffHint}" or run_command for specific line ranges]`,
    );
  }

  if (/^(?:show|diff)\b/i.test(cleanPat)) {
    let statSummary = '';
    if (!/\s--stat\b/.test(cleanPat) && !/&&|\|\||[;|`$]/.test(cleanPat)) {
      const toks = tokenizeGitArgs(cleanPat);
      const sub = toks[0]?.toLowerCase();
      if (sub === 'show' || sub === 'diff') {
        const filtered = toks.slice(1).filter((t) => !/^-U\d+$/.test(t) && t !== '-p' && t !== '--patch');
        const statArgs = sub === 'show' ? ['-C', cwd, 'show', '--stat', '--format=', ...filtered] : ['-C', cwd, 'diff', '--stat', ...filtered];
        try {
          const statOut = execFileSync('git', statArgs, {
            encoding: 'utf8',
            timeout: 1500,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          const statLines = statOut
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter((l) => l && l.includes('|'))
            .slice(0, 5)
            .map((l) => l.replace(/\s+/g, ' '));
          if (statLines.length > 0) {
            let joined = statLines.join('; ');
            if (joined.length > 320) joined = `${joined.slice(0, 317)}...`;
            statSummary = `; files: ${joined}`;
          }
        } catch {
          // ignore git stat failure
        }
      }
    }
    const soloHint = batchLen > 1 ? ', run as solo query,' : '';
    return sec.replace(
      GIT_TRUNC_RE,
      `... [truncated: showed ${shown} of ${total} ${unit}${statSummary}; narrow with -- <file> / --stat / -S <sym>${soloHint} or use run_command for full diff]`,
    );
  }

  return sec.replace(
    GIT_TRUNC_RE,
    `... [truncated: showed ${shown} of ${total} ${unit}; narrow with -n / -- <file> / -S <sym> or use run_command for full output]`,
  );
}

const BINARY_MEDIA_RE = /\.(?:png|jpe?g|gif|ico|webp|woff2?|ttf|eot|pdf|zip|mp4|mp3)$/i;

function toCaseInsensitiveGlob(pattern: string): string {
  let out = '';
  let inBracket = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '[') inBracket = true;
    else if (ch === ']') inBracket = false;
    if (!inBracket && /[a-zA-Z]/.test(ch)) {
      out += `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
    } else {
      out += ch;
    }
  }
  return out;
}

function searchSingleFileDirect(
  absPath: string,
  relPath: string,
  pattern: string,
  isRegex: boolean,
  caseSensitive = false,
  maxHits = 25,
): string[] {
  const isSql = relPath.toLowerCase().endsWith('.sql');
  let re: RegExp;
  try {
    re = isRegex
      ? new RegExp(pattern, caseSensitive ? '' : 'i')
      : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i');
  } catch {
    return [];
  }
  const raw = fs.readFileSync(absPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const hits: string[] = [];
  for (let i = 0; i < lines.length && hits.length < maxHits; i++) {
    const ln = lines[i]!;
    if (isSql && ln.length > 2048 && /^\s*(?:INSERT|REPLACE)\s+/i.test(ln)) continue;
    if (re.test(ln)) {
      hits.push(`  ${i + 1}: ${ln.slice(0, 180)}`);
    }
  }
  return hits;
}

function globPathSegments(baseDir: string, cwd: string, pattern: string, includeGenerated = false, maxFiles = 40): string[] {
  const clean = pattern.replace(/^\*\*\/|\/\*\*$/g, '').trim();
  const re = new RegExp(
    clean.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.'),
    'i',
  );
  const out: string[] = [];
  let visited = 0;
  const walk = (dir: string, depth: number): void => {
    if (out.length >= maxFiles || visited > 2500 || depth > 8) return;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      if (out.length >= maxFiles || visited > 2500) return;
      visited++;
      if (ent.isDirectory()) {
        if (DEFAULT_IGNORE_DIRS.has(ent.name)) continue;
        walk(path.join(dir, ent.name), depth + 1);
      } else if (ent.isFile()) {
        const full = path.join(dir, ent.name);
        const rel = path.relative(cwd, full).replaceAll('\\', '/');
        if (isSecretEnvFile(rel)) continue;
        if (!includeGenerated && BINARY_MEDIA_RE.test(rel)) continue;
        if (re.test(rel)) out.push(rel);
      }
    }
  };
  walk(baseDir, 0);
  return out.sort();
}

export async function runBatchSearchTool(
  input: BesraBatchSearchInput,
  opts?: { defaultCwd?: string; env?: NodeJS.ProcessEnv; allowNativeBinary?: boolean },
): Promise<{ text: string; isError: boolean }> {
  const allowNativeBinary = resolveAllowNativeBinary(opts?.allowNativeBinary, opts?.env);
  const rawInputCwd = input.cwd ?? opts?.defaultCwd ?? process.cwd();
  const cwd = normalizeRepoRoot(rawInputCwd);
  const includeGenerated = Boolean(input.includeGenerated);
  const rawList = Array.isArray(input.queries) ? input.queries : [];
  if (rawList.length > 20) {
    return {
      text: "Invalid argument: 'queries' supports at most 20 queries per call.",
      isError: true,
    };
  }
  const requestedChars =
    typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 256
      ? Math.min(Math.trunc(input.maxBytes), TOOL_HARD_MAX_BYTES)
      : input.maxChars;
  // Default cap stays <= 9,200 B so host IDEs keep search output inline instead of spilling to a temp file.
  const INLINE_SAFE_DEFAULT_BYTES = 9_200;
  const hardBudget = Math.min(requestedChars ?? INLINE_SAFE_DEFAULT_BYTES, TOOL_HARD_MAX_BYTES);

  // Partition packet/graph queries (packet, definition_of, callers_of, callees_of, writers_of, readers_of)
  // vs standard rg/glob/git queries while preserving caller query order.
  const packetResults = new Map<number, string>();
  const packetTasks: Array<{ idx: number; opts: Parameters<typeof runPacketStyleQuery>[0] }> = [];
  const rgIndices: number[] = [];
  const deps = {
    DEFAULT_RG_EXCLUDE_GLOB,
    BINARY_MEDIA_RE,
    classifyPathRank,
    extractLinePath,
  };

  for (let i = 0; i < rawList.length; i++) {
    const rawQ = rawList[i] as BesraQueryInput | undefined;
    if (!rawQ || typeof rawQ !== 'object') {
      rgIndices.push(i);
      continue;
    }
    let q: BesraQueryInput = rawQ;
    if (
      (!q.type || (typeof q.type === 'string' && !q.type.trim())) &&
      typeof q.kind === 'string' &&
      PROMOTABLE_QUERY_TYPES.has(q.kind.trim().toLowerCase())
    ) {
      const { kind: promotedKind, ...rest } = q;
      q = { ...rest, type: promotedKind.trim().toLowerCase() as BesraQueryType };
      rawList[i] = q;
    }
    const rawT = typeof q.type === 'string' ? q.type.toLowerCase() : '';
    const effectiveType = input.packet && (rawT === 'text' || rawT === 'regex' || rawT === 'rg' || !rawT)
      ? 'packet'
      : rawT;
    if (PACKET_QUERY_TYPES.has(effectiveType)) {
      const siblingReserve = Math.max(0, rawList.length - 1) * 900;
      const defaultPktBudget =
        effectiveType === 'refactor_plan'
          ? Math.max(5600, Math.min(8800, hardBudget - Math.max(0, rawList.length - 1) * 800))
          : effectiveType === 'packet'
            ? Math.max(2400, Math.min(5600, hardBudget - siblingReserve))
            : Math.max(1200, Math.floor(hardBudget / Math.max(1, rawList.length)));
      const qBudget =
        typeof q.maxBytes === 'number' && Number.isFinite(q.maxBytes) && q.maxBytes >= 512
          ? Math.min(Math.trunc(q.maxBytes), hardBudget)
          : defaultPktBudget;
      packetTasks.push({
        idx: i,
        opts: {
          queryIndex: i + 1,
          type: effectiveType as PacketQueryType,
          pattern: String(q.pattern ?? ''),
          queryPath: typeof q.path === 'string' ? q.path : undefined,
          glob: typeof q.glob === 'string' ? q.glob : undefined,
          cwd,
          rawCwd: rawInputCwd,
          includeGenerated,
          kind: q.kind,
          contextLines: typeof q.contextLines === 'number' ? q.contextLines : undefined,
          maxMatches: typeof q.maxMatches === 'number' ? q.maxMatches : typeof q.maxResults === 'number' ? q.maxResults : undefined,
          budgetBytes: qBudget,
          allowNativeBinary,
          deps,
          env: opts?.env,
        },
      });
    } else {
      rgIndices.push(i);
    }
  }

  const runPacketTasksPromise = (async (): Promise<void> => {
    if (packetTasks.length === 0) return;
    const sharedStore = openRepoStore(cwd, { env: opts?.env });
    await ensureRepoSynced(cwd, { store: sharedStore, env: opts?.env });
    const renderedList = await Promise.all(
      packetTasks.map((t) => runPacketStyleQuery({ ...t.opts, store: sharedStore, skipSync: true })),
    );
    for (let k = 0; k < packetTasks.length; k++) {
      packetResults.set(packetTasks[k]!.idx, renderedList[k]!);
    }
  })();

  if (rgIndices.length === 0) {
    await runPacketTasksPromise;
    const ordered = rawList.map((_, i) => packetResults.get(i) ?? '').filter(Boolean);
    return {
      text: enforceByteBudget(ordered.join('\n\n'), hardBudget),
      isError: false,
    };
  }

  const rgRawList = rgIndices.map((i) => rawList[i]!);
  const origPatterns = rgRawList.map((q) => (q && typeof q === 'object' && typeof q.pattern === 'string' ? q.pattern : ''));

  const bareGitTerms = new Map<number, string>();
  const normalizedList = rgRawList.map((q, idx) => {
    if (!q || typeof q !== 'object') return q as unknown as SearchQuery;
    const qRec = q as { type?: string; pattern?: string; glob?: string; path?: string; maxResults?: number; maxMatches?: number };
    const rawType = typeof qRec.type === 'string' ? qRec.type.toLowerCase() : qRec.type;
    const nextType = rawType === 'rg' || rawType === 'grep' || rawType === 'ripgrep' ? ('regex' as const) : (q.type as SearchQuery['type']);
    const { maxMatches, ...restQ } = q;
    const nextQ = {
      ...restQ,
      type: nextType,
      maxResults: qRec.maxResults ?? maxMatches,
    } as SearchQuery;
    const rawPat = typeof qRec.pattern === 'string' ? qRec.pattern.trim() : '';
    const rawGlob = typeof qRec.glob === 'string' ? qRec.glob.trim() : '';
    const isPlaceholderPat =
      !rawPat ||
      rawPat === '*' ||
      rawPat === '**/*' ||
      (!rawPat.includes('*') && !rawPat.includes('?') && rawGlob.includes('*') && rawGlob.toLowerCase().includes(rawPat.toLowerCase()));
    const withPattern =
      nextQ.type === 'glob' && isPlaceholderPat && rawGlob && rawGlob !== '*' && rawGlob !== '**/*'
        ? { ...nextQ, pattern: rawGlob, glob: undefined }
        : nextQ;
    if (withPattern.type === 'git' && rawPat && !rawPat.startsWith('-') && !/&&|\|\||[;|]/.test(rawPat)) {
      const tokens = rawPat.split(/\s+/);
      const firstTok = (tokens[0] === 'git' ? tokens[1] : tokens[0])?.toLowerCase() ?? '';
      if (firstTok && !READONLY_GIT_SUBCOMMANDS.has(firstTok) && !MUTATING_GIT_SUBCOMMANDS.has(firstTok)) {
        bareGitTerms.set(idx, rawPat);
        const quotedTerm = rawPat.includes(' ') ? `"${rawPat.replaceAll('"', '\\"')}"` : rawPat;
        return { ...withPattern, pattern: `log -n 15 --date=short --format="%h %ad %s" -i --grep=${quotedTerm}` };
      }
    }
    return withPattern.type === 'glob' && withPattern.caseSensitive === undefined
      ? { ...withPattern, caseSensitive: false }
      : withPattern;
  });

  const batchLen = normalizedList.length || 1;
  const defaultBatchMaxResults = batchLen >= 2 ? Math.max(16, Math.floor(64 / batchLen)) : undefined;
  const targetMaxPerQuery = normalizedList.map((q) =>
    q && typeof q === 'object' && typeof q.maxResults === 'number'
      ? Math.max(1, Math.trunc(q.maxResults))
      : defaultBatchMaxResults ?? 48,
  );

  const safeQueries = normalizedList.map((normalizedQ, idx) => {
    if (!normalizedQ || typeof normalizedQ !== 'object') return normalizedQ;
    const explicitPbData = typeof normalizedQ.path === 'string' && /(?:^|[\\/])pb_data(?:$|[\\/])/i.test(normalizedQ.path);
    if (explicitPbData || normalizedQ.type === 'git') return normalizedQ;
    const withCiPattern =
      normalizedQ.type === 'glob' && normalizedQ.caseSensitive !== true && typeof normalizedQ.pattern === 'string'
        ? { ...normalizedQ, pattern: toCaseInsensitiveGlob(normalizedQ.pattern) }
        : normalizedQ;
    const isContent =
      (withCiPattern.type === 'text' || withCiPattern.type === 'regex') &&
      withCiPattern.outputMode !== 'count' &&
      withCiPattern.outputMode !== 'files_with_matches';
    // Over-fetch candidates slightly on multi-file content queries so serve paths outrank bench/test hits before slicing.
    const desiredMax = targetMaxPerQuery[idx] ?? 24;
    const hasExplicitGlobMax = typeof normalizedQ.maxResults === 'number';
    const fetchMax = isContent
      ? batchLen >= 3
        ? Math.min(48, Math.max(28, desiredMax * 2))
        : Math.min(80, Math.max(48, desiredMax * 3))
      : withCiPattern.type === 'glob'
        ? hasExplicitGlobMax
          ? withCiPattern.maxResults
          : 40
        : withCiPattern.maxResults ?? defaultBatchMaxResults;
    const withCap =
      fetchMax !== undefined &&
      withCiPattern.outputMode !== 'count' &&
      withCiPattern.outputMode !== 'files_with_matches'
        ? { ...withCiPattern, maxResults: fetchMax }
        : withCiPattern;
    if (!withCap.glob) {
      return { ...withCap, glob: includeGenerated ? '!{.env,.env.local}' : DEFAULT_RG_EXCLUDE_GLOB };
    }
    return withCap;
  });

  // Allow headroom during internal fetch before Besra trims & ranks down to TOOL_HARD_MAX_BYTES.
  const fetchInput: BatchSearchInput = {
    ...input,
    cwd,
    queries: safeQueries,
    maxChars: Math.max(requestedChars ?? TOOL_HARD_MAX_BYTES, TOOL_HARD_MAX_BYTES * 2),
  };

  const [res] = await Promise.all([
    runBatchSearch(fetchInput, allowNativeBinary ? undefined : { forceNodeFallback: true }),
    runPacketTasksPromise,
  ]);
  let rawText = res.text;

  // Fallback 1, 2 & 3: explicit .gitignored single-file searches (non-secret),
  // directory-segment glob matches, and bare-term git path/pickaxe fallback.
  if (Array.isArray(normalizedList)) {
    const sections = rawText.split(/(?=^## Query \d+ )/m);
    const updated = await Promise.all(sections.map(async (sec) => {
      const m = /^## Query (\d+) /.exec(sec);
      if (!m) return sec;
      const qIdx = Number(m[1]) - 1;
      const q = normalizedList[qIdx] as { type?: string; pattern?: string; path?: string; caseSensitive?: boolean } | undefined;
      if (!q || !q.pattern) return sec;

      const bareTerm = bareGitTerms.get(qIdx);
      if (q.type === 'git' && bareTerm && !sec.includes('ERROR:')) {
        const body = sec.split('\n').slice(1).join('\n').trim();
        if (!body || body === '(empty output)' || body === '(no output)' || body === '(no matches)') {
          const absCandidate = path.resolve(cwd, bareTerm);
          const relCandidate = path.relative(cwd, absCandidate).replaceAll('\\', '/');
          const isInsideSafeFile =
            relCandidate &&
            !relCandidate.startsWith('..') &&
            !isSecretEnvFile(relCandidate) &&
            fs.existsSync(absCandidate) &&
            (() => {
              try { return fs.statSync(absCandidate).isFile(); } catch { return false; }
            })();
          let fallbackPat: string | null = null;
          if (isInsideSafeFile) {
            const quotedFile = relCandidate.includes(' ') ? `"${relCandidate.replaceAll('"', '\\"')}"` : relCandidate;
            fallbackPat = `log -n 10 --date=short --format="%h %ad %s" -- ${quotedFile}`;
          } else if (!bareTerm.includes(' ') && bareTerm.length >= 3) {
            fallbackPat = `log -n 10 --date=short --format="%h %ad %s" -S ${bareTerm}`;
          }
          if (fallbackPat) {
            try {
              const fbRes = await runBatchSearch(
                { cwd, queries: [{ type: 'git', pattern: fallbackPat }], maxChars: 4096 },
                allowNativeBinary ? undefined : { forceNodeFallback: true },
              );
              const fbLines = fbRes.text.split('\n').slice(1).join('\n').trim();
              if (fbLines && fbLines !== '(empty output)' && fbLines !== '(no output)' && fbLines !== '(no matches)' && !fbLines.includes('ERROR:')) {
                return `## Query ${m[1]} [git] ${fallbackPat}\n${fbLines}\n\n`;
              }
            } catch {
              // ignore fallback error
            }
          }
        }
      }

      if ((q.type === 'text' || q.type === 'regex' || q.type === 'rg') && q.path && sec.includes('(no matches)')) {
        const rel = q.path.replaceAll('\\', '/');
        if (!isSecretEnvFile(rel)) {
          const abs = path.isAbsolute(q.path) ? q.path : path.resolve(cwd, q.path);
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
            const hits = searchSingleFileDirect(abs, rel, q.pattern, q.type !== 'text', Boolean(q.caseSensitive));
            if (hits.length > 0) {
              const header = sec.split('\n')[0]!;
              return `${header}\n${rel}\n${hits.join('\n')}\n\n`;
            }
          }
        }
      }

      if (q.type === 'glob' && !q.pattern.includes('/') && sec.includes('(no files matched)')) {
        const targetDir = q.path ? (path.isAbsolute(q.path) ? q.path : path.resolve(cwd, q.path)) : cwd;
        if (fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory()) {
          const matched = globPathSegments(targetDir, cwd, q.pattern, includeGenerated);
          if (matched.length > 0) {
            const header = sec.split('\n')[0]!;
            return `${header}\n${matched.join('\n')}\n\n`;
          }
        }
      }

      return sec;
    }));
    rawText = updated.join('');
  }

  const anyExplicitPb =
    Array.isArray(input.queries) &&
    input.queries.some((q) => q && typeof q.path === 'string' && /(?:^|[\\/])pb_data(?:$|[\\/])/i.test(q.path));

  const outLines: string[] = [];
  const skippedGeneratedFiles = new Set<string>();
  const pathExistsCache = new Map<string, boolean>();
  const genSkipCache = new Map<string, boolean>();
  const isSkippedGenCached = (rel: string): boolean => {
    let hit = genSkipCache.get(rel);
    if (hit === undefined) {
      hit = isGeneratedOrMinifiedFile(path.join(cwd, rel), rel).skip || BINARY_MEDIA_RE.test(rel);
      genSkipCache.set(rel, hit);
    }
    return hit;
  };
  let currentFileHeader: string | null = null;
  let skipCurrentBlock = false;

  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();

    // Strip upstream agy-fast spill/tip footer lines that leak noise into Besra's ranked output.
    if (/^\.\.\.\s*\[(?:tip:\s*for broad scans|Full output saved:)/i.test(trimmed)) {
      continue;
    }

    // Always block secret .env / .env.local lines (never leak secrets).
    const secretHit = isSecretEnvFile(trimmed.split(':')[0] ?? '') || /(?:^|[\s"'\\/])\.env(?:\.(?!example\b|sample\b|template\b)[a-z0-9_-]+)?(?::|\s|$)/i.test(trimmed);
    if (secretHit && !/(?:\.env\.example|\.env\.sample|\.env\.template)\b/i.test(trimmed)) {
      continue;
    }

    if (!anyExplicitPb && /(?:^|[\s"'\\/])pb_data[\\/]/.test(line)) {
      continue;
    }

    // Detect ripgrep-style file header line (unindented relative path with no line-content colon).
    if (
      !includeGenerated &&
      trimmed &&
      !trimmed.startsWith('##') &&
      !trimmed.startsWith('(') &&
      !line.startsWith(' ') &&
      !line.startsWith('\t')
    ) {
      const candidate = extractLinePath(trimmed, cwd, pathExistsCache);
      if (candidate) {
        if (isSkippedGenCached(candidate)) {
          skippedGeneratedFiles.add(candidate);
          // For `content` mode blocks (file header followed by indented lines), suppress block too.
          if (!trimmed.includes(':') || /^\S+:\d+$/.test(trimmed)) {
            currentFileHeader = candidate;
            skipCurrentBlock = true;
          }
          continue;
        }
        currentFileHeader = candidate;
        skipCurrentBlock = false;
      }
    } else if (skipCurrentBlock && currentFileHeader && (line.startsWith(' ') || line.startsWith('\t'))) {
      continue;
    } else if (!trimmed) {
      skipCurrentBlock = false;
      currentFileHeader = null;
    }

    outLines.push(line);
  }

  // Restore original glob patterns in headers and rank/trim content queries + attach exact hidden-file counts.
  const finalSections = outLines.join('\n').split(/(?=^## Query \d+ )/m);
  const perQueryCapBytes = Math.max(1200, Math.floor((requestedChars ?? TOOL_HARD_MAX_BYTES) / Math.max(1, batchLen)));
  const reranked: string[] = [];
  const starvedGit: Array<{ pos: number; qIdx: number; origQ: SearchQuery; bytes: number; pattern: string }> = [];
  const gitMetaByPos = new Map<number, { qIdx: number; pattern: string }>();

  for (const sec of finalSections) {
    const qm = /^## Query (\d+) \[([^\]]+)\] (.+?)$/m.exec(sec);
    if (!qm) {
      if (sec) reranked.push(sec);
      continue;
    }
    const qIdx = Number(qm[1]) - 1;
    const qKind = qm[2]!;
    const origQ = normalizedList[qIdx];
    const safeQ = safeQueries[qIdx];
    const lines = sec.split('\n');
    let header = lines[0]!;
    const origNum = rgIndices[qIdx] !== undefined ? rgIndices[qIdx]! + 1 : Number(qm[1]);
    if (qKind === 'glob' && origPatterns[qIdx]) {
      const inSuffix = /\s+(\(in [^)]+\))$/.exec(header)?.[1];
      header = `## Query ${origNum} [glob] ${origPatterns[qIdx]}${inSuffix ? ` ${inSuffix}` : ''}`;
    } else if (origNum !== Number(qm[1])) {
      header = header.replace(/^## Query \d+ /, `## Query ${origNum} `);
    }

    const isContent =
      (qKind === 'text' || qKind === 'regex') &&
      origQ?.outputMode !== 'count' &&
      origQ?.outputMode !== 'files_with_matches';
    const bodyLines = lines.slice(1);
    if (!isContent || sec.includes('(no matches)') || sec.includes('ERROR:')) {
      const passthrough = [header, ...bodyLines].join('\n');
      const pos = reranked.length;
      if (qKind === 'git' && origQ) {
        const pat = origPatterns[qIdx] ?? origQ.pattern ?? '';
        gitMetaByPos.set(pos, { qIdx, pattern: pat });
        if (GIT_TRUNC_RE.test(passthrough)) {
          starvedGit.push({ pos, qIdx, origQ, bytes: utf8Bytes(passthrough), pattern: pat });
        }
      }
      if (rgIndices[qIdx] !== undefined) packetResults.set(rgIndices[qIdx]!, passthrough.trimEnd());
      reranked.push(passthrough);
      continue;
    }

    const { blocks, sawTruncated } = parseQueryFileBlocks(bodyLines, cwd, pathExistsCache);
    if (blocks.length === 0) {
      const passthrough = [header, ...bodyLines].join('\n');
      if (rgIndices[qIdx] !== undefined) packetResults.set(rgIndices[qIdx]!, passthrough.trimEnd());
      reranked.push(passthrough);
      continue;
    }

    // Stratified budget: primary (code/bench/test) keeps the existing rank+cap ordering so
    // code-first workflows never regress; docs get a reserved, non-starved bucket (top-N files
    // x maxLines) and compete only against each other — fixing rank-3 doc starvation.
    const qTokens = queryTokens(origPatterns[qIdx] ?? '');
    const docBlocks = blocks.filter((b) => isDocPath(b.relPath));
    const codeBlocks = blocks.filter((b) => !isDocPath(b.relPath));
    const docByPath = new Map<string, ParsedFileBlock>();
    for (const blk of docBlocks) {
      docByPath.set(blk.relPath.replaceAll('\\', '/'), blk);
    }
    const codeByPath = new Map<string, ParsedFileBlock>();
    for (const blk of codeBlocks) {
      codeByPath.set(blk.relPath.replaceAll('\\', '/'), blk);
    }

    const hiddenCounts = new Map<string, number>();
    const countFullMap = new Map<string, number>();

    // If ripgrep itself hit the fetch cap, run `count` BEFORE slicing so rank-0 active code
    // and reserved docs cannot be starved behind alphabetically earlier legacy/tools hits.
    if (sawTruncated && safeQ && (safeQ.type === 'text' || safeQ.type === 'regex')) {
      try {
        const countRes = await runBatchSearch(
          {
            cwd,
            queries: [{ ...safeQ, outputMode: 'count', maxResults: 200 }],
            maxChars: 8192,
          },
          allowNativeBinary ? undefined : { forceNodeFallback: true },
        );
        const missedDocCandidates: Array<{ relPath: string; count: number }> = [];
        const missedCodeCandidates: Array<{ relPath: string; count: number }> = [];
        for (const cl of countRes.text.split('\n')) {
          const trimmed = cl.trim();
          if (!trimmed || trimmed.startsWith('##') || trimmed.startsWith('...') || trimmed.startsWith('[')) continue;
          const cm = /^(.+?):\s*(\d+)(?:\s+matching\s+lines?)?$/i.exec(trimmed);
          if (!cm?.[1] || !cm[2]) continue;
          const rel = cm[1].replaceAll('\\', '/');
          if (isSecretEnvFile(rel)) continue;
          if (!anyExplicitPb && /(?:^|[\\/])pb_data[\\/]/.test(rel)) continue;
          if (!includeGenerated && isSkippedGenCached(rel)) {
            continue;
          }
          const fullCnt = Number.parseInt(cm[2], 10);
          if (isDocPath(rel)) {
            const existing = docByPath.get(rel);
            if (existing) {
              existing.omittedInBlock = Math.max(existing.omittedInBlock, fullCnt - existing.matchLines.length);
            } else {
              missedDocCandidates.push({ relPath: rel, count: fullCnt });
            }
            continue;
          }
          countFullMap.set(rel, fullCnt);
          if (classifyPathRank(rel) === 0 && !codeByPath.has(rel)) {
            missedCodeCandidates.push({ relPath: rel, count: fullCnt });
          }
        }
        const rawPattern = origQ?.pattern ?? origPatterns[qIdx] ?? '';
        const isRegexQ = origQ?.type !== 'text';
        const caseSensQ = Boolean(origQ?.caseSensitive);
        if (missedCodeCandidates.length > 0) {
          missedCodeCandidates.sort((a, b) => b.count - a.count || a.relPath.localeCompare(b.relPath));
          const CODE_BACKFILL_CAP = 6;
          for (let i = 0; i < Math.min(missedCodeCandidates.length, CODE_BACKFILL_CAP); i++) {
            const cand = missedCodeCandidates[i]!;
            const hits = scanDocFileMatches(path.join(cwd, cand.relPath), rawPattern, isRegexQ, caseSensQ, 10, false);
            if (hits.length > 0) {
              const blk: ParsedFileBlock = {
                relPath: cand.relPath,
                headerLine: cand.relPath,
                matchLines: hits.map((h) => `  ${h.line}: ${h.text}`),
                omittedInBlock: Math.max(0, cand.count - hits.length),
              };
              codeBlocks.push(blk);
              codeByPath.set(cand.relPath, blk);
            }
          }
        }
        if (missedDocCandidates.length > 0) {
          missedDocCandidates.sort(
            (a, b) => scoreDocPath(b.relPath, b.count, qTokens) - scoreDocPath(a.relPath, a.count, qTokens) || a.relPath.localeCompare(b.relPath),
          );
          const BACKFILL_CAP = 8;
          for (let i = 0; i < missedDocCandidates.length; i++) {
            const cand = missedDocCandidates[i]!;
            if (i < BACKFILL_CAP) {
              const hits = scanDocFileMatches(path.join(cwd, cand.relPath), rawPattern, isRegexQ, caseSensQ, 10);
              if (hits.length > 0) {
                const blk: ParsedFileBlock = {
                  relPath: cand.relPath,
                  headerLine: cand.relPath,
                  matchLines: hits.map((h) => `  ${h.line}: ${h.text}`),
                  omittedInBlock: Math.max(0, cand.count - hits.length),
                };
                docBlocks.push(blk);
                docByPath.set(cand.relPath, blk);
                continue;
              }
            }
            // Any doc beyond the backfill cap (or unparseable PCRE regex) stays visible in the footer.
            hiddenCounts.set(cand.relPath, cand.count);
          }
        }
      } catch {
        // ignore secondary count failure
      }
    }

    const isDocsOnlyQuery = codeBlocks.length === 0 && docBlocks.length > 0;
    const primaryBlocks = isDocsOnlyQuery ? docBlocks : codeBlocks;
    const bucketDocBlocks = isDocsOnlyQuery ? [] : docBlocks;

    const rankedBlocks = primaryBlocks
      .map((b, i) => ({ b, i, rank: classifyPathRank(b.relPath) }))
      .sort((a, b) => a.rank - b.rank || a.i - b.i)
      .map((x) => x.b);

    const targetMax = targetMaxPerQuery[qIdx] ?? 24;
    const hasExplicitMax = typeof origQ?.maxResults === 'number';
    const isSingleFileTarget = Boolean(
      origQ?.path &&
        (() => {
          try {
            return fs.statSync(path.resolve(cwd, origQ.path)).isFile();
          } catch {
            return false;
          }
        })(),
    );
    const maxPerFile =
      isSingleFileTarget || rankedBlocks.length <= 1
        ? Number.MAX_SAFE_INTEGER
        : !hasExplicitMax
          ? Math.max(3, Math.ceil(targetMax / Math.min(rankedBlocks.length, 8)))
          : rankedBlocks.length >= 3
            ? Math.max(4, Math.ceil(targetMax / Math.min(rankedBlocks.length, 6)))
            : Number.MAX_SAFE_INTEGER;
    const clipLineLen = rankedBlocks.length >= 6 ? 140 : 220;

    const kept: string[] = [];
    const shownCounts = new Map<string, number>();
    let totalShown = 0;

    for (const blk of rankedBlocks) {
      const avail = targetMax - totalShown;
      const takeLimit = avail <= 0 ? 0 : Math.min(blk.matchLines.length, avail, maxPerFile);
      if (takeLimit > 0) {
        const slice = blk.matchLines
          .slice(0, takeLimit)
          .map((ln) => (ln.length > clipLineLen ? `${ln.slice(0, clipLineLen - 3)}...` : ln));
        kept.push(blk.headerLine, ...slice);
        totalShown += takeLimit;
        shownCounts.set(blk.relPath, takeLimit);
        const rem = blk.matchLines.length - takeLimit + blk.omittedInBlock;
        if (rem > 0) hiddenCounts.set(blk.relPath, (hiddenCounts.get(blk.relPath) ?? 0) + rem);
      } else {
        const rem = blk.matchLines.length + blk.omittedInBlock;
        if (rem > 0) hiddenCounts.set(blk.relPath, (hiddenCounts.get(blk.relPath) ?? 0) + rem);
      }
    }

    for (const [rel, fullCnt] of countFullMap.entries()) {
      const alreadyShown = shownCounts.get(rel) ?? 0;
      if (fullCnt > alreadyShown) {
        hiddenCounts.set(rel, fullCnt - alreadyShown);
      }
    }

    // Reserved docs bucket — rendered after the code hits, before the hidden footer.
    const docBucket = allocateDocsBucket(bucketDocBlocks, qTokens, 3, 2);
    const docsLines = renderDocsBlock(docBucket.slots, docBucket.rolledFiles, docBucket.rolledLines, docBucket.rolledFileSummaries);
    const docShownLines = docBucket.slots.reduce((sum, s) => sum + s.lines.length, 0);
    const totalShownAll = totalShown + docShownLines;

    const totalHidden = [...hiddenCounts.values()].reduce((a, b) => a + b, 0);
    const outSectionLines = [header, ...kept, ...docsLines];
    if (totalHidden > 0 || sawTruncated) {
      const hiddenFooter = summarizeHiddenDistribution(totalShownAll, hiddenCounts, classifyPathRank);
      const bytesNow = Buffer.byteLength(outSectionLines.join('\n'), 'utf8');
      outSectionLines.push(
        hiddenFooter
          ? hiddenFooter.replace('... [', `... [${bytesNow} B / ${perQueryCapBytes} B; `)
          : `... [truncated at ${totalShownAll} matches (${bytesNow} B / ${perQueryCapBytes} B cap)]`,
      );
    }
    const outSec = `${outSectionLines.join('\n')}\n`;
    if (rgIndices[qIdx] !== undefined) packetResults.set(rgIndices[qIdx]!, outSec.trimEnd());
    reranked.push(outSec);
  }

  // Water-fill spare batch budget into a starved git diff/show/log query (never historical full-file dumps).
  if (batchLen >= 2 && starvedGit.length > 0) {
    const pick = starvedGit.find((g) => !isHistoricalFileDump(g.pattern));
    if (pick) {
      const rgSet = new Set(rgIndices);
      let otherBytes = 0;
      for (let p = 0; p < reranked.length; p++) {
        if (p !== pick.pos) otherBytes += utf8Bytes(reranked[p]!);
      }
      for (const [k, v] of packetResults.entries()) {
        if (!rgSet.has(k)) otherBytes += utf8Bytes(v);
      }
      const spareBudget = hardBudget - otherBytes - 250;
      if (spareBudget >= 2_000 && pick.bytes < Math.min(spareBudget - 600, 5_500)) {
        try {
          const retryChars = Math.min(spareBudget, hardBudget - 250);
          const retryRes = await runBatchSearch(
            { cwd, queries: [pick.origQ], maxChars: retryChars },
            allowNativeBinary ? undefined : { forceNodeFallback: true },
          );
          const retryHeader = reranked[pick.pos]!.split('\n')[0]!;
          const retryBody = retryRes.text.split('\n').slice(1).join('\n');
          const retrySec = `${retryHeader}\n${retryBody}`;
          if (utf8Bytes(retrySec) > pick.bytes) {
            reranked[pick.pos] = retrySec;
            if (rgIndices[pick.qIdx] !== undefined) {
              packetResults.set(rgIndices[pick.qIdx]!, retrySec.trimEnd());
            }
          }
        } catch {
          // keep original clipped section
        }
      }
    }
  }

  for (const [pos, meta] of gitMetaByPos.entries()) {
    const cur = reranked[pos];
    if (cur && GIT_TRUNC_RE.test(cur)) {
      const annotated = annotateTruncatedGitSection(cur, meta.pattern, cwd, batchLen);
      reranked[pos] = annotated;
      if (rgIndices[meta.qIdx] !== undefined) {
        packetResults.set(rgIndices[meta.qIdx]!, annotated.trimEnd());
      }
    }
  }

  let finalText: string;
  if (packetResults.size > 0 && rgIndices.length < rawList.length) {
    // Reassemble mixed packet + rg results in caller order.
    let rgCursor = 0;
    const merged: string[] = [];
    for (let i = 0; i < rawList.length; i++) {
      if (packetResults.has(i)) {
        merged.push(packetResults.get(i)!);
      } else if (reranked[rgCursor]) {
        merged.push(reranked[rgCursor]!.trimEnd());
        rgCursor++;
      }
    }
    finalText = merged.join('\n\n');
  } else {
    finalText = reranked.join('\n').trimEnd();
  }
  if (!includeGenerated && skippedGeneratedFiles.size > 0) {
    finalText += `\n[skipped ${skippedGeneratedFiles.size} generated/lock file${skippedGeneratedFiles.size === 1 ? '' : 's'}; pass includeGenerated: true to search]`;
  }

  return {
    text: enforceByteBudget(finalText, hardBudget),
    isError: res.isError,
  };
}
