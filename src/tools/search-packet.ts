import * as fs from 'node:fs';
import * as path from 'node:path';
import { runBatchSearch, type SearchQuery } from '../adapters/agy-fast.js';
import { openRepoStore, type BesraStore } from '../adapters/sqlite-store.js';
import { enforceByteBudget } from '../core/budget.js';
import { isGeneratedOrMinifiedFile } from '../core/paths.js';
import { ensureRepoSynced } from '../core/sync.js';
import { queryLinkedTests } from '../store/queries.js';

export type PacketQueryType =
  | 'packet'
  | 'definition_of'
  | 'callers_of'
  | 'callees_of'
  | 'writers_of'
  | 'readers_of';

export const PACKET_QUERY_TYPES = new Set<string>([
  'packet',
  'definition_of',
  'callers_of',
  'callees_of',
  'writers_of',
  'readers_of',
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
): Array<{ relPath: string; line: number; text: string }> {
  const hits: Array<{ relPath: string; line: number; text: string }> = [];
  let curFile: string | null = null;
  for (const rawLine of rawText.split('\n')) {
    const t = rawLine.trim();
    if (!t || t.startsWith('##') || t.startsWith('(') || t.startsWith('...')) continue;
    if (!rawLine.startsWith(' ') && !rawLine.startsWith('\t')) {
      const cand = deps.extractLinePath(t, cwd) ?? t.replace(/:\d+.*$/, '').replaceAll('\\', '/');
      if (!includeGenerated && (isGeneratedOrMinifiedFile(path.join(cwd, cand), cand).skip || deps.BINARY_MEDIA_RE.test(cand))) {
        curFile = null;
        continue;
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
): Promise<{
  kept: Array<{ relPath: string; line: number; text: string }>;
  hiddenFooter: string;
  allMatchedFiles: string[];
}> {
  const res = await runBatchSearch({
    cwd,
    queries: [{ ...rgQuery, maxResults: 90 }],
    maxChars: 24_000,
  });
  const parsed = parseRgMatchLines(res.text, cwd, deps, includeGenerated);
  const byFile = new Map<string, Array<{ relPath: string; line: number; text: string }>>();
  for (const h of parsed) {
    const list = byFile.get(h.relPath) ?? [];
    list.push(h);
    byFile.set(h.relPath, list);
  }
  const rankedFiles = [...byFile.keys()].sort(
    (a, b) => deps.classifyPathRank(a) - deps.classifyPathRank(b) || a.localeCompare(b),
  );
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

  if (res.text.includes('... [truncated')) {
    try {
      const cntRes = await runBatchSearch({
        cwd,
        queries: [{ ...rgQuery, outputMode: 'count', maxResults: 200 }],
        maxChars: 8192,
      });
      const shownPerFile = new Map<string, number>();
      for (const k of kept) shownPerFile.set(k.relPath, (shownPerFile.get(k.relPath) ?? 0) + 1);
      for (const cl of cntRes.text.split('\n')) {
        const cm = /^(.+?):(\d+)$/.exec(cl.trim());
        if (!cm?.[1] || !cm[2]) continue;
        const rel = cm[1].replaceAll('\\', '/');
        if (!includeGenerated && (isGeneratedOrMinifiedFile(path.join(cwd, rel), rel).skip || deps.BINARY_MEDIA_RE.test(rel))) {
          continue;
        }
        const total = Number.parseInt(cm[2], 10);
        const rem = total - (shownPerFile.get(rel) ?? 0);
        if (rem > 0) hiddenByFile.set(rel, rem);
      }
    } catch {
      // ignore fallback count errors
    }
  }

  const totalHidden = [...hiddenByFile.values()].reduce((a, b) => a + b, 0);
  let hiddenFooter = '';
  if (totalHidden > 0) {
    const topHidden = [...hiddenByFile.entries()]
      .sort((a, b) => deps.classifyPathRank(a[0]) - deps.classifyPathRank(b[0]) || b[1] - a[1])
      .slice(0, 6)
      .map(([f, n]) => `${f} (${n})`);
    const extra = hiddenByFile.size - topHidden.length;
    hiddenFooter = `... [${kept.length} shown; +${totalHidden} hidden across ${hiddenByFile.size} file(s): ${topHidden.join(', ')}${extra > 0 ? `, +${extra} more` : ''}]`;
  }

  return { kept, hiddenFooter, allMatchedFiles: rankedFiles };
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
  contextLines?: number;
  maxMatches?: number;
  budgetBytes: number;
  deps: PacketHelperDeps;
  env?: NodeJS.ProcessEnv;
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
    contextLines = 2,
    maxMatches = 8,
    budgetBytes,
    deps,
    env,
  } = opts;

  const store = openRepoStore(cwd, { env });
  await ensureRepoSynced(cwd, { store, env });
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
      // Fallback: scan body lines directly so CUDA/macro syntax still shows calls.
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

  if (type === 'callers_of' || type === 'writers_of' || type === 'readers_of') {
    const bare = deriveSymbolIdent(pattern).split('::').pop() ?? pattern;
    const esc = escapeRegex(bare);
    let rgPattern: string;
    if (type === 'callers_of') {
      rgPattern = `(?:\\.|->|::|\\b)${esc}(?:<[^>]*>)?\\s*(?:<<<[^>]*>>>\\s*)?\\(`;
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
      type === 'readers_of' ? maxMatches * 3 : maxMatches,
    );

    const out: string[] = [`## Query ${queryIndex} [${type}] ${pattern}${scopeSuffix}`];
    const declOrWriteRe = new RegExp(`^(?:[\\w:*&<>]+\\s+)+${esc}\\s*(?:=|;|,|\\(|\\[)|(?:->|\\.|\\b)${esc}\\s*(?:\\[[^\\]]*\\]\\s*)?=(?!=)`);
    let emitted = 0;

    for (const h of sweep.kept) {
      if (emitted >= maxMatches) break;
      const t = h.text.trim();
      if (t.startsWith('//') || t.startsWith('#') || t.startsWith('*')) continue;
      if (type === 'callers_of') {
        // Filter out function definitions/declarations themselves
        const info = findEnclosingSymbol(store, h.relPath, h.line, fileSymCache);
        if (info.sym && info.sym.name === bare && h.line === info.sym.start_line) continue;
      }
      if (type === 'readers_of' && declOrWriteRe.test(t)) continue;

      emitted++;
      const lines = getFileLines(h.relPath);
      const info = findEnclosingSymbol(store, h.relPath, h.line, fileSymCache);
      const enc = info.sym ? ` [${info.sym.fqn} L${info.sym.start_line}-${info.sym.end_line}]` : '';
      const parseFlag = info.parseError ? ' [incomplete_parse]' : '';
      out.push(`${h.relPath}:${h.line}${enc}${parseFlag}`);
      const ctxBefore = h.line >= 2 ? `  ${h.line - 1}: ${lines[h.line - 2]!}` : null;
      const hitLine = `> ${h.line}: ${lines[h.line - 1] ?? h.text}`;
      if (ctxBefore && contextLines >= 1) out.push(ctxBefore);
      out.push(hitLine);

      if (type === 'callers_of' && info.sym) {
        const args = extractCallArguments(lines[h.line - 1] ?? h.text);
        for (const a of args) {
          const prov = findLocalAssignment(lines, a, info.sym.start_line, h.line);
          if (prov) out.push(`    <- ${a.full} @ L${prov.line}: ${prov.text}`);
        }
      }
    }

    if (emitted === 0) out.push('(no matches)');
    if (sweep.hiddenFooter) out.push(sweep.hiddenFooter);
    return enforceByteBudget(out.join('\n'), budgetBytes);
  }

  // `type === 'packet'`: 1-call audit packet (ranked hits + ±context + enclosing + doc comment + provenance + callers + tests + coverage).
  const looksRegex = /[\\()[\]{}|^$+*?]/.test(pattern);
  const sweep = await runServeRankedSweep(
    cwd,
    { type: looksRegex ? 'regex' : 'text', pattern, path: queryPath, glob: baseGlob },
    deps,
    includeGenerated,
    maxMatches,
  );

  const out: string[] = [`## Audit Packet: ${pattern}${scopeSuffix}`];
  const hitFileIds: number[] = [];
  const hitSymNames: string[] = [];
  const incompleteFiles = new Set<string>();
  const ctxN = Math.max(0, Math.min(4, contextLines));
  const unresolvedArgs = new Map<string, { full: string; field: string }>();

  for (const h of sweep.kept) {
    const lines = getFileLines(h.relPath);
    const info = findEnclosingSymbol(store, h.relPath, h.line, fileSymCache);
    if (info.fileId && !hitFileIds.includes(info.fileId)) hitFileIds.push(info.fileId);
    if (info.sym && !hitSymNames.includes(info.sym.name)) hitSymNames.push(info.sym.name);
    if (info.parseError) incompleteFiles.add(h.relPath);

    const encLabel = info.sym ? ` [${info.sym.fqn} L${info.sym.start_line}-${info.sym.end_line}]` : '';
    out.push(`\n### ${h.relPath}:${h.line}${encLabel}`);

    // Attach nearest leading doc comment (either right above hit or right above enclosing symbol).
    const hitDoc = extractLeadingComment(lines, h.line, 2);
    const symDoc = hitDoc.length === 0 && info.sym ? extractLeadingComment(lines, info.sym.start_line, 2) : [];
    const docLines = hitDoc.length > 0 ? hitDoc : symDoc;
    if (docLines.length > 0) {
      out.push(`  doc: ${docLines.join(' | ')}`);
    }

    const lo = Math.max(1, h.line - ctxN);
    const hi = Math.min(lines.length, h.line + ctxN);
    for (let ln = lo; ln <= hi; ln++) {
      const marker = ln === h.line ? '>' : ' ';
      out.push(`${marker} ${ln}: ${lines[ln - 1]!}`);
    }

    // 1-hop argument/variable provenance from enclosing function body (skip parameter declaration signatures).
    const isDefSig = Boolean(info.sym && h.line === info.sym.start_line);
    const args = isDefSig ? [] : extractCallArguments(lines[h.line - 1] ?? h.text);
    const scanFrom = info.sym ? info.sym.start_line : Math.max(1, h.line - 60);
    for (const a of args) {
      const prov = findLocalAssignment(lines, a, scanFrom, h.line);
      if (prov) {
        out.push(`  <- ${a.full} @ L${prov.line}: ${prov.text}`);
      } else if (!unresolvedArgs.has(a.field)) {
        unresolvedArgs.set(a.field, a);
      }
    }
  }

  // Fallback cross-file 1-hop writer lookup for up to 2 unresolved member/field args (e.g. `w.ex_ptr`).
  if (unresolvedArgs.size > 0 && sweep.kept.length > 0) {
    const provLines: string[] = [];
    for (const [, arg] of [...unresolvedArgs.entries()].slice(0, 4)) {
      const wSweep = await runServeRankedSweep(
        cwd,
        {
          type: 'regex',
          pattern: `(?:->|\\.|\\b)${escapeRegex(arg.field)}\\s*(?:\\[[^\\]]*\\]\\s*)?=(?:[^=]|$)`,
          path: queryPath,
          glob: baseGlob,
        },
        deps,
        includeGenerated,
        4,
      );
      const nonHeaderFirst = [...wSweep.kept].sort((a, b) => {
        const ha = /\.(?:h|hpp|hh|cuh)$/i.test(a.relPath) ? 1 : 0;
        const hb = /\.(?:h|hpp|hh|cuh)$/i.test(b.relPath) ? 1 : 0;
        return ha - hb;
      });
      for (const wh of nonHeaderFirst.slice(0, 2)) {
        const wInfo = findEnclosingSymbol(store, wh.relPath, wh.line, fileSymCache);
        const wEnc = wInfo.sym ? ` [${wInfo.sym.fqn}]` : '';
        provLines.push(`- ${arg.full} <- ${wh.relPath}:${wh.line}${wEnc} :: ${wh.text.trim().slice(0, 100)}`);
      }
    }
    if (provLines.length > 0) {
      out.push('\n### Cross-File Provenance (1-hop writers)');
      out.push(...provLines);
    }
  }

  // Graph facts: matching definition + callers + callees + deterministic tests + coverage note.
  const seedIdent = deriveSymbolIdent(pattern);
  const seedSyms = seedIdent.length >= 2 ? resolveMatchingSymbols(store, seedIdent, rawCwd, cwd) : [];
  if (seedSyms.length > 0) {
    const primary = seedSyms[0]!;
    out.push(`\n### Symbol Graph: ${primary.fqn} (${primary.rel_path}:${primary.start_line}-${primary.end_line})`);
    const callers = store.db
      .prepare(
        `SELECT DISTINCT sf.rel_path, e.line FROM edges e JOIN files sf ON sf.id = e.from_file_id
         WHERE (e.to_symbol_id = ? OR e.to_fqn = ?) AND e.kind = 'calls'
         ORDER BY sf.rel_path, e.line LIMIT 6`,
      )
      .all(primary.id, primary.fqn) as Array<{ rel_path: string; line: number }>;
    if (callers.length > 0) {
      out.push(`- Graph Callers: ${callers.map((c) => `${c.rel_path}:${c.line}`).join(', ')}`);
    }
  }

  const tests = queryLinkedTests(
    store,
    hitFileIds,
    sweep.allMatchedFiles,
    [seedIdent, ...hitSymNames],
    [],
    4,
  );
  if (tests.length > 0) {
    out.push('\n### Linked Tests');
    out.push(...tests);
  }
  if (incompleteFiles.size > 0) {
    out.push(`\n[coverage note: partial/error tree-sitter parse in ${[...incompleteFiles].join(', ')}]`);
  }
  if (sweep.kept.length === 0) {
    out.push('(no matches)');
  } else if (sweep.hiddenFooter) {
    out.push(`\n${sweep.hiddenFooter}`);
  }

  return enforceByteBudget(out.join('\n'), budgetBytes);
}
