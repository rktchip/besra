import * as fs from 'node:fs';

/**
 * Stratified result ranking for content (text/regex) searches.
 *
 * Root cause this solves: rank-0 code and rank-3 docs drew from one flat per-query
 * cap, so docs were starved to zero whenever code matches were plentiful — even when a
 * doc was the decisive answer. Code still ranks ahead of docs in a code-search tool; the
 * fix is a *reserved, non-starved* docs bucket that competes only against other docs,
 * not a doc-vs-code re-weighting (which would regress ordinary code-first queries).
 */

/** Path-type rank. Single source shared by the text (batch-search) and packet
 *  (search-packet) pathways so the two cannot drift. 0=active code, 1=secondary (bench/build/config/style/legacy), 2=test, 3=doc. */
export function classifyPathRank(relPath: string): number {
  const p = relPath.replaceAll('\\', '/').toLowerCase();
  if (/(?:^|\/)(?:docs?|changelog|adr)\/|\.md$/i.test(p)) return 3;
  if (
    /(?:^|\/)(?:tests?|__tests__|e2e|fixtures?)\/|\.(?:test|spec)\.[^.]+$/i.test(p) ||
    /(?:^|\/)(?:tools|scripts)\/(?:checks?|tests?)\//i.test(p) ||
    /(?:^|\/)test_[^/]+$/i.test(p) ||
    /_test\.[^.]+$/i.test(p)
  ) {
    return 2;
  }
  if (
    /bench/i.test(p) ||
    /(?:^|\/)(?:cmake|docker|deploy|infra|ci|\.github|legacy|tools|trash|stash|scratch)\//i.test(p) ||
    /(?:^|\/)(?:dockerfile|makefile|cmakelists\.txt|justfile|rakefile|vagrantfile)$/i.test(p) ||
    /\.(?:cmake|less|scss|sass|css|toml|ya?ml|json|ini|cfg|conf|xml|plist|properties|lock|txt|csv|svg)$/i.test(p)
  ) {
    return 1;
  }
  return 0;
}

export const DOC_RANK = 3;

export function isDocPath(relPath: string): boolean {
  return classifyPathRank(relPath) === DOC_RANK;
}

export function isMarkdownHeadingLine(rawText: string): boolean {
  return /^\s*#{1,3}\s/.test(rawText);
}

/**
 * Lowercased query tokens (>=3 chars) used for filename/heading co-occurrence.
 * Strips common regex escapes (\b, \s, \d, \w, etc.) and splits camelCase/snake_case
 * so patterns like `\bscore\b`, `score|grade`, or `calculateScore` still match `SCORING.md`.
 */
export function queryTokens(pattern: string): string[] {
  const cleaned = /[\\A-Z]/.test(pattern)
    ? pattern
        .replace(/\\(?:u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[bBdDsSwWnrtfv0QE])/g, ' ')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .toLowerCase()
    : pattern;
  return [...new Set(cleaned.split(/[^a-z0-9]+/).filter((t) => t.length >= 3))];
}

const ARCHIVE_BASE_RE = /changelog|archive|history/i;
const ARCHIVE_PATH_RE = /(?:^|\/)(?:changelog|archive|history|scratch|stash|trash)(?:\/|\.)/i;

/**
 * Fast path-and-count score for pre-ranking truncated doc candidates discovered via
 * ripgrep `count` before reading file contents.
 */
export function scoreDocPath(relPath: string, hitCount: number, tokens: string[]): number {
  const norm = relPath.replaceAll('\\', '/');
  const base = (norm.split('/').pop() ?? norm).toLowerCase();
  let score = 0;
  if (tokens.some((tok) => base.includes(tok))) score += 10;
  score += Math.min(hitCount, 5);
  if (ARCHIVE_BASE_RE.test(base) || ARCHIVE_PATH_RE.test(norm)) score -= 4;
  score -= norm.split('/').length * 0.1;
  return score;
}

/**
 * Intra-doc score — docs are ranked ONLY against other docs. Deterministic, repo-agnostic.
 * `matchTexts` are the raw matched line contents (the part after "N: ").
 */
export function scoreDoc(relPath: string, matchTexts: string[], tokens: string[]): number {
  const norm = relPath.replaceAll('\\', '/');
  const base = (norm.split('/').pop() ?? norm).toLowerCase();
  let score = 0;
  // Highest tier: a hit on a markdown heading (^#{1,3}\s), or the filename carries a query
  // token (SCORING.md / ## Scoring Parity) — signals the doc is ABOUT the topic, not passing.
  const headingHit = matchTexts.some((t) => isMarkdownHeadingLine(t));
  const filenameHit = tokens.some((tok) => base.includes(tok));
  if (headingHit || filenameHit) score += 10;
  if (headingHit && filenameHit) score += 2;
  // Distinct matching lines, capped: focused section beats a stray footnote; a 2,000-line
  // changelog cannot dominate.
  score += Math.min(matchTexts.length, 5);
  // Tie-breakers: penalize historical/auto-generated logs; prefer shallower paths.
  if (ARCHIVE_BASE_RE.test(base) || ARCHIVE_PATH_RE.test(norm)) score -= 4;
  score -= norm.split('/').length * 0.1;
  return score;
}

const MAX_BACKFILL_DOC_BYTES = 2 * 1024 * 1024;

/**
 * Lightweight direct file scan used to backfill doc files that ripgrep truncated out
 * before reaching them. Collects heading hits even if they appear later in the file,
 * capped at `maxHits` total matches.
 */
