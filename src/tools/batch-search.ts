import * as fs from 'node:fs';
import * as path from 'node:path';
import { runBatchSearch, type BatchSearchInput } from '../adapters/agy-fast.js';
import { enforceByteBudget, TOOL_HARD_MAX_BYTES } from '../core/budget.js';
import { DEFAULT_IGNORE_DIRS, isGeneratedOrMinifiedFile, isSecretEnvFile, normalizeRepoRoot } from '../core/paths.js';

export interface BesraBatchSearchInput extends BatchSearchInput {
  includeGenerated?: boolean;
}

function extractLinePath(line: string, cwd: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('##') || trimmed.startsWith('(') || trimmed.startsWith('[')) {
    return null;
  }
  // Format 1: ripgrep content match `path:line:text` or `path:count`
  const colonMatch = /^([A-Za-z0-9_.\-/\\]+?)(?::\d+|$)/.exec(trimmed);
  if (colonMatch?.[1]) {
    const candidate = colonMatch[1].replaceAll('\\', '/');
    if (candidate.includes('/') || /\.[A-Za-z0-9]{1,10}$/.test(candidate) || /^\.env/i.test(candidate)) {
      if (fs.existsSync(path.join(cwd, candidate))) return candidate;
    }
  }
  return null;
}

const DEFAULT_RG_EXCLUDE_GLOB =
  '!{pb_data/**,.env,.env.local,.env.production,.env.development,*.min.js,*.min.css,*.bundle.js,package-lock.json,yarn.lock,pnpm-lock.yaml,composer.lock,Cargo.lock,poetry.lock,uv.lock,go.sum,Podfile.lock,*.png,*.jpg,*.jpeg,*.gif,*.ico,*.webp,*.woff,*.woff2,*.ttf,*.eot,*.pdf,*.zip,*.mp4,*.mp3}';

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
  opts?: { defaultCwd?: string },
): Promise<{ text: string; isError: boolean }> {
  const cwd = normalizeRepoRoot(input.cwd ?? opts?.defaultCwd ?? process.cwd());
  const includeGenerated = Boolean(input.includeGenerated);
  const normalizedList = Array.isArray(input.queries)
    ? input.queries.map((q) => {
        if (!q || typeof q !== 'object') return q;
        const qRec = q as { type?: string; pattern?: string; glob?: string; path?: string };
        const rawType = typeof qRec.type === 'string' ? qRec.type.toLowerCase() : qRec.type;
        const nextQ =
          rawType === 'rg' || rawType === 'grep' || rawType === 'ripgrep'
            ? { ...q, type: 'regex' as const }
            : q;
        // Accept `glob` as an alias for `pattern` on type:"glob" queries (even when models pass placeholder "*"/"**/*"
        // or a bare non-wildcard word while putting the real glob in `glob`), and default globs to case-insensitive.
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
        return withPattern.type === 'glob' && withPattern.caseSensitive === undefined
          ? { ...withPattern, caseSensitive: false }
          : withPattern;
      })
    : input.queries;

  const batchLen = Array.isArray(normalizedList) ? normalizedList.length : 1;
  const defaultBatchMaxResults = batchLen >= 2 ? Math.max(12, Math.floor(48 / batchLen)) : undefined;

  const safeQueries = Array.isArray(normalizedList)
    ? normalizedList.map((normalizedQ) => {
        if (!normalizedQ || typeof normalizedQ !== 'object') return normalizedQ;
        const explicitPbData = typeof normalizedQ.path === 'string' && /(?:^|[\\/])pb_data(?:$|[\\/])/i.test(normalizedQ.path);
        if (explicitPbData || normalizedQ.type === 'git') return normalizedQ;
        const withCiPattern =
          normalizedQ.type === 'glob' && normalizedQ.caseSensitive !== true && typeof normalizedQ.pattern === 'string'
            ? { ...normalizedQ, pattern: toCaseInsensitiveGlob(normalizedQ.pattern) }
            : normalizedQ;
        const withCap =
          defaultBatchMaxResults !== undefined &&
          withCiPattern.maxResults === undefined &&
          withCiPattern.outputMode !== 'count' &&
          withCiPattern.outputMode !== 'files_with_matches'
            ? { ...withCiPattern, maxResults: defaultBatchMaxResults }
            : withCiPattern;
        if (!withCap.glob) {
          return { ...withCap, glob: includeGenerated ? '!{.env,.env.local}' : DEFAULT_RG_EXCLUDE_GLOB };
        }
        return withCap;
      })
    : normalizedList;

  const res = await runBatchSearch({ ...input, cwd, queries: safeQueries });
  let rawText = res.text;

  // Fallback 1 & 2: explicit .gitignored single-file searches (non-secret) & directory-segment glob matches.
  if (Array.isArray(normalizedList)) {
    const sections = rawText.split(/(?=^## Query \d+ )/m);
    const updated = sections.map((sec) => {
      const m = /^## Query (\d+) /.exec(sec);
      if (!m) return sec;
      const q = normalizedList[Number(m[1]) - 1] as { type?: string; pattern?: string; path?: string; caseSensitive?: boolean } | undefined;
      if (!q || !q.pattern) return sec;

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
    });
    rawText = updated.join('');
  }

  const anyExplicitPb =
    Array.isArray(input.queries) &&
    input.queries.some((q) => q && typeof q.path === 'string' && /(?:^|[\\/])pb_data(?:$|[\\/])/i.test(q.path));

  const outLines: string[] = [];
  const skippedGeneratedFiles = new Set<string>();
  let currentFileHeader: string | null = null;
  let skipCurrentBlock = false;

  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();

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
      const candidate = extractLinePath(trimmed, cwd);
      if (candidate) {
        const check = isGeneratedOrMinifiedFile(path.join(cwd, candidate), candidate);
        if (check.skip || BINARY_MEDIA_RE.test(candidate)) {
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

  if (!includeGenerated && skippedGeneratedFiles.size > 0) {
    outLines.push(
      `[skipped ${skippedGeneratedFiles.size} generated/lock file${skippedGeneratedFiles.size === 1 ? '' : 's'}; pass includeGenerated: true to search]`,
    );
  }

  return {
    text: enforceByteBudget(outLines.join('\n'), TOOL_HARD_MAX_BYTES),
    isError: res.isError,
  };
}
