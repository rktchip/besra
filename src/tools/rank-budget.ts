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
 *  (search-packet) pathways so the two cannot drift. 0=code, 1=bench, 2=test, 3=doc. */
export function classifyPathRank(relPath: string): number {
  const p = relPath.replaceAll('\\', '/').toLowerCase();
  if (/(?:^|\/)(?:docs?|changelog|adr)\/|\.md$/i.test(p)) return 3;
  if (/(?:^|\/)(?:tests?|__tests__|e2e|fixtures?)\/|\.(?:test|spec)\.[^.]+$/i.test(p) || /(?:^|\/)test_[^/]+$/i.test(p)) return 2;
  if (/bench/i.test(p)) return 1;
  return 0;
}

export const DOC_RANK = 3;

export function isDocPath(relPath: string): boolean {
  return classifyPathRank(relPath) === DOC_RANK;
}

/** Lowercased query tokens (>=3 chars) used for filename/heading co-occurrence. */
export function queryTokens(pattern: string): string[] {
  return pattern.toLowerCase().split(/[^a-z0-9_]+/).filter((t) => t.length >= 3);
}

/**
 * Intra-doc score — docs are ranked ONLY against other docs. Deterministic, repo-agnostic.
 * `matchTexts` are the raw matched line contents (the part after "N: ").
 */
export function scoreDoc(relPath: string, matchTexts: string[], tokens: string[]): number {
  const base = (relPath.split('/').pop() ?? relPath).toLowerCase();
  let score = 0;
  // Highest tier: a hit on a markdown heading (^#{1,3}\s), or the filename carries a query
  // token (SCORING.md / ## Scoring Parity) — signals the doc is ABOUT the topic, not passing.
  const headingHit = matchTexts.some((t) => /^\s*#{1,3}\s/.test(t));
  const filenameHit = tokens.some((tok) => base.includes(tok));
  if (headingHit || filenameHit) score += 10;
  // Distinct matching lines, capped: focused section beats a stray footnote; a 2,000-line
  // changelog cannot dominate.
  score += Math.min(matchTexts.length, 5);
  // Tie-breakers: penalize historical/auto-generated logs; prefer shallower paths.
  if (/changelog|archive|history/i.test(base) || /(?:^|\/)(?:changelog|archive|history)(?:\/|\.)/i.test(relPath)) score -= 4;
  score -= relPath.split('/').length * 0.1;
  return score;
}

export interface DocSlot {
  relPath: string;
  /** The kept matched lines (already "  N: text" formatted for display). */
  lines: string[];
}

export interface DocBucketResult {
  slots: DocSlot[];
  /** Doc files that did not fit the top-N (rolled to the hidden footer). */
  rolledFiles: number;
  /** Matched lines dropped from kept docs (beyond per-file cap + omitted), for the footer. */
  rolledLines: number;
}

/**
 * Allocate the reserved docs bucket: top `maxFiles` doc files by intra-doc score, up to
 * `maxLines` matched lines each. Everything past the cap rolls into the hidden-count
 * footer. `blocks` carry relPath + pre-formatted matchLines + the omitted-in-block count.
 */
export function allocateDocsBucket(
  blocks: Array<{ relPath: string; matchLines: string[]; omittedInBlock: number }>,
  tokens: string[],
  maxFiles = 3,
  maxLines = 2,
): DocBucketResult {
  const raw = (l: string) => l.replace(/^\s*\d+:\s?/, '');
  const scored = blocks
    .map((b) => ({ b, score: scoreDoc(b.relPath, b.matchLines.map(raw), tokens) }))
    .sort((a, b) => b.score - a.score || a.b.relPath.localeCompare(b.b.relPath));
  const slots: DocSlot[] = [];
  let rolledFiles = 0;
  let rolledLines = 0;
  scored.forEach(({ b }, i) => {
    if (i < maxFiles) {
      slots.push({ relPath: b.relPath, lines: b.matchLines.slice(0, maxLines) });
      const extra = Math.max(0, b.matchLines.length - maxLines) + b.omittedInBlock;
      if (extra > 0) rolledLines += extra;
    } else {
      rolledFiles += 1;
      rolledLines += b.matchLines.length + b.omittedInBlock;
    }
  });
  return { slots, rolledFiles, rolledLines };
}

/** Render the reserved docs bucket as a compact block (empty array -> no section). */
export function renderDocsBlock(slots: DocSlot[], rolledFiles: number, rolledLines: number): string[] {
  if (slots.length === 0) return [];
  const lines: string[] = ['### Docs (reserved bucket — docs ranked against docs)'];
  for (const s of slots) {
    lines.push(s.relPath);
    lines.push(...s.lines);
  }
  if (rolledFiles > 0 || rolledLines > 0) {
    lines.push(`... [+${rolledFiles} hidden doc file(s), +${rolledLines} hidden doc line(s)]`);
  }
  return lines;
}