export function scanDocFileMatches(
  absPath: string,
  pattern: string,
  isRegex: boolean,
  caseSensitive = false,
  maxHits = 10,
  prioritizeHeadings = true,
): Array<{ line: number; text: string }> {
  if (!pattern || maxHits <= 0) return [];
  let re: RegExp;
  try {
    re = isRegex
      ? new RegExp(pattern, caseSensitive ? '' : 'i')
      : new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? '' : 'i');
  } catch {
    return [];
  }
  let raw: string;
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size > MAX_BACKFILL_DOC_BYTES) return [];
    raw = fs.readFileSync(absPath, 'utf8');
  } catch {
    return [];
  }
  const lines = raw.split(/\r?\n/);
  const headingHits: Array<{ line: number; text: string }> = [];
  const bodyHits: Array<{ line: number; text: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i]!;
    if (!re.test(ln)) continue;
    const hit = { line: i + 1, text: ln.slice(0, 180) };
    if (prioritizeHeadings && isMarkdownHeadingLine(ln)) {
      if (headingHits.length < maxHits) headingHits.push(hit);
      if (headingHits.length >= maxHits) break;
    } else if (bodyHits.length < maxHits) {
      bodyHits.push(hit);
      if (!prioritizeHeadings && bodyHits.length >= maxHits) break;
    }
  }
  const merged = [...headingHits, ...bodyHits.slice(0, Math.max(0, maxHits - headingHits.length))];
  return merged.sort((a, b) => a.line - b.line);
}

export interface DocSlot {
  relPath: string;
  /** The kept matched lines (already "  N: text" formatted for display). */
  lines: string[];
  /** 0-based indices into the input block's `matchLines` selected for display (ascending). */
  selectedIndices: number[];
}

export interface DocBucketResult {
  slots: DocSlot[];
  /** Doc files that did not fit the top-N (rolled to the hidden footer). */
  rolledFiles: number;
  /** Matched lines dropped from kept docs (beyond per-file cap + omitted), for the footer. */
  rolledLines: number;
  /** Rolled doc files in intra-doc score order, so the overflow line can name them. */
  rolledFileSummaries: Array<{ relPath: string; hits: number }>;
}

/**
 * Allocate the reserved docs bucket: top `maxFiles` doc files by intra-doc score, up to
 * `maxLines` matched lines each (prioritizing heading hits over body hits so the line
 * that won the slot actually surfaces). Everything past the cap rolls into the footer.
 */
export function allocateDocsBucket(
  blocks: Array<{ relPath: string; matchLines: string[]; omittedInBlock: number }>,
  tokens: string[],
  maxFiles = 3,
  maxLines = 2,
): DocBucketResult {
  const raw = (l: string) => l.replace(/^\s*\d+:\s?/, '');
  const scored = blocks
    .map((b) => {
      const rawLines = b.matchLines.map(raw);
      return { b, rawLines, score: scoreDoc(b.relPath, rawLines, tokens) };
    })
    .sort((a, b) => b.score - a.score || a.b.relPath.localeCompare(b.b.relPath));
  const slots: DocSlot[] = [];
  const rolledFileSummaries: Array<{ relPath: string; hits: number }> = [];
  let rolledFiles = 0;
  let rolledLines = 0;
  scored.forEach(({ b, rawLines }, i) => {
    if (i < maxFiles) {
      const headingIndices: number[] = [];
      const bodyIndices: number[] = [];
      for (let idx = 0; idx < rawLines.length; idx++) {
        if (isMarkdownHeadingLine(rawLines[idx]!)) headingIndices.push(idx);
        else bodyIndices.push(idx);
      }
      const selectedIndices = [...headingIndices, ...bodyIndices]
        .slice(0, maxLines)
        .sort((a, b) => a - b);
      slots.push({
        relPath: b.relPath,
        lines: selectedIndices.map((idx) => b.matchLines[idx]!),
        selectedIndices,
      });
      const extra = Math.max(0, b.matchLines.length - selectedIndices.length) + b.omittedInBlock;
      if (extra > 0) rolledLines += extra;
    } else {
      rolledFiles += 1;
      rolledLines += b.matchLines.length + b.omittedInBlock;
      rolledFileSummaries.push({ relPath: b.relPath, hits: b.matchLines.length + b.omittedInBlock });
    }
  });
  return { slots, rolledFiles, rolledLines, rolledFileSummaries };
}

/** Render the reserved docs bucket as a compact block (empty array -> no section). */
export function renderDocsBlock(
  slots: DocSlot[],
  rolledFiles: number,
  rolledLines: number,
  rolledFileSummaries: Array<{ relPath: string; hits: number }> = [],
): string[] {
  if (slots.length === 0) return [];
  const lines: string[] = ['### Docs (reserved bucket — docs ranked against docs)'];
  for (const s of slots) {
    lines.push(s.relPath);
    lines.push(...s.lines);
  }
  if (rolledFiles > 0 || rolledLines > 0) {
    const parts: string[] = [];
    if (rolledFiles > 0) {
      const named = rolledFileSummaries
        .slice(0, 5)
        .map((r) => `${r.relPath} (${r.hits})`)
        .join(', ');
      const more = rolledFileSummaries.length > 5 ? `, +${rolledFileSummaries.length - 5} more` : '';
      parts.push(`+${rolledFiles} hidden doc file(s)${named ? `: ${named}${more}` : ''}`);
    }
    if (rolledLines > 0) parts.push(`+${rolledLines} hidden doc line(s)`);
    lines.push(`... [${parts.join('; ')}]`);
  }
  return lines;
}
