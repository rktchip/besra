import * as fs from 'node:fs';
import * as path from 'node:path';
import { runBatchSearch, type BatchSearchInput } from '../adapters/agy-fast.js';
import { enforceByteBudget, TOOL_HARD_MAX_BYTES } from '../core/budget.js';
import { isGeneratedOrMinifiedFile, isSecretEnvFile, normalizeRepoRoot } from '../core/paths.js';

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
  '!{pb_data/**,.env,.env.local,.env.production,.env.development,*.min.js,*.min.css,*.bundle.js,package-lock.json,yarn.lock,pnpm-lock.yaml,composer.lock,Cargo.lock,poetry.lock,uv.lock,go.sum,Podfile.lock}';

export async function runBatchSearchTool(
  input: BesraBatchSearchInput,
  opts?: { defaultCwd?: string },
): Promise<{ text: string; isError: boolean }> {
  const cwd = normalizeRepoRoot(input.cwd ?? opts?.defaultCwd ?? process.cwd());
  const includeGenerated = Boolean(input.includeGenerated);
  const safeQueries = Array.isArray(input.queries)
    ? input.queries.map((q) => {
        if (!q || typeof q !== 'object') return q;
        // Accept `glob` as an alias for `pattern` on type:"glob" queries to avoid wasted retry turns.
        const qRec = q as { type?: string; pattern?: string; glob?: string; path?: string };
        const normalizedQ =
          qRec.type === 'glob' && (!qRec.pattern || !qRec.pattern.trim()) && typeof qRec.glob === 'string' && qRec.glob.trim()
            ? { ...q, pattern: qRec.glob, glob: undefined }
            : q;
        const explicitPbData = typeof normalizedQ.path === 'string' && /(?:^|[\\/])pb_data(?:$|[\\/])/i.test(normalizedQ.path);
        if (explicitPbData || normalizedQ.type === 'git') return normalizedQ;
        if (!normalizedQ.glob) {
          return { ...normalizedQ, glob: includeGenerated ? '!{.env,.env.local}' : DEFAULT_RG_EXCLUDE_GLOB };
        }
        return normalizedQ;
      })
    : input.queries;

  const res = await runBatchSearch({ ...input, cwd, queries: safeQueries });
  const anyExplicitPb =
    Array.isArray(input.queries) &&
    input.queries.some((q) => q && typeof q.path === 'string' && /(?:^|[\\/])pb_data(?:$|[\\/])/i.test(q.path));

  const outLines: string[] = [];
  const skippedGeneratedFiles = new Set<string>();
  let currentFileHeader: string | null = null;
  let skipCurrentBlock = false;

  for (const line of res.text.split('\n')) {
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
        if (check.skip) {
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
