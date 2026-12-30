import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BesraStore } from '../adapters/sqlite-store.js';
import { computeRepoTreeStamp } from '../checks/engine.js';
import { createRustTestLineChecker, isLikelyTestSymbol } from '../checks/rules-default.js';
import { packCardSections, type CardSection } from '../core/budget.js';
import { queryCoChangedFiles } from '../core/cochange.js';
import { detectRepoStacks } from '../core/config.js';
import { isSecretEnvFile, resolveSafeRepoPath } from '../core/paths.js';
import { getCachedActiveProviders } from '../extractors/entities/registry.js';
import { detectSubprojects, extractRuntimeManifest, formatRuntimeManifestLines, type SubprojectInfo } from '../extractors/manifest-extractor.js';
import { normalizeEntityName, type ExtractedEntityField } from '../extractors/protocol.js';
import { queryCommunitiesAndGodNodes } from './communities.js';

export function buildSafeFtsQuery(raw: string): string | null {
  const tokens = raw
    .split(/[^A-Za-z0-9_]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 8);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(' OR ');
}

function parseFields(json: string): ExtractedEntityField[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as ExtractedEntityField[]) : [];
  } catch {
    return [];
  }
}

function formatFieldNames(fields: readonly ExtractedEntityField[], limit = 8): string {
  if (fields.length === 0) return '';
  const shown = fields.slice(0, limit).map((f) => (f.required ? f.name : `${f.name}?`));
  const extra = fields.length > limit ? `,+${fields.length - limit}` : '';
  return `[${shown.join(',')}${extra}]`;
}

export function queryCompact(store: BesraStore, repoRoot: string, maxBytes: number): string {
  const files = store.db
    .prepare('SELECT id, rel_path, lang, loc, layer, parse_error FROM files ORDER BY rel_path')
    .all() as Array<{
    id: number;
    rel_path: string;
    lang: string;
    loc: number;
    layer: string;
    parse_error: string | null;
  }>;

  const stacks = detectRepoStacks(
    repoRoot,
    files.map((f) => f.rel_path),
  );
  const routes = store.db
    .prepare(
      `SELECT f.rel_path, s.start_line, s.name, s.signature
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.kind = 'route' AND f.layer != 'test'
       ORDER BY f.rel_path, s.start_line LIMIT 16`,
    )
    .all() as Array<{ rel_path: string; start_line: number; name: string; signature: string }>;

  const hubs = store.db
    .prepare(
      `SELECT f.rel_path, COUNT(DISTINCT e.from_file_id) AS fan_in
       FROM edges e JOIN files f ON f.id = e.to_file_id
       WHERE e.kind = 'imports' AND e.from_file_id != e.to_file_id
       GROUP BY e.to_file_id
       ORDER BY fan_in DESC, f.rel_path ASC
       LIMIT 10`,
    )
    .all() as Array<{ rel_path: string; fan_in: number }>;

  const counts = store.db
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM symbols) AS sym_cnt,
        (SELECT COUNT(*) FROM edges) AS edge_cnt,
        (SELECT COUNT(*) FROM entities) AS ent_cnt,
        (SELECT COUNT(DISTINCT norm_name) FROM entities) AS ent_distinct,
        (SELECT COUNT(*) FROM symbols WHERE kind = 'ai_tool') + (SELECT COUNT(*) FROM entities WHERE source_kind = 'ai_schema') AS ai_cnt,
        (SELECT COUNT(*) FROM loop_io_sites) AS loop_io_cnt,
        (SELECT COUNT(*) FROM doc_sections WHERE status != 'deprecated') AS doc_cnt`,
    )
    .get() as {
    sym_cnt: number;
    edge_cnt: number;
    ent_cnt: number;
    ent_distinct: number;
    ai_cnt: number;
    loop_io_cnt: number;
    doc_cnt: number;
  };

  const layerMap = new Map<string, { files: number; loc: number }>();
  const langMap = new Map<string, number>();
  const parseErrByLang = new Map<string, number>();
  let parseErrors = 0;
  for (const f of files) {
    const l = layerMap.get(f.layer) ?? { files: 0, loc: 0 };
    l.files++;
    l.loc += Number(f.loc);
    layerMap.set(f.layer, l);
    langMap.set(f.lang, (langMap.get(f.lang) ?? 0) + 1);
    if (f.parse_error && !f.parse_error.startsWith('partial:')) {
      parseErrors++;
      parseErrByLang.set(f.lang, (parseErrByLang.get(f.lang) ?? 0) + 1);
    }
  }

  const relList = files.map((f) => f.rel_path);
  const activeProviders = getCachedActiveProviders(store, repoRoot, relList);
  const hasDbLayer = activeProviders.length > 0;

  const headerParts = [`${files.length} files`, `${counts.sym_cnt} syms`, `${counts.edge_cnt} edges`];
  if (hasDbLayer) {
    headerParts.push(`${counts.ent_distinct} entities`);
  }
  const header = `# Besra Map (${headerParts.join(', ')})`;

  const signalParts: string[] = [];
  if (hasDbLayer) {
    signalParts.push(`Entities: ${counts.ent_distinct} distinct (${counts.ent_cnt} defs)`);
  }
  if (counts.ai_cnt > 0) {
    signalParts.push(`AI contracts: ${counts.ai_cnt}`);
  }
  if (counts.doc_cnt > 0) {
    signalParts.push(`docs: ${counts.doc_cnt}`);
  }
  signalParts.push(`loop_io: ${counts.loop_io_cnt}`);
  const errDetail =
    parseErrors > 0
      ? ` (${[...parseErrByLang.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([l, n]) => `${l}=${n}`).join(', ')})`
      : '';
  signalParts.push(`parse_err: ${parseErrors}${errDetail}`);

  const manifestLines = formatRuntimeManifestLines(extractRuntimeManifest(repoRoot));

  const codeFiles = files.filter((f) => f.layer !== 'test' && f.layer !== 'doc' && f.lang !== 'markdown');
  const isTinyRepo = codeFiles.length > 0 && codeFiles.length <= 60 && files.length <= 80;
  let tinyFileLines: string[] = [];
  if (isTinyRepo) {
    const fileIds = codeFiles.map((f) => Number(f.id));
    const symRows = store.db
      .prepare(
        `SELECT file_id, name, kind, start_line FROM symbols
         WHERE file_id IN (${fileIds.map(() => '?').join(',')})
         ORDER BY file_id,
           CASE
             WHEN kind IN ('class', 'struct', 'interface', 'component', 'route', 'trait') THEN 0
             WHEN kind IN ('function', 'enum', 'type', 'module') THEN 1
             ELSE 2
           END,
           start_line ASC`,
      )
      .all(...fileIds) as Array<{ file_id: number; name: string; kind: string; start_line: number }>;
    const genericNames = new Set(['__init__', 'constructor', 'main']);
    const grouped = new Map<number, { primary: string[]; generic: string[]; seen: Set<string> }>();
    for (const r of symRows) {
      const fid = Number(r.file_id);
      let g = grouped.get(fid);
      if (!g) {
        g = { primary: [], generic: [], seen: new Set() };
        grouped.set(fid, g);
      }
      if (g.seen.has(r.name)) continue;
      g.seen.add(r.name);
      if (genericNames.has(r.name)) g.generic.push(r.name);
      else g.primary.push(r.name);
    }
    tinyFileLines = codeFiles.map((f) => {
      const g = grouped.get(Number(f.id));
      const syms = g ? [...g.primary, ...g.generic].slice(0, 4) : [];
      return `- ${f.rel_path} (${f.loc}L)${syms.length > 0 ? `: ${syms.join(', ')}` : ''}`;
    });
  }

  const { communities, godNodes } = isTinyRepo
    ? { communities: [], godNodes: [] }
    : queryCommunitiesAndGodNodes(store, 4, 4);
  const subsystemLines =
    communities.length >= 2
      ? communities.map((c) => `- ${c.label} (${c.fileCount}f; hub=${c.hub.split('/').pop() ?? c.hub})`)
      : [];
  const godLines = godNodes
    .filter((g) => g.bridgeScore > 0 || g.degree >= 3)
    .map((g) => `- ${g.relPath} [deg=${g.degree}, bridge=${g.bridgeScore}] (${g.clusterLabel})`);

  let subprojects: SubprojectInfo[] = [];
  try {
    const rawSub = store.getMeta('subprojects_json');
    subprojects = rawSub ? (JSON.parse(rawSub) as SubprojectInfo[]) : detectSubprojects(repoRoot);
  } catch {
    subprojects = detectSubprojects(repoRoot);
  }
  const nonRootSubs = subprojects.filter((s) => s.rootRel !== '.');
  const subprojectLine =
    nonRootSubs.length > 0
      ? `- Subprojects: ${nonRootSubs.slice(0, 6).map((s) => `${s.rootRel}(${s.kind}${s.testRunner ? `/${s.testRunner}` : ''})`).join(', ')}`
      : null;

  const sections: CardSection[] = [
    {
      heading: 'Stacks & Signals',
      priority: 1,
      minLines: 2,
      lines: [
        `- Stacks: ${stacks.join(', ') || 'none'}`,
        `- Langs: ${[...langMap.entries()].map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`,
        ...(subprojectLine ? [subprojectLine] : []),
        `- ${signalParts.join(' | ')}`,
      ],
    },
    {
      heading: 'Runtime Manifest',
      priority: 2,
      minLines: manifestLines.length > 0 ? 1 : 0,
      lines: manifestLines,
    },
    ...(isTinyRepo
      ? [
          {
            heading: 'Files & Key Symbols',
            priority: 2,
            minLines: Math.min(8, tinyFileLines.length),
            lines: tinyFileLines,
          },
        ]
      : []),
    {
      heading: 'Subsystems',
      priority: 3,
      minLines: 0,
      lines: subsystemLines,
    },
    {
      heading: 'God Nodes',
      priority: 3,
      minLines: 0,
      lines: godLines,
    },
    {
      heading: 'Layers',
      priority: 2,
      lines: [...layerMap.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([layer, info]) => `- ${layer}: ${info.files}f, ${info.loc} LOC`),
    },
    {
      heading: 'Entry Routes',
      priority: 3,
      lines: routes.map((r) => `- ${r.signature || r.name} (${r.rel_path}:${r.start_line})`),
    },
    {
      heading: 'Top Fan-In Hubs',
      priority: 4,
      lines: hubs.map((h) => `- ${h.rel_path} (in=${h.fan_in})`),
    },
  ];

  return packCardSections(header, sections, maxBytes);
}

export function queryArea(store: BesraStore, target: string, maxBytes: number): string {
  const norm = target.trim().replaceAll('\\', '/').toLowerCase();
  const files = store.db
    .prepare(
      `SELECT f.id, f.rel_path, f.lang, f.loc, f.layer,
              (SELECT COUNT(DISTINCT e.from_file_id) FROM edges e WHERE e.to_file_id = f.id AND e.kind = 'imports') AS fan_in
       FROM files f`,
    )
    .all() as Array<{
    id: number;
    rel_path: string;
    lang: string;
    loc: number;
    layer: string;
    fan_in: number;
  }>;

  const normSlug = norm.replace(/[-_]/g, '');
  const escapedNorm = norm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const boundaryRe = norm ? new RegExp(`(?:^|[/._\\-])${escapedNorm}(?:$|[/._\\-])`, 'i') : null;
  const camelShortRe =
    norm && norm.length >= 2 && norm.length <= 3
      ? new RegExp(`(?:^|[^A-Za-z])${escapedNorm.toUpperCase()}(?:$|[^a-z])|(?<=[a-z])${escapedNorm.toUpperCase()}(?:$|[^a-z])`)
      : null;

  const scored: Array<(typeof files)[number] & { matchRank: number; exactStem: number }> = [];
  for (const f of files) {
    if (!norm) {
      scored.push({ ...f, matchRank: 0, exactStem: 0 });
      continue;
    }
    const p = f.rel_path.toLowerCase();
    const base = path.posix.basename(p);
    const dot = base.indexOf('.');
    const stem = dot >= 0 ? base.slice(0, dot) : base;
    const isExactStem = stem === norm || stem.replace(/[-_]/g, '') === normSlug ? 0 : 1;
    const isExactLayer = f.layer.toLowerCase() === norm;
    const isBoundary = Boolean(boundaryRe?.test(p) || camelShortRe?.test(f.rel_path));
    if (isExactLayer || isBoundary) {
      scored.push({ ...f, matchRank: 0, exactStem: isExactStem });
    } else if (norm.length >= 4 && (p.includes(norm) || (normSlug.length >= 4 && p.replace(/[-_]/g, '').includes(normSlug)))) {
      scored.push({ ...f, matchRank: 1, exactStem: isExactStem });
    }
  }
  const matched = scored.sort(
    (a, b) =>
      a.matchRank - b.matchRank ||
      (a.layer === 'test' ? 1 : 0) - (b.layer === 'test' ? 1 : 0) ||
      a.exactStem - b.exactStem ||
      Number(b.fan_in) - Number(a.fan_in) ||
      a.rel_path.localeCompare(b.rel_path),
  );

  if (matched.length === 0) {
    // Fallback: surface matching entities (incl. field names like payment_url), FTS5 symbols, and docs.
    const likePat = `%${norm}%`;
    const entHits = store.db
      .prepare(
        `SELECT e.name, e.source_kind, f.rel_path, e.start_line, e.end_line, e.fields_json
         FROM entities e JOIN files f ON f.id = e.file_id
         WHERE lower(e.name) LIKE ? OR lower(e.fields_json) LIKE ?
         ORDER BY (lower(e.name) LIKE ?) DESC, f.rel_path, e.start_line
         LIMIT 8`,
      )
      .all(likePat, likePat, likePat) as Array<{
      name: string;
      source_kind: string;
      rel_path: string;
      start_line: number;
      end_line: number;
      fields_json: string;
    }>;

    let ftsSymHits: Array<{ rel_path: string; layer: string; name: string; signature: string; start_line: number; end_line: number; kind: string }> = [];
    const ftsQ = buildSafeFtsQuery(target);
    if (ftsQ) {
      try {
        ftsSymHits = store.db
          .prepare(
            `SELECT f.rel_path, f.layer, s.name, s.signature, s.start_line, s.end_line, s.kind
             FROM symbols_fts fts
             JOIN symbols s ON s.id = fts.symbol_id
             JOIN files f ON f.id = s.file_id
             WHERE symbols_fts MATCH ?
             ORDER BY bm25(symbols_fts)
             LIMIT 40`,
          )
          .all(ftsQ) as typeof ftsSymHits;
      } catch {
        ftsSymHits = [];
      }
    }

    const wantsTests = /\b(?:test|tests|spec|mock|fixture)s?\b/i.test(target);
    const isRustTestLine = createRustTestLineChecker(store.repoRoot);
    const queryToks = norm
      .split(/[^a-z0-9_]+/)
      .filter((t) => t.length >= 3);
    const pathTokenScore = (relPath: string): number => {
      if (queryToks.length === 0) return 0;
      const pl = relPath.toLowerCase();
      let s = 0;
      for (const tok of queryToks) {
        if (pl.includes(tok)) s++;
      }
      return s;
    };
    let rankedSymHits = ftsSymHits;
    if (!wantsTests && ftsSymHits.length > 0) {
      const prodHits: typeof ftsSymHits = [];
      const testHits: typeof ftsSymHits = [];
      for (const s of ftsSymHits) {
        if (isLikelyTestSymbol(s.rel_path, s.layer, s.name, Number(s.start_line), isRustTestLine)) {
          testHits.push(s);
        } else {
          prodHits.push(s);
        }
      }
      const sortByPathBoost = (arr: typeof ftsSymHits): typeof ftsSymHits =>
        arr
          .map((s, idx) => ({ s, idx, boost: pathTokenScore(s.rel_path) }))
          .sort((a, b) => b.boost - a.boost || a.idx - b.idx)
          .map((x) => x.s);
      rankedSymHits = [...sortByPathBoost(prodHits), ...sortByPathBoost(testHits)].slice(0, 10);
    } else {
      rankedSymHits = ftsSymHits.slice(0, 10);
    }
    // Surface production files whose path/stem strongly matches query tokens even if FTS symbol BM25 missed them.
    if (!wantsTests && queryToks.length > 0 && rankedSymHits.length > 0) {
      const presentFiles = new Set(rankedSymHits.map((s) => s.rel_path));
      const extraFiles = files
        .filter((f) => f.layer !== 'test' && !presentFiles.has(f.rel_path))
        .map((f) => {
          const base = path.posix.basename(f.rel_path).toLowerCase();
          const stem = base.includes('.') ? base.slice(0, base.indexOf('.')) : base;
          const exactStem = queryToks.some((t) => stem === t || stem.replace(/[-_]/g, '') === t.replace(/[-_]/g, ''));
          return { f, score: pathTokenScore(f.rel_path), exactStem };
        })
        .filter((x) => x.exactStem || x.score >= 2)
        .sort((a, b) => (b.exactStem ? 1 : 0) - (a.exactStem ? 1 : 0) || b.score - a.score || Number(b.f.fan_in) - Number(a.f.fan_in));
      if (extraFiles.length > 0) {
        const topSymStmt = store.db.prepare(
          `SELECT name, signature, start_line, end_line, kind FROM symbols WHERE file_id = ? ORDER BY start_line LIMIT 20`,
        );
        const promoted: typeof rankedSymHits = [];
        for (const ef of extraFiles.slice(0, 2)) {
          const syms = topSymStmt.all(ef.f.id) as Array<{ name: string; signature: string; start_line: number; end_line: number; kind: string }>;
          const firstProd = syms.find((sy) => !isLikelyTestSymbol(ef.f.rel_path, ef.f.layer, sy.name, Number(sy.start_line), isRustTestLine));
          if (firstProd) {
            promoted.push({ rel_path: ef.f.rel_path, layer: ef.f.layer, ...firstProd });
          } else {
            promoted.push({
              rel_path: ef.f.rel_path,
              layer: ef.f.layer,
              name: path.posix.basename(ef.f.rel_path),
              signature: `file (${ef.f.loc} lines)`,
              start_line: 1,
              end_line: Math.min(Number(ef.f.loc) || 1, 200),
              kind: 'file',
            });
          }
        }
        rankedSymHits = [...promoted, ...rankedSymHits].slice(0, 10);
      }
    }

    let docHits: Array<{ rel_path: string; heading: string; start_line: number; end_line: number; summary: string }> = [];
    if (ftsQ) {
      try {
        docHits = store.db
          .prepare(
            `SELECT d.rel_path, ds.heading, ds.start_line, ds.end_line, ds.summary
             FROM doc_sections_fts d JOIN doc_sections ds ON ds.id = d.section_id
             WHERE doc_sections_fts MATCH ?
             ORDER BY ds.is_decision DESC, d.rel_path, ds.start_line
             LIMIT 6`,
          )
          .all(ftsQ) as typeof docHits;
      } catch {
        docHits = [];
      }
    }

    if (entHits.length === 0 && ftsSymHits.length === 0 && docHits.length === 0) {
      return `# Besra Area: ${target}\nNo indexed files matched "${target}".`;
    }

    const entLines = entHits.map((e) => {
      let matchingFields: string[] = [];
      try {
        const parsed = JSON.parse(e.fields_json) as Array<{ name?: string }>;
        matchingFields = parsed
          .map((fld) => fld.name ?? '')
          .filter((n) => n && n.toLowerCase().includes(norm))
          .slice(0, 6);
      } catch {
        // ignore
      }
      const fldNote = matchingFields.length > 0 ? ` [fields: ${matchingFields.join(', ')}]` : '';
      return `- [${e.source_kind}] ${e.name} (${e.rel_path}:${e.start_line}-${e.end_line})${fldNote}`;
    });
    const symLines = rankedSymHits.map(
      (s) => `- ${s.rel_path}:${s.start_line}-${s.end_line} [${s.kind}] ${s.name} :: ${s.signature.slice(0, 90)}`,
    );
    const docLines = docHits.map(
      (d) => `- ${d.rel_path}:${d.start_line}-${d.end_line} — ${d.heading}${d.summary ? ` (${d.summary.slice(0, 90)})` : ''}`,
    );
    return packCardSections(
      `# Besra Area: ${target} (via entity/symbol/doc match)`,
      [
        { heading: 'Matching Entities', priority: 1, minLines: entLines.length > 0 ? 1 : 0, lines: entLines },
        { heading: 'Matching Symbols & Files', priority: 1, minLines: symLines.length > 0 ? 1 : 0, lines: symLines },
        { heading: 'Why / Docs', priority: 2, minLines: docLines.length > 0 ? 1 : 0, lines: docLines },
      ],
      maxBytes,
    );
  }

  const fileLines: string[] = [];
  const importerLines: string[] = [];
  const symStmt = store.db.prepare(
    'SELECT name, kind, signature, start_line, end_line FROM symbols WHERE file_id = ? ORDER BY start_line LIMIT 6',
  );
  const impStmt = store.db.prepare(
    `SELECT DISTINCT src.rel_path, e.line
     FROM edges e JOIN files src ON src.id = e.from_file_id
     WHERE e.to_file_id = ? AND e.kind = 'imports' AND e.from_file_id != ?
     ORDER BY src.rel_path, e.line LIMIT 4`,
  );

  const areaLangFamily = (lang: string): string => {
    const l = lang.toLowerCase();
    if (l === 'ts' || l === 'tsx' || l === 'js' || l === 'jsx' || l === 'vue' || l === 'svelte' || l === 'astro') return 'web_js';
    if (l === 'c' || l === 'cpp') return 'cpp';
    if (l === 'java' || l === 'kotlin') return 'jvm';
    return l;
  };
  const selectDiverseTopFiles = <T extends { lang: string; layer: string; matchRank: number }>(
    rows: readonly T[],
    limit = 14,
  ): T[] => {
    if (rows.length <= limit) return [...rows];
    const prod = rows.filter((r) => r.layer !== 'test' && r.layer !== 'doc');
    const families: string[] = [];
    for (const r of prod) {
      const fam = areaLangFamily(r.lang);
      if (!families.includes(fam)) families.push(fam);
    }
    if (families.length <= 1) return rows.slice(0, limit);
    // Reserve up to 4 top-ranked slots for each secondary language family (e.g. TS frontend alongside Python backend)
    // so cross-stack features always surface both halves in a single area() call.
    const chosen = new Set<T>();
    const perSecondary = Math.max(2, Math.min(4, Math.floor(limit / (families.length + 1))));
    const buckets = new Map<string, T[]>();
    for (const fam of families) buckets.set(fam, []);
    for (const r of prod) {
      const fam = areaLangFamily(r.lang);
      const b = buckets.get(fam);
      if (b && b.length < (fam === families[0] ? limit : perSecondary)) b.push(r);
    }
    const ordered: T[] = [];
    // Interleave primary + secondary top hits so both stacks appear near the top of the card.
    const primary = buckets.get(families[0]!) ?? [];
    const secondaries = families.slice(1).flatMap((f) => buckets.get(f) ?? []);
    let pi = 0;
    let si = 0;
    while (ordered.length < limit && (pi < primary.length || si < secondaries.length)) {
      for (let k = 0; k < 2 && pi < primary.length && ordered.length < limit; k++) {
        const item = primary[pi++]!;
        if (!chosen.has(item)) { chosen.add(item); ordered.push(item); }
      }
      if (si < secondaries.length && ordered.length < limit) {
        const item = secondaries[si++]!;
        if (!chosen.has(item)) { chosen.add(item); ordered.push(item); }
      }
    }
    for (const r of rows) {
      if (ordered.length >= limit) break;
      if (!chosen.has(r)) { chosen.add(r); ordered.push(r); }
    }
    return ordered;
  };
  const topMatched = selectDiverseTopFiles(matched, 14);

  for (const f of topMatched) {
    const syms = symStmt.all(Number(f.id)) as Array<{
      name: string;
      kind: string;
      signature: string;
      start_line: number;
      end_line: number;
    }>;
    const symStr = syms
      .map((s) => `${s.kind} ${s.name}:${s.start_line}-${s.end_line}`)
      .join(', ');
    fileLines.push(
      `- ${f.rel_path} [${f.layer}, ${f.loc}L, in=${f.fan_in}]${symStr ? ` — ${symStr}` : ''}`,
    );

    const imps = impStmt.all(Number(f.id), Number(f.id)) as Array<{ rel_path: string; line: number }>;
    for (const imp of imps) {
      importerLines.push(`- ${imp.rel_path}:${imp.line} -> ${f.rel_path}`);
    }
  }

  const matchedIds = topMatched.map((f) => Number(f.id));
  const matchedPaths = topMatched.map((f) => f.rel_path);
  const whyDocs = queryWhyDocs(store, matchedIds, [], []);
  const linkedTests = queryLinkedTests(store, matchedIds, matchedPaths, [], []);

  return packCardSections(
    `# Besra Area: ${target || '*'} (${matched.length} files)`,
    [
      { heading: 'Files & Symbols', priority: 1, minLines: 3, lines: fileLines },
      { heading: 'Why / Docs', priority: 2, minLines: whyDocs.length > 0 ? 1 : 0, lines: whyDocs },
      { heading: 'Linked Tests', priority: 2, minLines: linkedTests.length > 0 ? 1 : 0, lines: linkedTests },
      { heading: 'Importers', priority: 3, lines: importerLines.slice(0, 14) },
    ],
    maxBytes,
  );
}

const CONTAINER_SYMBOL_KINDS = new Set(['class', 'struct', 'interface', 'trait', 'enum']);

function expandSymbolIdsForQuery(
  store: BesraStore,
  sym: { id: number; file_id: number; kind: string; start_line: number; end_line: number },
): number[] {
  const baseId = Number(sym.id);
  if (!CONTAINER_SYMBOL_KINDS.has(sym.kind)) return [baseId];
  const children = store.db
    .prepare(
      `SELECT id FROM symbols
       WHERE file_id = ? AND start_line >= ? AND end_line <= ?`,
    )
    .all(Number(sym.file_id), Number(sym.start_line), Number(sym.end_line)) as Array<{ id: number }>;
  const ids = new Set<number>([baseId]);
  for (const c of children) ids.add(Number(c.id));
  return [...ids];
}

interface SymbolCallerRow {
  rel_path: string;
  layer: string;
  line: number;
  kind: string;
  to_fqn: string;
  confidence: string;
  target_sym: string | null;
  caller_name: string | null;
}

function querySymbolCallers(
  store: BesraStore,
  sym: { id: number; file_id: number; name: string; start_line: number; end_line: number },
  expandedSymIds: readonly number[],
  limit = 16,
): { total: number; rows: SymbolCallerRow[] } {
  if (expandedSymIds.length === 0) return { total: 0, rows: [] };
  const ph = expandedSymIds.map(() => '?').join(',');
  const raw = store.db
    .prepare(
      `SELECT sf.rel_path, sf.layer, e.line, e.kind, e.to_fqn, e.confidence,
              ts.name AS target_sym, cs.name AS caller_name
       FROM edges e
       JOIN files sf ON sf.id = e.from_file_id
       LEFT JOIN symbols ts ON ts.id = e.to_symbol_id
       LEFT JOIN symbols cs ON cs.id = e.from_symbol_id
       WHERE e.to_symbol_id IN (${ph})
         AND e.kind IN ('calls','extends','implements','injects_di')
         AND NOT (e.from_file_id = ? AND e.line BETWEEN ? AND ?)
       ORDER BY (sf.layer = 'test') ASC,
                (CASE e.confidence
                  WHEN 'ipc_seam' THEN 0 WHEN 'api_route' THEN 1 WHEN 'receiver_type' THEN 2
                  WHEN 'import_scope' THEN 3 WHEN 'same_file' THEN 4 WHEN 'unique_name' THEN 5
                  WHEN 'fqn' THEN 6 ELSE 7 END),
                sf.rel_path, e.line`,
    )
    .all(...expandedSymIds, Number(sym.file_id), Number(sym.start_line), Number(sym.end_line)) as unknown as SymbolCallerRow[];

  const seen = new Set<string>();
  const deduped: SymbolCallerRow[] = [];
  for (const r of raw) {
    const tgt = r.target_sym ?? r.to_fqn;
    const key = `${r.rel_path}:${r.line}:${tgt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(r);
  }
  return { total: deduped.length, rows: deduped.slice(0, limit) };
}

function querySymbolImporters(
  store: BesraStore,
  repoRoot: string,
  sym: { file_id: number; name: string },
  limit = 10,
): Array<{ rel_path: string; line: number }> {
  const escaped = sym.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const symRe = new RegExp(`\\b${escaped}\\b`);
  const candidates = store.db
    .prepare(
      `SELECT DISTINCT sf.rel_path, sf.layer, e.line
       FROM edges e JOIN files sf ON sf.id = e.from_file_id
       WHERE e.to_file_id = ? AND e.from_file_id != ? AND e.kind = 'imports'
       ORDER BY (sf.layer = 'test') ASC, sf.rel_path, e.line
       LIMIT 48`,
    )
    .all(Number(sym.file_id), Number(sym.file_id)) as Array<{ rel_path: string; layer: string; line: number }>;

  const verified: Array<{ rel_path: string; line: number }> = [];
  const seenFiles = new Set<string>();
  const fileLinesCache = new Map<string, string[]>();
  for (const c of candidates) {
    if (verified.length >= limit) break;
    if (seenFiles.has(c.rel_path) || isSecretEnvFile(c.rel_path)) continue;
    let lines = fileLinesCache.get(c.rel_path);
    if (!lines) {
      try {
        const abs = resolveSafeRepoPath(repoRoot, c.rel_path);
        if (!fs.existsSync(abs)) continue;
        lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
        fileLinesCache.set(c.rel_path, lines);
      } catch {
        continue;
      }
    }
    // Check the import statement around c.line (handling multiline `from x import (\n  ...\n)`).
    const startIdx = Math.max(0, Number(c.line) - 1);
    const endIdx = Math.min(lines.length, startIdx + 24);
    let matchedLine: number | null = null;
    for (let i = startIdx; i < endIdx; i++) {
      const txt = lines[i] ?? '';
      if (symRe.test(txt)) {
        matchedLine = i + 1;
        break;
      }
      if (i > startIdx && !txt.includes('(') && !txt.trim().startsWith('#') && /^[A-Za-z_@]/.test(txt) && !txt.startsWith('from ') && !txt.startsWith('import ')) {
        break;
      }
    }
    if (matchedLine !== null) {
      seenFiles.add(c.rel_path);
      verified.push({ rel_path: c.rel_path, line: matchedLine });
    }
  }
  return verified;
}

interface SymbolCalleeRow {
  rel_path: string;
  line: number;
  kind: string;
  to_fqn: string;
  target_file: string | null;
  target_sym: string | null;
  target_line: number | null;
}

function querySymbolCallees(
  store: BesraStore,
  sym: { id: number; file_id: number; start_line: number; end_line: number },
  expandedSymIds: readonly number[],
  limit = 14,
): SymbolCalleeRow[] {
  const ph = expandedSymIds.map(() => '?').join(',');
  const raw = store.db
    .prepare(
      `SELECT f.rel_path, e.line, e.kind, e.to_fqn, tf.rel_path AS target_file,
              ts.name AS target_sym, ts.start_line AS target_line
       FROM edges e
       JOIN files f ON f.id = e.from_file_id
       LEFT JOIN files tf ON tf.id = e.to_file_id
       LEFT JOIN symbols ts ON ts.id = e.to_symbol_id
       WHERE (e.from_symbol_id IN (${ph}) OR (e.from_file_id = ? AND e.line BETWEEN ? AND ?))
         AND e.kind IN ('queries_entity','mutates_entity','calls','extends','implements')
         AND NOT (e.to_symbol_id = ? AND e.line = ?)
       ORDER BY (e.kind IN ('queries_entity','mutates_entity')) DESC,
                (e.to_symbol_id IS NOT NULL) DESC,
                e.line ASC
       LIMIT 64`,
    )
    .all(
      ...expandedSymIds,
      Number(sym.file_id),
      Number(sym.start_line),
      Number(sym.end_line),
      Number(sym.id),
      Number(sym.start_line),
    ) as unknown as SymbolCalleeRow[];

  const seen = new Set<string>();
  const out: SymbolCalleeRow[] = [];
  for (const r of raw) {
    const shortName = (r.target_sym ?? r.to_fqn).split(/[:.#]/).pop() ?? r.to_fqn;
    const key = `${r.rel_path}:${r.line}:${r.kind}:${shortName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

function formatCalleeLine(c: SymbolCalleeRow, includeSrcFile: boolean): string {
  const srcLoc = includeSrcFile ? `${c.rel_path}:${c.line}` : `L${c.line}`;
  if (c.target_sym && c.target_file) {
    const dstLoc = c.target_line ? `${c.target_file}:${c.target_line}` : c.target_file;
    return `- ${c.kind} -> ${c.target_sym} (${dstLoc} @ ${srcLoc})`;
  }
  if (c.target_file) {
    return `- ${c.kind} -> ${c.to_fqn} (${c.target_file} @ ${srcLoc})`;
  }
  return `- ${c.kind} -> ${c.to_fqn} (${srcLoc})`;
}

const TARGET_IO_RE =
  /(?:\b(?:cursor|conn|connection|session|db|engine|tx|pool|store|prisma|knex|sequelize|supabase)\.(?:execute|executemany|query|raw|scalar|scalars|fetch|fetchone|fetchall|prepare|select|insert|update|delete|findMany|findUnique|findFirst|create|upsert|all|get|run)\s*\(|\b\.objects\.(?:get|filter|create|all|first|update|delete|exists|count)\s*\(|\b(?:fetch|axios|requests|httpx|aiohttp|urllib\.request|reqwest|got)\s*(?:\.\s*(?:get|post|put|delete|patch|request|urlopen|send)\s*)?\(|\b(?:openai|anthropic|client\.chat|client\.messages|generateContent)\b|\b(?:readFileSync|writeFileSync|execSync|spawnSync|execFileSync|subprocess\.(?:run|Popen|check_output)|os\.system)\s*\()/;

function symbolSpanContainsIo(
  repoRoot: string,
  sym: { rel_path: string; start_line: number; end_line: number },
  hasDirectLoopIo: boolean,
  hasEntityOps: boolean,
): boolean {
  if (hasDirectLoopIo || hasEntityOps) return true;
  if (isSecretEnvFile(sym.rel_path)) return false;
  try {
    const abs = resolveSafeRepoPath(repoRoot, sym.rel_path);
    if (!fs.existsSync(abs)) return false;
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    const startIdx = Math.max(0, Number(sym.start_line) - 1);
    const endIdx = Math.min(lines.length, startIdx + 180, Math.max(startIdx + 1, Number(sym.end_line)));
    for (let i = startIdx; i < endIdx; i++) {
      if (TARGET_IO_RE.test(lines[i] ?? '')) return true;
    }
  } catch {
    return false;
  }
  return false;
}

function isCallLineInsideLoop(
  repoRoot: string,
  relPath: string,
  callLine: number,
  fileCache: Map<string, string[]>,
): boolean {
  if (isSecretEnvFile(relPath)) return false;
  let lines = fileCache.get(relPath);
  if (!lines) {
    try {
      const abs = resolveSafeRepoPath(repoRoot, relPath);
      if (!fs.existsSync(abs)) return false;
      lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
      fileCache.set(relPath, lines);
    } catch {
      return false;
    }
  }
  const idx = Math.max(0, Math.min(lines.length - 1, Number(callLine) - 1));
  const callText = lines[idx] ?? '';
  // Inline comprehensions / iterator lambdas on the call line itself
  if (/\bfor\s+\w+\s+in\b|\.(?:forEach|map|flatMap)\s*\(/.test(callText)) return true;

  const isPython = relPath.endsWith('.py') || relPath.endsWith('.pyi');
  const minScan = Math.max(0, idx - 45);
  if (isPython) {
    const callIndent = (callText.match(/^(\s*)/)?.[1] ?? '').length;
    let curIndent = callIndent;
    for (let i = idx - 1; i >= minScan; i--) {
      const ln = lines[i] ?? '';
      const trimmed = ln.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = (ln.match(/^(\s*)/)?.[1] ?? '').length;
      if (indent < curIndent) {
        if (/^(?:async\s+)?(?:for|while)\b.*:\s*(?:#.*)?$/.test(trimmed)) return true;
        if (/^(?:async\s+)?def\b|^class\b/.test(trimmed)) return false;
        curIndent = indent;
      }
    }
    return false;
  }

  // Brace-delimited languages (TS/JS/Rust/Go/PHP/Java/Kotlin/C#/C/C++)
  let braceDepth = 0;
  for (let i = idx - 1; i >= minScan; i--) {
    const ln = lines[i] ?? '';
    const trimmed = ln.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    for (let k = ln.length - 1; k >= 0; k--) {
      const ch = ln[k];
      if (ch === '}') braceDepth++;
      else if (ch === '{') braceDepth--;
    }
    if (braceDepth < 0) {
      const header = `${lines[i - 1] ?? ''} ${trimmed}`;
      if (/\b(?:for|while|loop)\b(?:\s*\(|\s+[A-Za-z_0-9(])|\.(?:forEach|map|flatMap|filter|reduce)\s*\(/.test(header)) {
        return true;
      }
      if (/^(?:export\s+)?(?:default\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:function|fn|func|class|impl)\b/.test(trimmed)) {
        return false;
      }
      braceDepth = 0;
    }
  }
  return false;
}

function formatSymbolCallerLine(c: SymbolCallerRow, symName: string, isLoopIo = false): string {
  const caller = c.caller_name ? ` ${c.caller_name}` : '';
  const target = c.target_sym && c.target_sym !== symName ? `${symName}.${c.target_sym}` : (c.target_sym ?? c.to_fqn);
  const tag = c.layer === 'test' ? ' [test]' : '';
  const loopTag = isLoopIo && c.layer !== 'test' ? ' [LOOP->IO]' : '';
  return `- ${c.rel_path}:${c.line}${caller} -> ${target} [${c.kind}/${c.confidence}]${tag}${loopTag}`;
}

function readSymbolCallerSnippets(
  repoRoot: string,
  callers: readonly SymbolCallerRow[],
  limit = 4,
): string[] {
  const out: string[] = [];
  const fileCache = new Map<string, string[]>();
  for (const r of callers) {
    if (out.length >= limit) break;
    if (isSecretEnvFile(r.rel_path)) continue;
    let lines = fileCache.get(r.rel_path);
    if (!lines) {
      try {
        const abs = resolveSafeRepoPath(repoRoot, r.rel_path);
        if (!fs.existsSync(abs)) continue;
        lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
        fileCache.set(r.rel_path, lines);
      } catch {
        continue;
      }
    }
    const ln = Math.max(1, Math.min(lines.length, Number(r.line)));
    const tag = r.layer === 'test' ? ', test' : '';
    out.push(`- ${r.rel_path}:${ln} [${r.kind}/${r.confidence}${tag}] :: ${(lines[ln - 1] ?? '').trim().slice(0, 120)}`);
  }
  return out;
}

export function queryFlow(store: BesraStore, target: string, maxBytes: number, repoRoot?: string): string {
  const q = target.trim();
  const root = repoRoot ?? store.repoRoot;
  const defs = store.db
    .prepare(
      `SELECT s.id, s.file_id, f.rel_path, f.layer, s.fqn, s.name, s.kind, s.signature, s.start_line, s.end_line
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE lower(s.name) = lower(?) OR lower(s.fqn) = lower(?)
          OR lower(s.name) LIKE lower(?) OR lower(s.signature) LIKE lower(?)
       ORDER BY (lower(s.name) = lower(?)) DESC, (lower(s.fqn) = lower(?)) DESC,
                (f.layer != 'test') DESC, (f.layer != 'doc') DESC,
                (s.kind IN ('class','struct','interface','trait','enum')) DESC,
                f.rel_path, s.start_line
       LIMIT 8`,
    )
    .all(q, q, `%${q}%`, `%${q}%`, q, q) as Array<{
    id: number;
    file_id: number;
    rel_path: string;
    layer: string;
    fqn: string;
    name: string;
    kind: string;
    signature: string;
    start_line: number;
    end_line: number;
  }>;

  if (defs.length === 0) {
    return `# Besra Flow: ${q}\nNo symbols or routes matched "${q}".`;
  }

  const defLines = defs.map(
    (d) => `- [${d.kind}] ${d.rel_path}:${d.start_line}-${d.end_line} ${d.fqn} :: ${d.signature.replace(/\s+/g, ' ').slice(0, 110)}`,
  );
  // Prefer exact non-test matches as primary flow anchors so test wrappers don't pollute callees.
  const exactProd = defs.filter((d) => d.name.toLowerCase() === q.toLowerCase() && d.layer !== 'test');
  const primaryDefs = exactProd.length > 0 ? exactProd : defs.slice(0, 2);

  const callerRowsAll: SymbolCallerRow[] = [];
  const callerSeen = new Set<string>();
  let totalCallers = 0;
  const importerLines: string[] = [];
  const importerSeen = new Set<string>();
  const calleeAll: SymbolCalleeRow[] = [];
  const calleeSeen = new Set<string>();
  const loopIos: Array<{ rel_path: string; line: number; io_kind: string; snippet: string }> = [];
  const loopSeen = new Set<string>();

  for (const d of primaryDefs) {
    const expIds = expandSymbolIdsForQuery(store, d);
    const { total, rows } = querySymbolCallers(store, d, expIds, 18);
    totalCallers += total;
    for (const r of rows) {
      const key = `${r.rel_path}:${r.line}:${r.target_sym ?? r.to_fqn}`;
      if (!callerSeen.has(key)) {
        callerSeen.add(key);
        callerRowsAll.push(r);
      }
    }
    const imps = querySymbolImporters(store, root, d, 10);
    if (imps.length > 0) {
      const impLine = `- ${d.rel_path}::${d.name} <- ${imps.map((i) => `${i.rel_path}:${i.line}`).join(', ')}`;
      if (!importerSeen.has(impLine)) {
        importerSeen.add(impLine);
        importerLines.push(impLine);
      }
    }
    const cals = querySymbolCallees(store, d, expIds, 14);
    for (const c of cals) {
      const key = `${c.rel_path}:${c.line}:${c.target_sym ?? c.to_fqn}`;
      if (!calleeSeen.has(key)) {
        calleeSeen.add(key);
        calleeAll.push(c);
      }
    }
    const ph = expIds.map(() => '?').join(',');
    const lRows = store.db
      .prepare(
        `SELECT f.rel_path, l.line, l.io_kind, l.snippet
         FROM loop_io_sites l JOIN files f ON f.id = l.file_id
         WHERE l.symbol_id IN (${ph}) OR (l.file_id = ? AND l.line BETWEEN ? AND ?)
         ORDER BY f.rel_path, l.line LIMIT 6`,
      )
      .all(...expIds, Number(d.file_id), Number(d.start_line), Number(d.end_line)) as Array<{
      rel_path: string;
      line: number;
      io_kind: string;
      snippet: string;
    }>;
    for (const l of lRows) {
      const key = `${l.rel_path}:${l.line}`;
      if (!loopSeen.has(key)) {
        loopSeen.add(key);
        loopIos.push(l);
      }
    }
  }

  const entityOps = calleeAll.filter((c) => c.kind === 'queries_entity' || c.kind === 'mutates_entity');
  const callOps = calleeAll.filter((c) => c.kind !== 'queries_entity' && c.kind !== 'mutates_entity');
  const targetHasIo = primaryDefs.some((d) =>
    symbolSpanContainsIo(root, d, loopIos.length > 0, entityOps.length > 0),
  );
  const loopScanCache = new Map<string, string[]>();
  const callerLines = callerRowsAll.slice(0, 14).map((c) =>
    formatSymbolCallerLine(
      c,
      primaryDefs[0]!.name,
      targetHasIo && isCallLineInsideLoop(root, c.rel_path, c.line, loopScanCache),
    ),
  );
  if (totalCallers > callerLines.length) {
    callerLines.push(`... +${totalCallers - callerLines.length} more incoming callers`);
  }

  const fileIds = [...new Set(primaryDefs.map((d) => Number(d.file_id)))];
  const defNames = primaryDefs.map((d) => d.name);
  const defPaths = [...new Set(primaryDefs.map((d) => d.rel_path))];
  const whyDocs = queryWhyDocs(store, fileIds, defNames, []);
  const linkedTests = queryLinkedTests(store, fileIds, defPaths, defNames, []);

  return packCardSections(
    `# Besra Flow: ${q}`,
    [
      { heading: 'Definitions', priority: 1, minLines: 1, lines: defLines },
      {
        heading: 'Loop-I/O Warnings',
        priority: 1,
        minLines: loopIos.length,
        lines: loopIos.map((l) => `- [LOOP_IO:${l.io_kind}] ${l.rel_path}:${l.line} ${l.snippet}`),
      },
      {
        heading: totalCallers > 0 ? `Incoming Callers (${totalCallers})` : 'Incoming Callers',
        priority: 1,
        minLines: Math.min(callerLines.length, 4),
        lines: callerLines,
      },
      { heading: 'Symbol Importers', priority: 2, minLines: importerLines.length > 0 ? 1 : 0, lines: importerLines },
      {
        heading: 'Callees',
        priority: 2,
        minLines: Math.min(callOps.length, 3),
        lines: callOps.map((c) => formatCalleeLine(c, true)),
      },
      {
        heading: 'Entity Reads/Writes',
        priority: 2,
        lines: entityOps.map((e) => `- ${e.kind} -> ${e.to_fqn} (${e.rel_path}:${e.line})`),
      },
      { heading: 'Linked Tests', priority: 3, minLines: linkedTests.length > 0 ? 1 : 0, lines: linkedTests },
      { heading: 'Why / Docs', priority: 3, minLines: whyDocs.length > 0 ? 1 : 0, lines: whyDocs },
    ],
    maxBytes,
  );
}

export function queryEntity(store: BesraStore, target: string, maxBytes: number, repoRoot?: string): string {
  if (repoRoot) {
    if (getCachedActiveProviders(store, repoRoot).length === 0) {
      return `# Besra Entity: ${target}\nNo database or ORM providers detected in this repo; use arch_map(mode="area") or arch_map(mode="flow").`;
    }
  }
  const norm = normalizeEntityName(target);
  const entRows = store.db
    .prepare(
      `SELECT e.name, e.norm_name, e.source_kind, f.rel_path, f.lang, e.start_line, e.end_line, e.fields_json, e.meta_json
       FROM entities e JOIN files f ON f.id = e.file_id
       WHERE e.norm_name = ? OR lower(e.name) = lower(?)
       ORDER BY e.source_kind, f.rel_path, e.start_line`,
    )
    .all(norm, target.trim()) as Array<{
    name: string;
    norm_name: string;
    source_kind: string;
    rel_path: string;
    lang: string;
    start_line: number;
    end_line: number;
    fields_json: string;
    meta_json: string;
  }>;

  // FK parents & children
  const fkOut = store.db
    .prepare(
      `SELECT from_entity, from_norm, from_field, to_entity, to_norm, to_field, cardinality, f.rel_path, f.lang, r.line
       FROM entity_relations r JOIN files f ON f.id = r.source_file_id
       WHERE r.from_norm = ?
       ORDER BY f.lang = 'sql' DESC, r.to_entity`,
    )
    .all(norm) as Array<{
    from_entity: string;
    from_norm: string;
    from_field: string;
    to_entity: string;
    to_norm: string;
    to_field: string;
    cardinality: string;
    rel_path: string;
    lang: string;
    line: number;
  }>;

  const fkIn = store.db
    .prepare(
      `SELECT from_entity, from_norm, from_field, to_entity, to_norm, to_field, cardinality, f.rel_path, f.lang, r.line
       FROM entity_relations r JOIN files f ON f.id = r.source_file_id
       WHERE r.to_norm = ?
       ORDER BY f.lang = 'sql' DESC, r.from_entity`,
    )
    .all(norm) as Array<{
    from_entity: string;
    from_norm: string;
    from_field: string;
    to_entity: string;
    to_norm: string;
    to_field: string;
    cardinality: string;
    rel_path: string;
    lang: string;
    line: number;
  }>;

  const schemaEnts = entRows.filter((e) =>
    ['sql_table', 'laravel_migration', 'prisma_model', 'drizzle_table', 'pocketbase_collection'].includes(
      e.source_kind,
    ),
  );
  const backendModels = entRows.filter((e) => e.source_kind === 'eloquent_model' || e.source_kind === 'orm_model');
  const dtoAndRoom = entRows.filter((e) => ['room_entity', 'api_dto'].includes(e.source_kind));
  const aiSchemas = entRows.filter((e) => e.source_kind === 'ai_schema');

  // Services, routes, DAOs, Composables, AI tools referencing this entity
  const refEdges = store.db
    .prepare(
      `SELECT DISTINCT f.rel_path, f.lang, s.name, s.kind, s.signature, s.start_line, s.end_line, e.kind AS edge_kind
       FROM edges e
       JOIN files f ON f.id = e.from_file_id
       LEFT JOIN symbols s ON s.id = e.from_symbol_id
       WHERE (e.kind IN ('queries_entity','mutates_entity','consumes_route','exposes_route'))
         AND (lower(e.to_fqn) = ? OR lower(e.to_fqn) = lower(?) OR lower(e.to_fqn) LIKE ?)
       ORDER BY f.lang, f.rel_path, s.start_line`,
    )
    .all(norm, target.trim(), `%${norm}%`) as Array<{
    rel_path: string;
    lang: string;
    name: string | null;
    kind: string | null;
    signature: string | null;
    start_line: number | null;
    end_line: number | null;
    edge_kind: string;
  }>;

  // Routes touching the entity (API routes first, then UI PAGE routes)
  const routeRows = store.db
    .prepare(
      `SELECT DISTINCT f.rel_path, f.lang, s.name, s.signature, s.start_line
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.kind = 'route' AND (lower(s.name) LIKE ? OR lower(s.signature) LIKE ? OR lower(f.rel_path) LIKE ?)
       ORDER BY CASE WHEN s.signature LIKE 'PAGE %' THEN 1 ELSE 0 END, f.lang, f.rel_path, s.start_line LIMIT 16`,
    )
    .all(`%${norm}%`, `%${norm}%`, `%${norm}%`) as Array<{
    rel_path: string;
    lang: string;
    name: string;
    signature: string;
    start_line: number;
  }>;

  // Extra AI tools touching the entity
  const aiTools = store.db
    .prepare(
      `SELECT DISTINCT f.rel_path, s.name, s.signature, s.start_line
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.kind = 'ai_tool' AND (lower(s.name) LIKE ? OR lower(s.fqn) LIKE ? OR lower(s.signature) LIKE ?)
       ORDER BY f.rel_path, s.start_line LIMIT 8`,
    )
    .all(`%${norm}%`, `%${norm}%`, `%${norm}%`) as Array<{
    rel_path: string;
    name: string;
    signature: string;
    start_line: number;
  }>;

  if (entRows.length === 0 && fkOut.length === 0 && fkIn.length === 0 && refEdges.length === 0) {
    return `# Besra Entity: ${target}\nNo indexed table, model, DTO, or schema matched "${target}" (stem: "${norm}").`;
  }

  // Deduplicate identical normalized edges across SQL + ORM + Room sources while preserving provenance.
  interface MergedRel {
    key: string;
    direction: 'out' | 'in';
    fromEntity: string;
    fromField: string;
    toEntity: string;
    toField: string;
    cardinality: string;
    prefersSql: boolean;
    sources: string[];
  }
  const mergedRels = new Map<string, MergedRel>();
  const addRel = (
    r: {
      from_entity: string;
      from_norm: string;
      from_field: string;
      to_entity: string;
      to_norm: string;
      to_field: string;
      cardinality: string;
      rel_path: string;
      lang: string;
      line: number;
    },
    direction: 'out' | 'in',
  ): void => {
    const key = `${r.from_norm}.${r.from_field}->${r.to_norm}.${r.to_field}`;
    const shortSrc = `${r.rel_path.split('/').pop() ?? r.rel_path}:${r.line}`;
    const isSql = r.lang === 'sql';
    const existing = mergedRels.get(key);
    if (existing) {
      if (isSql && !existing.prefersSql) {
        existing.fromEntity = r.from_entity;
        existing.toEntity = r.to_entity;
        existing.cardinality = r.cardinality;
        existing.prefersSql = true;
      }
      if (!existing.sources.includes(shortSrc)) existing.sources.push(shortSrc);
      return;
    }
    mergedRels.set(key, {
      key,
      direction,
      fromEntity: r.from_entity,
      fromField: r.from_field,
      toEntity: r.to_entity,
      toField: r.to_field,
      cardinality: r.cardinality,
      prefersSql: isSql,
      sources: [shortSrc],
    });
  };
  for (const r of fkOut) addRel(r, 'out');
  for (const r of fkIn) addRel(r, 'in');

  const relLines = [...mergedRels.values()].map((m) => {
    const arrow =
      m.direction === 'out'
        ? `${m.fromEntity}.${m.fromField} -> ${m.toEntity}.${m.toField}`
        : `<- ${m.fromEntity}.${m.fromField} -> ${m.toEntity}.${m.toField}`;
    return `- ${arrow} (${m.cardinality}; ${m.sources.join(', ')})`;
  });

  // Render concise provider metadata (PocketBase rules/enums/expand, Prisma enums, Room annotations)
  const metaLines: string[] = [];
  for (const e of entRows) {
    if (!e.meta_json || e.meta_json === '{}') continue;
    try {
      const m = JSON.parse(e.meta_json) as Record<string, unknown>;
      const parts: string[] = [];
      if (typeof m.tier === 'string') parts.push(`tier=${m.tier}`);
      if (m.rules && typeof m.rules === 'object') {
        const rules = m.rules as Record<string, string | null>;
        const summary = Object.entries(rules)
          .map(([k, v]) => `${k}=${v === null ? 'locked' : v === '' ? 'public' : 'expr'}`)
          .join(',');
        if (summary) parts.push(`rules(${summary})`);
      }
      if (m.selectEnums && typeof m.selectEnums === 'object') {
        const enums = m.selectEnums as Record<string, string[]>;
        for (const [field, vals] of Object.entries(enums).slice(0, 3)) {
          parts.push(`${field}=[${vals.slice(0, 6).join('|')}]`);
        }
      }
      if (Array.isArray(m.expandPaths) && m.expandPaths.length > 0) {
        parts.push(`expand=[${m.expandPaths.join(',')}]`);
      }
      if (Array.isArray(m.enums) && m.enums.length > 0) {
        parts.push(`enums=[${m.enums.slice(0, 4).join(',')}]`);
      }
      if (typeof m.tableName === 'string' && e.source_kind === 'room_entity') {
        parts.push(`table=${m.tableName}`);
      }
      if (parts.length > 0) {
        metaLines.push(`- [${e.source_kind}] ${e.name}: ${parts.join(' | ')}`);
      }
    } catch {
      // Ignore invalid meta_json
    }
  }

  const schemaLines = schemaEnts.map(
    (e) => `- [${e.source_kind}] ${e.name} (${e.rel_path}:${e.start_line}-${e.end_line}) ${formatFieldNames(parseFields(e.fields_json), 3)}`,
  );

  // Automatic cross-layer Schema Diff (eliminates manual SQL/PB/DTO field-by-field hunting).
  const schemaDiffLines: string[] = [];
  const LAYER_SORT: Record<string, number> = {
    pocketbase_collection: 0,
    sql_table: 1,
    prisma_model: 1,
    drizzle_table: 1,
    eloquent_model: 2,
    orm_model: 2,
    api_dto: 3,
    room_entity: 4,
    ai_schema: 5,
  };
  const CONCRETE_SCHEMA_KINDS = new Set([
    'pocketbase_collection',
    'sql_table',
    'prisma_model',
    'drizzle_table',
    'api_dto',
    'room_entity',
    'ai_schema',
  ]);
  const layeredDefs = entRows
    .map((e) => ({ e, fields: parseFields(e.fields_json) }))
    .filter((x) => x.fields.length > 0)
    .sort((a, b) => (LAYER_SORT[a.e.source_kind] ?? 9) - (LAYER_SORT[b.e.source_kind] ?? 9));
  if (layeredDefs.length >= 2) {
    const concreteDefs = layeredDefs.filter((x) => CONCRETE_SCHEMA_KINDS.has(x.e.source_kind));
    const diffPool = concreteDefs.length >= 2 ? concreteDefs : layeredDefs;
    const baseLayer =
      diffPool.find((x) => x.e.source_kind === 'pocketbase_collection') ??
      diffPool.find((x) => x.e.source_kind === 'sql_table') ??
      diffPool[0]!;
    const baseShort =
      baseLayer.e.source_kind === 'pocketbase_collection'
        ? 'PB'
        : baseLayer.e.source_kind === 'sql_table'
          ? 'SQL'
          : baseLayer.e.source_kind;
    const baseMap = new Map(baseLayer.fields.map((f) => [f.name.toLowerCase(), f]));
    const exactMatchIds = new Set<string>();
    const diffs: string[] = [];
    for (const other of diffPool) {
      if (other === baseLayer) continue;
      const otherMap = new Map(other.fields.map((f) => [f.name.toLowerCase(), f]));
      const onlyBase = [...baseMap.entries()]
        .filter(([k]) => !otherMap.has(k))
        .map(([, f]) => f.name);
      const onlyOther = [...otherMap.entries()]
        .filter(([k]) => !baseMap.has(k))
        .map(([, f]) => f.name);
      if (onlyBase.length === 0 && onlyOther.length === 0) {
        exactMatchIds.add(`${other.e.source_kind}:${other.e.name}`);
        continue;
      }
      const isStoragePair =
        (baseLayer.e.source_kind === 'pocketbase_collection' || baseLayer.e.source_kind === 'sql_table') &&
        (other.e.source_kind === 'pocketbase_collection' || other.e.source_kind === 'sql_table');
      const maxBasePreview = isStoragePair ? 24 : 8;
      const parts: string[] = [];
      if (onlyBase.length > 0) {
        const preview =
          onlyBase.slice(0, maxBasePreview).join(', ') +
          (onlyBase.length > maxBasePreview ? `, +${onlyBase.length - maxBasePreview}` : '');
        parts.push(`only in ${baseLayer.e.source_kind}(+${onlyBase.length}): ${preview}`);
      }
      if (onlyOther.length > 0) {
        const preview = onlyOther.slice(0, 6).join(', ') + (onlyOther.length > 6 ? `, +${onlyOther.length - 6}` : '');
        parts.push(`only in ${other.e.source_kind}(+${onlyOther.length}): ${preview}`);
      }
      diffs.push(`- ${baseLayer.e.source_kind} vs ${other.e.source_kind}(${other.e.name}): ${parts.join(' ; ')}`);
    }
    const countsSummary = layeredDefs
      .slice(0, 5)
      .map((x) => {
        const eq = exactMatchIds.has(`${x.e.source_kind}:${x.e.name}`) ? ` (=${baseShort})` : '';
        return `${x.e.source_kind}(${x.e.name})=${x.fields.length}f${eq}`;
      })
      .join(' | ');
    if (diffs.length > 0 || exactMatchIds.size > 0) {
      schemaDiffLines.push(`- Counts: ${countsSummary}`);
      schemaDiffLines.push(...diffs.slice(0, 3));
    }
  }

  const dtoPreviewLimit = (n: number): number => (n <= 12 ? 8 : 4);
  const backendLines: string[] = backendModels.map((e) => {
    const f = parseFields(e.fields_json);
    return `- [${e.lang} model] ${e.name} (${e.rel_path}:${e.start_line}-${e.end_line}) ${formatFieldNames(f, 3)}`;
  });
  const seenBackend = new Set<string>(backendModels.map((m) => m.rel_path));
  // Surface exact-stem model/class symbols (e.g., Yii/Django/custom ActiveRecord models) automatically.
  const exactStemSyms = store.db
    .prepare(
      `SELECT f.rel_path, f.lang, s.name, s.kind, s.start_line, s.end_line
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.kind IN ('class', 'struct', 'model') AND REPLACE(LOWER(s.name), '_', '') = REPLACE(?, '_', '')
         AND f.lang IN ('php', 'python', 'go', 'rust', 'csharp', 'java', 'kotlin')
       ORDER BY f.lang, f.rel_path
       LIMIT 6`,
    )
    .all(norm) as Array<{ rel_path: string; lang: string; name: string; kind: string; start_line: number; end_line: number }>;
  for (const sym of exactStemSyms) {
    if (seenBackend.has(sym.rel_path)) continue;
    seenBackend.add(sym.rel_path);
    backendLines.push(`- [${sym.lang} ${sym.kind}] ${sym.name} (${sym.rel_path}:${sym.start_line}-${sym.end_line})`);
  }
  for (const r of refEdges) {
    if (r.lang === 'php' && !seenBackend.has(`${r.rel_path}:${r.name ?? ''}`)) {
      seenBackend.add(`${r.rel_path}:${r.name ?? ''}`);
      backendLines.push(`- [php ${r.kind ?? 'ref'}] ${r.name ?? r.rel_path} (${r.rel_path}:${r.start_line ?? 1})`);
    }
  }

  // Language-agnostic feature files matching this entity stem (skip route.ts already listed in ## Routes).
  const stemSlug = norm.replaceAll('_', '');
  const pluralSlug = stemSlug.endsWith('s') ? stemSlug : `${stemSlug}s`;
  const featureFiles = store.db
    .prepare(
      `SELECT rel_path, lang, loc, layer FROM files
       WHERE (LOWER(rel_path) LIKE ? OR LOWER(rel_path) LIKE ?)
         AND layer NOT IN ('test', 'doc', 'schema')
         AND LOWER(rel_path) NOT LIKE '%/route.%'
       ORDER BY
         CASE WHEN LOWER(rel_path) LIKE '%/service%' OR LOWER(rel_path) LIKE '%/actions%' OR LOWER(rel_path) LIKE '%/queries%' OR LOWER(rel_path) LIKE '%sync%' THEN 0
              WHEN LOWER(rel_path) LIKE 'src/features/%' THEN 1
              ELSE 2 END,
         loc DESC
       LIMIT 18`,
    )
    .all(`%/${stemSlug}%`, `%/${pluralSlug}%`) as Array<{ rel_path: string; lang: string; loc: number; layer: string }>;
  // Constant/enum owner files (e.g., src/lib/domain.ts exporting DEAL_STATUS, DEAL_TYPE, etc.)
  const constOwnerLines: string[] = [];
  if (stemSlug.length >= 3) {
    const constOwners = store.db
      .prepare(
        `SELECT f.rel_path, f.lang, f.loc, f.layer, GROUP_CONCAT(s.name, ',') AS names, COUNT(*) AS cnt
         FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE s.kind = 'constant' AND s.is_exported = 1 AND f.layer NOT IN ('test', 'doc', 'schema')
           AND (LOWER(s.name) LIKE ? OR LOWER(s.name) LIKE ?)
         GROUP BY f.id
         HAVING COUNT(*) >= 2
         ORDER BY cnt DESC, f.rel_path
         LIMIT 2`,
      )
      .all(`${stemSlug}_%`, `%_${stemSlug}_%`) as Array<{
      rel_path: string;
      lang: string;
      loc: number;
      layer: string;
      names: string;
      cnt: number;
    }>;
    for (const co of constOwners) {
      if (
        seenBackend.has(co.rel_path) ||
        dtoAndRoom.some((d) => d.rel_path === co.rel_path) ||
        aiSchemas.some((a) => a.rel_path === co.rel_path)
      ) {
        continue;
      }
      seenBackend.add(co.rel_path);
      const list = co.names.split(',').filter(Boolean);
      const preview = list.slice(0, 5).join(', ') + (list.length > 5 ? `, +${list.length - 5}` : '');
      constOwnerLines.push(`- [${co.lang} ${co.layer}] ${co.rel_path} (${co.loc}L; ${preview})`);
    }
  }
  const coreFeatureMeta: Array<{ rel_path: string; lang: string; loc: number; layer: string }> = [];
  for (const ff of featureFiles) {
    if (seenBackend.has(ff.rel_path) || dtoAndRoom.some((d) => d.rel_path === ff.rel_path) || aiSchemas.some((a) => a.rel_path === ff.rel_path)) {
      continue;
    }
    seenBackend.add(ff.rel_path);
    coreFeatureMeta.push(ff);
  }
  const coreFeatureLines = coreFeatureMeta.map((ff) => `- [${ff.lang} ${ff.layer}] ${ff.rel_path} (${ff.loc}L)`);
  // Pack remaining core/UI feature files onto 1 dense line so write/UI checklists never hide behind "+N more".
  const extraFeatureNames = coreFeatureMeta
    .slice(2)
    .map((ff) => path.basename(ff.rel_path))
    .slice(0, 6);
  const alsoLine = extraFeatureNames.length > 0 ? [`- [also] ${extraFeatureNames.join(', ')}`] : [];
  // Surface generic schema codegen / ETL / import scripts in scripts/ when present (e.g. gen_pb_types.py, insert_data.py).
  const scriptRows = store.db
    .prepare(
      `SELECT rel_path FROM files
       WHERE rel_path LIKE 'scripts/%' AND layer NOT IN ('test', 'doc')
       ORDER BY rel_path LIMIT 20`,
    )
    .all() as Array<{ rel_path: string }>;
  const dataScripts = scriptRows
    .map((r) => r.rel_path)
    .filter((rp) => /^(?:gen_|generate|insert_|seed_|import_|migrate_|parse_|sync_schema)/i.test(path.basename(rp)))
    .slice(0, 4)
    .map((rp) => {
      const bn = path.basename(rp);
      if (repoRoot) {
        try {
          const full = path.join(repoRoot, rp);
          if (fs.existsSync(full) && fs.statSync(full).size <= 64 * 1024) {
            const head = fs.readFileSync(full, 'utf8').slice(0, 2048);
            if (head.includes('0000-00-00')) return `${bn} (0000-00-00→null)`;
          }
        } catch {
          // ignore read error
        }
      }
      return bn;
    });
  const scriptLine = dataScripts.length > 0 ? [`- [scripts] ${dataScripts.join(', ')}`] : [];
  backendLines.push(...coreFeatureLines.slice(0, 2), ...constOwnerLines, ...alsoLine, ...scriptLine);

  const dtoLines: string[] = dtoAndRoom.map((e) => {
    const f = parseFields(e.fields_json);
    return `- [${e.lang} ${e.source_kind}] ${e.name} (${e.rel_path}:${e.start_line}-${e.end_line}) ${formatFieldNames(f, dtoPreviewLimit(f.length))}`;
  });
  const seenClientRef = new Set<string>(dtoAndRoom.map((d) => `${d.rel_path}:${d.name}`));
  for (const r of refEdges) {
    if ((r.lang === 'kotlin' || r.lang === 'java' || r.lang === 'ts') && r.name) {
      const k = `${r.rel_path}:${r.name}`;
      if (seenClientRef.has(k)) continue;
      if (r.kind === 'dao' || r.kind === 'composable' || r.kind === 'interface' || r.kind === 'class') {
        seenClientRef.add(k);
        dtoLines.push(`- [${r.lang} ${r.kind}] ${r.name} (${r.rel_path}:${r.start_line ?? 1})`);
      }
    }
  }

  const aiLines: string[] = aiSchemas.map((e) => {
    const f = parseFields(e.fields_json);
    return `- [ai_schema] ${e.name} (${e.rel_path}:${e.start_line}-${e.end_line}) ${formatFieldNames(f, dtoPreviewLimit(f.length))}`;
  });
  const seenAi = new Set<string>(aiSchemas.map((a) => `${a.rel_path}:${a.name}`));
  for (const t of aiTools) {
    const k = `${t.rel_path}:${t.name}`;
    if (seenAi.has(k)) continue;
    seenAi.add(k);
    aiLines.push(`- [ai_tool] ${t.name} (${t.rel_path}:${t.start_line})`);
  }

  const apiRouteLines = routeRows
    .filter((r) => !r.signature.startsWith('PAGE '))
    .map((r) => `- [${r.lang}] ${r.signature || r.name} (${r.rel_path}:${r.start_line})`);
  const pageRouteLines = routeRows
    .filter((r) => r.signature.startsWith('PAGE '))
    .map((r) => `- [${r.lang}] ${r.signature || r.name} (${r.rel_path}:${r.start_line})`);
  // Interleave top API + top PAGE route so both API endpoints and App Router route groups appear immediately.
  const routeLines = [
    ...apiRouteLines.slice(0, 1),
    ...pageRouteLines.slice(0, 1),
    ...apiRouteLines.slice(1),
    ...pageRouteLines.slice(1),
  ];
  const entPaths = [
    ...new Set([
      ...entRows.map((e) => e.rel_path),
      ...refEdges.map((r) => r.rel_path),
      ...featureFiles.map((f) => f.rel_path),
    ]),
  ];
  const entFileIds =
    entPaths.length > 0
      ? (
          store.db
            .prepare(`SELECT id FROM files WHERE rel_path IN (${entPaths.map(() => '?').join(',')})`)
            .all(...entPaths) as Array<{ id: number }>
        ).map((r) => Number(r.id))
      : [];
  const entNames = [...new Set([target.trim(), ...entRows.map((e) => e.name)])];
  const whyDocs = queryWhyDocs(store, entFileIds, entNames, [norm], 5, 110);
  const rawLinkedTests = queryLinkedTests(store, entFileIds, entPaths, entNames, [norm], 12)
    .map((l) => /^-\s+(\S+)/.exec(l)?.[1] ?? '')
    .filter(Boolean);
  const unitTests = rawLinkedTests.filter((t) => !/(?:^|\/)e2e\/|\.e2e\./i.test(t));
  let e2eTests = rawLinkedTests.filter((t) => /(?:^|\/)e2e\/|\.e2e\./i.test(t));
  // E2E suites drive the app over HTTP/UI without importing entity files directly; surface repo E2E specs too.
  if (e2eTests.length === 0) {
    const repoE2e = store.db
      .prepare("SELECT rel_path FROM files WHERE layer = 'test' AND (rel_path LIKE '%/e2e/%' OR rel_path LIKE 'e2e/%' OR lower(rel_path) LIKE '%.e2e.%') ORDER BY rel_path LIMIT 3")
      .all() as Array<{ rel_path: string }>;
    e2eTests = repoE2e.map((r) => r.rel_path);
  }
  const linkedTests: string[] = [];
  if (unitTests.length <= 2 && e2eTests.length === 0) {
    for (const ut of unitTests) linkedTests.push(`- ${ut}`);
  } else {
    if (unitTests.length > 0) {
      const unitCap = maxBytes >= 6000 ? 10 : 6;
      const byDir = new Map<string, string[]>();
      for (const u of unitTests) {
        const d = path.posix.dirname(u);
        const list = byDir.get(d) ?? [];
        list.push(path.posix.basename(u));
        byDir.set(d, list);
      }
      const primaryDir = [...byDir.entries()].sort((a, b) => b[1].length - a[1].length)[0]!;
      const extraUnit = unitTests.length - primaryDir[1].length;
      linkedTests.push(
        `- unit (${primaryDir[0]}): ${primaryDir[1].slice(0, unitCap).join(', ')}${extraUnit > 0 ? `, +${extraUnit}` : ''}`,
      );
    }
    if (e2eTests.length > 0) {
      linkedTests.push(`- e2e: ${e2eTests.slice(0, maxBytes >= 6000 ? 5 : 3).map((e) => path.posix.basename(e)).join(', ')}`);
    }
  }

  const isFrontier = maxBytes >= 6000 && Boolean(repoRoot);
  const docExcerpts = isFrontier ? readDocExcerptsFromWhyLines(repoRoot!, whyDocs, 1, 8) : [];
  const constLines: string[] = [];
  if (isFrontier && repoRoot) {
    const upperStem = norm.toUpperCase();
    const constRows = store.db
      .prepare(
        entFileIds.length > 0
          ? `SELECT DISTINCT f.rel_path, s.name, s.start_line, s.end_line
             FROM symbols s JOIN files f ON f.id = s.file_id
             WHERE s.kind = 'constant'
               AND (s.file_id IN (${entFileIds.map(() => '?').join(',')}) OR upper(s.name) LIKE ?)
               AND f.layer != 'test'
             ORDER BY length(s.name) ASC LIMIT 4`
          : `SELECT DISTINCT f.rel_path, s.name, s.start_line, s.end_line
             FROM symbols s JOIN files f ON f.id = s.file_id
             WHERE s.kind = 'constant' AND upper(s.name) LIKE ? AND f.layer != 'test'
             ORDER BY length(s.name) ASC LIMIT 4`,
      )
      .all(...(entFileIds.length > 0 ? [...entFileIds, `%${upperStem}%`] : [`%${upperStem}%`])) as Array<{
      rel_path: string;
      name: string;
      start_line: number;
      end_line: number;
    }>;
    let totalLines = 0;
    for (const cr of constRows) {
      if (totalLines >= 18 || isSecretEnvFile(cr.rel_path)) break;
      try {
        const abs = resolveSafeRepoPath(repoRoot, cr.rel_path);
        const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
        const lo = Math.max(1, Number(cr.start_line));
        const hi = Math.min(lines.length, Math.max(lo, Number(cr.end_line)), lo + Math.min(6, 18 - totalLines - 1));
        constLines.push(`### ${cr.rel_path}:${lo}-${hi} (${cr.name})`);
        for (let ln = lo; ln <= hi; ln++) {
          constLines.push(`  ${ln}: ${(lines[ln - 1] ?? '').slice(0, 130)}`);
          totalLines++;
        }
      } catch {
        // skip unreadable constant file
      }
    }
  }
  const backendMin = isFrontier ? Math.min(backendLines.length, 12) : Math.min(backendLines.length, 6);

  return packCardSections(
    `# Besra Entity: ${target} (stem: ${norm})`,
    [
      { heading: 'Schema', priority: 1, minLines: Math.min(schemaLines.length, 2), lines: schemaLines },
      { heading: 'Schema Diff', priority: 1, minLines: schemaDiffLines.length > 0 ? 2 : 0, lines: schemaDiffLines },
      { heading: 'Provider Meta', priority: 1, minLines: metaLines.length > 0 ? 1 : 0, lines: metaLines },
      { heading: 'Relations', priority: 1, minLines: 2, lines: relLines },
      { heading: 'Backend', priority: 1, minLines: backendMin, lines: backendLines },
      { heading: 'Domain Constants', priority: 2, minLines: 0, lines: constLines },
      { heading: 'DTOs & Clients', priority: 2, minLines: 1, lines: dtoLines },
      { heading: 'AI Contracts', priority: 2, minLines: 1, lines: aiLines },
      { heading: 'Why / Docs', priority: 1, minLines: Math.min(whyDocs.length, 5), lines: whyDocs },
      { heading: 'Doc Excerpts', priority: 2, minLines: 0, lines: docExcerpts },
      { heading: 'Linked Tests', priority: 1, minLines: linkedTests.length > 0 ? linkedTests.length : 0, lines: linkedTests },
      { heading: 'Routes', priority: 2, minLines: Math.min(routeLines.length, 2), lines: routeLines },
    ],
    maxBytes,
  );
}

export function queryReuse(store: BesraStore, target: string, maxBytes: number): string {
  const ftsQuery = buildSafeFtsQuery(target);
  const norm = normalizeEntityName(target);
  const ftsLines: string[] = [];
  const entityLines: string[] = [];

  if (ftsQuery) {
    try {
      const hits = store.db
        .prepare(
          `SELECT s.rel_path, s.name, s.fqn, s.signature, s.entity_fields,
                  sym.start_line, sym.end_line, sym.kind, bm25(symbols_fts) AS score
           FROM symbols_fts s
           LEFT JOIN symbols sym ON sym.id = s.symbol_id
           WHERE symbols_fts MATCH ?
           ORDER BY score ASC
           LIMIT 16`,
        )
        .all(ftsQuery) as Array<{
        rel_path: string;
        name: string;
        fqn: string;
        signature: string;
        entity_fields: string;
        start_line: number | null;
        end_line: number | null;
        kind: string | null;
      }>;
      for (const h of hits) {
        const loc = h.start_line ? `${h.start_line}-${h.end_line ?? h.start_line}` : '1';
        const extra = h.entity_fields ? ` [${h.entity_fields.split(' ').slice(0, 6).join(',')}]` : '';
        ftsLines.push(`- [${h.kind ?? 'item'}] ${h.name} (${h.rel_path}:${loc}) ${h.signature.slice(0, 64)}${extra}`);
      }
    } catch {
      // Fall through cleanly to entity LIKE lookup
    }
  }

  const ents = store.db
    .prepare(
      `SELECT e.name, e.source_kind, f.rel_path, e.start_line, e.end_line, e.fields_json
       FROM entities e JOIN files f ON f.id = e.file_id
       WHERE e.norm_name LIKE ? OR lower(e.name) LIKE lower(?) OR lower(e.fields_json) LIKE lower(?)
       ORDER BY (e.norm_name = ?) DESC, e.source_kind, f.rel_path
       LIMIT 12`,
    )
    .all(`%${norm}%`, `%${target.trim()}%`, `%${target.trim()}%`, norm) as Array<{
    name: string;
    source_kind: string;
    rel_path: string;
    start_line: number;
    end_line: number;
    fields_json: string;
  }>;

  for (const e of ents) {
    entityLines.push(
      `- [${e.source_kind}] ${e.name} (${e.rel_path}:${e.start_line}-${e.end_line}) ${formatFieldNames(parseFields(e.fields_json), 6)}`,
    );
  }

  if (ftsLines.length === 0 && entityLines.length === 0) {
    return `# Besra Reuse: ${target}\nNo existing symbols or entities matched "${target}". Safe to create new.`;
  }

  return packCardSections(
    `# Besra Reuse Check: ${target}`,
    [
      { heading: 'Existing Entities', priority: 1, minLines: 2, lines: entityLines },
      { heading: 'Matching Symbols (FTS5)', priority: 2, minLines: 3, lines: ftsLines },
    ],
    maxBytes,
  );
}

interface WhyDocCandidate {
  relPath: string;
  startLine: number;
  endLine: number;
  summary: string;
  confidence: 'extracted' | 'inferred';
  isDecision: boolean;
}

function mergeDocSpans(spans: Array<{ start: number; end: number }>): string {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const sp of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && sp.start <= prev.end + 2) {
      prev.end = Math.max(prev.end, sp.end);
    } else {
      merged.push({ ...sp });
    }
  }
  return merged
    .slice(0, 3)
    .map((m) => `${m.start}-${m.end}`)
    .join(',');
}

/**
 * Multi-signal per-file grouped doc retrieval (zero LLM cost):
 * fuses (1) explicit extracted links/@doc/applies_to, (2) per-section backtick mentions,
 * (3) BM25 FTS5 doc_sections_fts matches, and (4) 1-hop community doc links.
 * Groups by doc file so one long ADR file never crowds out other project docs.
 */
function queryWhyDocs(
  store: BesraStore,
  fileIds: readonly number[],
  symbolNames: readonly string[],
  entityNorms: readonly string[],
  maxFiles = 5,
  maxSummaryLen = 84,
): string[] {
  const relSet = new Set<string>();
  const clusterIds = new Set<number>();
  if (fileIds.length > 0) {
    const rows = store.db
      .prepare(
        `SELECT f.rel_path, c.cluster_id FROM files f
         LEFT JOIN communities c ON c.file_id = f.id
         WHERE f.id IN (${fileIds.map(() => '?').join(',')})`,
      )
      .all(...fileIds) as Array<{ rel_path: string; cluster_id: number | null }>;
    for (const r of rows) {
      relSet.add(r.rel_path.toLowerCase());
      if (r.cluster_id !== null) clusterIds.add(Number(r.cluster_id));
    }
  }

  // Signal 4: high-degree hub sibling files inside the same Leiden community (Graphify-style community-doc bridge)
  const expandedFileIds = new Set<number>(fileIds);
  if (clusterIds.size > 0 && clusterIds.size <= 4) {
    const cIds = [...clusterIds];
    const sibRows = store.db
      .prepare(
        `SELECT c.file_id AS id FROM communities c JOIN files f ON f.id = c.file_id
         WHERE c.cluster_id IN (${cIds.map(() => '?').join(',')}) AND f.layer NOT IN ('test', 'doc')
         ORDER BY c.degree DESC LIMIT 24`,
      )
      .all(...cIds) as Array<{ id: number }>;
    for (const r of sibRows) expandedFileIds.add(Number(r.id));
  }

  const nameSet = new Set(symbolNames.map((n) => n.toLowerCase()).filter(Boolean));
  const normSet = new Set(entityNorms.map((n) => n.toLowerCase()).filter(Boolean));
  const loweredNames = [...new Set([...symbolNames, ...entityNorms].map((n) => n.toLowerCase()).filter(Boolean))];

  const conditions: string[] = [];
  const params: Array<string | number> = [];
  const allFids = [...expandedFileIds];
  if (allFids.length > 0) {
    const ph = allFids.map(() => '?').join(',');
    conditions.push(`e.to_file_id IN (${ph})`);
    params.push(...allFids);
    conditions.push(`(e.from_file_id IN (${ph}) AND e.to_fqn LIKE 'doc:%')`);
    params.push(...allFids);
  }
  if (loweredNames.length > 0) {
    conditions.push(`lower(e.to_fqn) IN (${loweredNames.map(() => '?').join(',')})`);
    params.push(...loweredNames);
  }
  if (relSet.size > 0) {
    const relList = [...relSet];
    conditions.push(`lower(e.to_fqn) IN (${relList.map(() => '?').join(',')})`);
    params.push(...relList);
  }

  const docEdges =
    conditions.length > 0
      ? (store.db
          .prepare(
            `SELECT e.from_file_id, e.to_file_id, e.to_fqn, e.confidence, e.line,
                    sf.rel_path AS from_path, sf.lang AS from_lang
             FROM edges e
             JOIN files sf ON sf.id = e.from_file_id
             WHERE e.kind = 'documents' AND (${conditions.join(' OR ')})`,
          )
          .all(...params) as Array<{
          from_file_id: number;
          to_file_id: number | null;
          to_fqn: string;
          confidence: string;
          line: number;
          from_path: string;
          from_lang: string;
        }>)
      : [];

  interface SectionMatch {
    heading: string;
    summary: string;
    startLine: number;
    endLine: number;
    confidence: 'extracted' | 'inferred';
    isDecision: boolean;
    directEdge: boolean;
    rank: number;
  }
  interface FileGroup {
    relPath: string;
    hasExtracted: boolean;
    hasDirect: boolean;
    hasBacktick: boolean;
    isDecision: boolean;
    sections: Map<number, SectionMatch>;
  }

  const byFile = new Map<string, FileGroup>();
  const addFileSection = (
    docPath: string,
    sec: { heading: string; summary: string; start_line: number; end_line: number; status: string; is_decision: number },
    conf: 'extracted' | 'inferred',
    directEdge: boolean,
    backtick: boolean,
    rank: number,
  ): void => {
    // Stale-doc protection: NEVER surface deprecated sections in Why / Docs.
    if (sec.status === 'deprecated') return;
    let grp = byFile.get(docPath);
    if (!grp) {
      grp = {
        relPath: docPath,
        hasExtracted: false,
        hasDirect: false,
        hasBacktick: false,
        isDecision: false,
        sections: new Map(),
      };
      byFile.set(docPath, grp);
    }
    if (conf === 'extracted') grp.hasExtracted = true;
    if (directEdge) grp.hasDirect = true;
    if (backtick) grp.hasBacktick = true;
    if (sec.is_decision) grp.isDecision = true;
    const prev = grp.sections.get(sec.start_line);
    if (!prev || rank > prev.rank || (conf === 'extracted' && prev.confidence !== 'extracted')) {
      grp.sections.set(sec.start_line, {
        heading: sec.heading,
        summary: sec.summary,
        startLine: sec.start_line,
        endLine: sec.end_line,
        confidence: prev?.confidence === 'extracted' ? 'extracted' : conf,
        isDecision: Boolean(sec.is_decision),
        directEdge: Boolean(prev?.directEdge || directEdge),
        rank: Math.max(prev?.rank ?? 0, rank),
      });
    }
  };

  // Load doc_sections for edge-referenced markdown files
  const docPathsNeeded = new Set<string>();
  for (const e of docEdges) {
    if (e.from_lang === 'markdown') docPathsNeeded.add(e.from_path);
    else if (e.to_fqn.startsWith('doc:')) docPathsNeeded.add(e.to_fqn.slice(4).split('#')[0]!);
  }
  if (docPathsNeeded.size > 0) {
    const dpList = [...docPathsNeeded];
    const docSecs = store.db
      .prepare(
        `SELECT f.rel_path, d.heading, d.slug, d.start_line, d.end_line, d.summary, d.status, d.is_decision
         FROM doc_sections d JOIN files f ON f.id = d.file_id
         WHERE f.rel_path IN (${dpList.map(() => '?').join(',')})`,
      )
      .all(...dpList) as Array<{
      rel_path: string;
      heading: string;
      slug: string;
      start_line: number;
      end_line: number;
      summary: string;
      status: string;
      is_decision: number;
    }>;
    const secsByPath = new Map<string, typeof docSecs>();
    for (const s of docSecs) {
      const list = secsByPath.get(s.rel_path) ?? [];
      list.push(s);
      secsByPath.set(s.rel_path, list);
    }

    const pickSec = (docPath: string, hintLine: number | null, hintSlug: string) => {
      const list = secsByPath.get(docPath);
      if (!list || list.length === 0) return undefined;
      if (hintSlug) {
        const bySlug = list.find((s) => s.slug === hintSlug.toLowerCase());
        if (bySlug) return bySlug;
      }
      if (hintLine !== null) {
        const byLine = list.find((s) => hintLine >= s.start_line && hintLine <= s.end_line);
        if (byLine) return byLine;
      }
      return list.find((s) => s.status !== 'deprecated') ?? list[0];
    };

    for (const e of docEdges) {
      const conf: 'extracted' | 'inferred' = e.confidence === 'inferred' ? 'inferred' : 'extracted';
      if (e.from_lang === 'markdown') {
        const pathPart = e.to_fqn.split('#')[0]!.toLowerCase();
        const targetStem = normalizeEntityName(pathPart);
        const directFileHit = e.to_file_id !== null && fileIds.includes(Number(e.to_file_id));
        const communityFileHit = e.to_file_id !== null && expandedFileIds.has(Number(e.to_file_id));
        const nameOrNormHit = relSet.has(pathPart) || nameSet.has(pathPart) || normSet.has(targetStem);
        if (directFileHit || nameOrNormHit || communityFileHit) {
          const chosen = pickSec(e.from_path, e.line, '');
          if (chosen) {
            const rank = directFileHit ? 80 : nameOrNormHit ? (conf === 'extracted' ? 95 : 70) : 30;
            addFileSection(e.from_path, chosen, conf, directFileHit || conf === 'extracted', conf === 'inferred', rank);
          }
        }
      } else if (e.to_fqn.startsWith('doc:')) {
        const raw = e.to_fqn.slice(4);
        const hashIdx = raw.indexOf('#');
        const docPath = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
        const slug = hashIdx >= 0 ? raw.slice(hashIdx + 1) : '';
        if (fileIds.includes(Number(e.from_file_id)) || relSet.has(e.from_path.toLowerCase())) {
          const chosen = pickSec(docPath, null, slug);
          if (chosen) addFileSection(docPath, chosen, 'extracted', true, false, 110);
        }
      }
    }
  }

  // Signal 3: BM25 FTS5 search over doc_sections_fts (catches ADRs, legacy specs, & behavior docs without hyperlinks)
  const ftsTokens = new Set<string>();
  for (const n of entityNorms) {
    const clean = n.replace(/[^a-z0-9_]/gi, '').toLowerCase();
    if (clean.length >= 3) {
      ftsTokens.add(clean);
      if (!clean.endsWith('s')) ftsTokens.add(`${clean}s`);
    }
  }
  for (const s of symbolNames) {
    const clean = s.replace(/[^a-z0-9_]/gi, '').toLowerCase();
    if (clean.length >= 4 && !/^(index|route|service|queries|actions|model|schema|types?)$/.test(clean)) {
      ftsTokens.add(clean);
    }
  }
  if (ftsTokens.size > 0) {
    const ftsQuery = [...ftsTokens].slice(0, 6).map((t) => `"${t}"`).join(' OR ');
    try {
      const ftsHits = store.db
        .prepare(
          `SELECT d.rel_path, ds.heading, ds.start_line, ds.end_line, ds.summary, ds.status, ds.is_decision
           FROM doc_sections_fts d
           JOIN doc_sections ds ON ds.id = d.section_id
           WHERE doc_sections_fts MATCH ? AND ds.status != 'deprecated'
           ORDER BY ds.is_decision DESC, bm25(doc_sections_fts) ASC
           LIMIT 24`,
        )
        .all(ftsQuery) as Array<{
        rel_path: string;
        heading: string;
        start_line: number;
        end_line: number;
        summary: string;
        status: string;
        is_decision: number;
      }>;
      for (const h of ftsHits) {
        const headingMatches = [...ftsTokens].some((t) => h.heading.toLowerCase().includes(t));
        addFileSection(h.rel_path, h, 'inferred', false, false, headingMatches ? 90 : 50);
      }
    } catch {
      // Ignore FTS parse issues cleanly
    }
  }

  if (byFile.size === 0) return [];

  const hasNonReadme = [...byFile.keys()].some((p) => !/^readme\.md$/i.test(p));
  const scoreGroup = (g: FileGroup): number => {
    let score = 0;
    if (g.hasExtracted) score += 100;
    if (g.isDecision) score += 45;
    if (g.hasBacktick) score += 30;
    score += Math.min(4, g.sections.size) * 15;
    if (hasNonReadme && /^readme\.md$/i.test(g.relPath)) score -= 80;
    return score;
  };

  return [...byFile.values()]
    .sort((a, b) => scoreGroup(b) - scoreGroup(a) || a.relPath.localeCompare(b.relPath))
    .slice(0, maxFiles)
    .map((g) => {
      const secs = [...g.sections.values()].sort((a, b) => b.rank - a.rank || a.startLine - b.startLine);
      const topSecs = secs.slice(0, 3);
      const conf: 'extracted' | 'inferred' = g.hasExtracted ? 'extracted' : 'inferred';
      let desc: string;
      if (topSecs.length === 1) {
        desc = topSecs[0]!.summary;
      } else {
        const heads = [...new Set(topSecs.map((s) => s.heading.replace(/\s*\([^)]*\)\s*/g, ' ').trim()))];
        desc = heads.join('; ');
      }
      // If the top match is a container heading (no body prose of its own), widen its end span
      // AND pull concise child H3 headings (e.g. Constants, Lifecycle, _filterByTeam — in afterFind) into the summary.
      const spanList = topSecs.map((s) => ({ start: s.startLine, end: s.endLine }));
      const expandedSpans = spanList.map((sp, idx) => {
        if (idx === 0 && g.sections.size >= 1) {
          const exp = expandContainerDocSummary(store, g.relPath, sp.start, sp.end, topSecs[0]!.heading, topSecs[0]!.summary, 5);
          if (exp) {
            desc = exp.desc;
            return { start: sp.start, end: exp.endLine };
          }
        }
        return sp;
      });
      const finalSpans = mergeDocSpans(expandedSpans);
      if (desc.length > maxSummaryLen) {
        desc = `${desc.slice(0, maxSummaryLen - 3).trimEnd()}...`;
      }
      return `- [${conf}] ${g.relPath}:${finalSpans} — "${desc}"`;
    });
}

const QUIRK_HEADING_RE = /bug|quirk|caveat|gotcha|lifecycle|afterfind|beforesave|aftersave|beforedelete|filterbyteam|process|sync|legacy|parity|auth|visibility/i;

function expandContainerDocSummary(
  store: BesraStore,
  relPath: string,
  startLine: number,
  endLine: number,
  heading: string,
  summary: string,
  maxLabels = 5,
): { desc: string; endLine: number } | null {
  if (summary !== heading) return null;
  const parent = store.db
    .prepare(
      `SELECT d.level FROM doc_sections d JOIN files f ON f.id = d.file_id
       WHERE f.rel_path = ? AND d.start_line = ? LIMIT 1`,
    )
    .get(relPath, startLine) as { level: number } | undefined;
  const parentLevel = Number(parent?.level ?? 2);
  const rawChildren = store.db
    .prepare(
      `SELECT heading, level, start_line, end_line FROM doc_sections d JOIN files f ON f.id = d.file_id
       WHERE f.rel_path = ? AND d.start_line > ? AND d.start_line <= ?
       ORDER BY d.start_line ASC LIMIT 24`,
    )
    .all(relPath, startLine, endLine + 80) as Array<{ heading: string; level: number; start_line: number; end_line: number }>;
  // Stop at the next sibling/parent heading (e.g. `## Tracker`) so child topics stay scoped to this entity.
  const children: Array<{ heading: string; end_line: number }> = [];
  for (const c of rawChildren) {
    if (Number(c.level) <= parentLevel) break;
    children.push({ heading: c.heading, end_line: Number(c.end_line) });
  }
  if (children.length === 0) return null;
  const seenLabels = new Set<string>();
  const filtered: Array<{ idx: number; end: number; label: string }> = [];
  for (let i = 0; i < children.length; i++) {
    const c = children[i]!;
    const label = c.heading.replace(/:$/, '').replace(/\s*\(.*$/, '').replace(/\s*—.*$/, '').trim();
    if (!label || /^columns\b|^other\b/i.test(label) || seenLabels.has(label.toLowerCase())) continue;
    seenLabels.add(label.toLowerCase());
    filtered.push({ idx: i, end: c.end_line, label });
  }
  if (filtered.length === 0) return null;
  // Prioritize quirk/lifecycle/bug headings when there are more children than maxLabels,
  // then re-sort into original document order so the summary reads cleanly.
  const picked = [...filtered]
    .sort((a, b) => Number(QUIRK_HEADING_RE.test(b.label)) - Number(QUIRK_HEADING_RE.test(a.label)) || a.idx - b.idx)
    .slice(0, maxLabels)
    .sort((a, b) => a.idx - b.idx);
  const maxEnd = Math.max(...picked.map((c) => c.end));
  const rootLabel = heading.replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  return {
    desc: `${rootLabel}: ${picked.map((c) => c.label).join(', ')}`,
    endLine: Math.min(maxEnd, startLine + 80),
  };
}

export function queryLinkedTests(
  store: BesraStore,
  fileIds: readonly number[],
  filePaths: readonly string[],
  symbolNames: readonly string[],
  entityNorms: readonly string[],
  maxLines = 3,
): string[] {
  const testFiles = store.db
    .prepare("SELECT id, rel_path, lang FROM files WHERE layer = 'test' ORDER BY rel_path")
    .all() as Array<{ id: number; rel_path: string; lang: string }>;
  if (testFiles.length === 0) return [];

  const matched = new Map<string, { relPath: string; lang: string }>();
  if (fileIds.length > 0) {
    const importers = store.db
      .prepare(
        `SELECT DISTINCT f.rel_path, f.lang
         FROM edges e JOIN files f ON f.id = e.from_file_id
         WHERE f.layer = 'test' AND e.to_file_id IN (${fileIds.map(() => '?').join(',')})
         ORDER BY f.rel_path`,
      )
      .all(...fileIds) as Array<{ rel_path: string; lang: string }>;
    for (const r of importers) matched.set(r.rel_path, { relPath: r.rel_path, lang: r.lang });
  }

  const GENERIC_FILE_STEMS = new Set([
    'base', 'index', 'init', '__init__', 'main', 'app', 'utils', 'util', 'helpers', 'helper',
    'types', 'common', 'core', 'config', 'mod', 'lib', 'data', 'models', 'views', 'routes',
    'client', 'server', 'errors', 'exceptions', 'constants', 'types',
  ]);
  const stems = new Set<string>();
  const genericStemParents = new Map<string, Set<string>>();
  const sourceAreas = new Set<string>();
  const areaRe = /(?:^|\/)(?:models|features|modules|packages|apps|services|domains)\/([^/]+)\//i;
  for (const fp of filePaths) {
    const clean = fp.replaceAll('\\', '/');
    const segs = clean.split('/');
    const base = segs.pop()?.replace(/\.[^.]+$/, '').toLowerCase() ?? '';
    const parent = (segs.pop() ?? '').toLowerCase();
    if (base.length >= 3) {
      if (GENERIC_FILE_STEMS.has(base)) {
        if (parent.length >= 3 && !GENERIC_FILE_STEMS.has(parent)) {
          let ps = genericStemParents.get(base);
          if (!ps) {
            ps = new Set();
            genericStemParents.set(base, ps);
          }
          ps.add(parent);
        }
      } else {
        stems.add(base);
      }
    }
    const am = areaRe.exec(clean);
    if (am?.[1]) sourceAreas.add(am[1].toLowerCase());
  }
  for (const n of symbolNames) {
    if (n.length >= 4) stems.add(n.toLowerCase());
  }
  for (const n of entityNorms) {
    if (n.length >= 3) stems.add(n.toLowerCase());
  }

  for (const tf of testFiles) {
    if (matched.has(tf.rel_path)) continue;
    const cleanTest = tf.rel_path.replaceAll('\\', '/');
    const cleanTestLower = cleanTest.toLowerCase();
    const tam = areaRe.exec(cleanTest);
    // Do not link `src/models/mistral5/pack.cpp` to `tests/models/museglimmer/mx8_pack_test.cpp` via shared `pack` stem.
    if (sourceAreas.size > 0 && tam?.[1] && !sourceAreas.has(tam[1].toLowerCase())) {
      continue;
    }
    const testBase = cleanTest.split('/').pop()?.replace(/\.(?:test|spec)\.[^.]+$|\.py$|\.go$|\.cpp$|\.cc$|\.ts$|\.js$|\.php$|\.kt$/i, '').toLowerCase() ?? '';
    const testStem = testBase.replace(/^test_+|_+test$|_+spec$|test$/i, '');
    let hit = false;
    for (const stem of stems) {
      const exactMatch = testBase === stem || testStem === stem || testBase === `test_${stem}` || testBase === `${stem}_test`;
      const areaScopedMatch = sourceAreas.size > 0 && [...sourceAreas].some((a) => cleanTestLower.includes(`/${a}/`)) && testBase.includes(stem);
      if (exactMatch || areaScopedMatch) {
        matched.set(tf.rel_path, { relPath: tf.rel_path, lang: tf.lang });
        hit = true;
        break;
      }
    }
    if (!hit && genericStemParents.size > 0) {
      for (const [gStem, parents] of genericStemParents.entries()) {
        const stemMatch = testBase === gStem || testStem === gStem || testBase === `test_${gStem}` || testBase === `${gStem}_test`;
        if (stemMatch && [...parents].some((p) => cleanTestLower.includes(`/${p}/`) || cleanTestLower.includes(`/${p}_`))) {
          matched.set(tf.rel_path, { relPath: tf.rel_path, lang: tf.lang });
          break;
        }
      }
    }
  }

  const picked = [...matched.values()].slice(0, maxLines);
  const runMap = store.getTestRunStatusMap(picked.map((t) => t.relPath));
  let curStamp: string | null = null;
  if (runMap.size > 0) {
    curStamp = computeRepoTreeStamp(store.repoRoot);
    if (!curStamp) {
      try {
        const rawMeta = store.getMeta('verified_tree_stamp');
        if (rawMeta) curStamp = (JSON.parse(rawMeta) as { sha?: string }).sha ?? null;
      } catch {
        curStamp = null;
      }
    }
  }
  return picked.map((t) => {
    const rec = runMap.get(t.relPath);
    if (!rec) return `- ${t.relPath}`;
    const shaTag = rec.treeStamp ? ` @ ${rec.treeStamp.slice(0, 7)}` : '';
    const staleTag = curStamp && rec.treeStamp && rec.treeStamp !== curStamp ? '; stale' : '';
    return `- ${t.relPath} [${rec.status}${shaTag}${staleTag}]`;
  });
}

export function queryDocs(store: BesraStore, target: string, maxBytes: number): string {
  const q = target.trim();
  const qNorm = q.replaceAll('\\', '/').replace(/^\.\//, '');
  // If target names an indexed markdown file (e.g. `docs/models/mistral5.md`), show that file's section outline
  // rather than a repo-wide FTS aggregate.
  if (qNorm && (qNorm.includes('/') || /\.md$/i.test(qNorm))) {
    const docFile = store.db
      .prepare(
        `SELECT id, rel_path FROM files
         WHERE lang = 'markdown' AND (lower(rel_path) = lower(?) OR lower(rel_path) LIKE lower(?))
         ORDER BY (lower(rel_path) = lower(?)) DESC, length(rel_path) ASC LIMIT 1`,
      )
      .get(qNorm, `%/${qNorm}`, qNorm) as { id: number; rel_path: string } | undefined;
    if (docFile) {
      const fileSecs = store.db
        .prepare(
          `SELECT heading, level, start_line, end_line, summary, status, is_decision
           FROM doc_sections WHERE file_id = ? ORDER BY start_line ASC LIMIT 60`,
        )
        .all(Number(docFile.id)) as Array<{
        heading: string;
        level: number;
        start_line: number;
        end_line: number;
        summary: string;
        status: string;
        is_decision: number;
      }>;
      if (fileSecs.length > 0) {
        const secLines = fileSecs.map((s) => {
          const indent = '  '.repeat(Math.max(0, Number(s.level) - 1));
          const tag = s.status !== 'accepted' ? ` [${s.status}]` : '';
          const exp = expandContainerDocSummary(store, docFile.rel_path, s.start_line, s.end_line, s.heading, s.summary, 5);
          const endLine = exp ? exp.endLine : s.end_line;
          const summary = exp ? exp.desc : s.summary;
          return `${indent}- [H${s.level}]${tag} ${s.heading} [${s.start_line}-${endLine}]${summary && summary !== s.heading ? ` — ${summary}` : ''}`;
        });
        return packCardSections(
          `# Besra Doc: ${docFile.rel_path} (${fileSecs.length} sections)`,
          [{ heading: 'Sections', priority: 1, minLines: Math.min(fileSecs.length, 16), lines: secLines }],
          maxBytes,
        );
      }
    }
  }
  let rows: Array<{
    rel_path: string;
    heading: string;
    slug: string;
    start_line: number;
    end_line: number;
    summary: string;
    status: string;
    is_decision: number;
  }> = [];

  if (q) {
    const ftsQuery = buildSafeFtsQuery(q);
    if (ftsQuery) {
      try {
        rows = store.db
          .prepare(
            `SELECT d.rel_path, ds.heading, ds.slug, ds.start_line, ds.end_line, ds.summary, ds.status, ds.is_decision
             FROM doc_sections_fts d
             JOIN doc_sections ds ON ds.id = d.section_id
             WHERE doc_sections_fts MATCH ?
             ORDER BY ds.is_decision DESC, (ds.status != 'deprecated') DESC, d.rel_path ASC, ds.start_line ASC
             LIMIT 24`,
          )
          .all(ftsQuery) as typeof rows;
      } catch {
        rows = [];
      }
    }
    if (rows.length === 0) {
      rows = store.db
        .prepare(
          `SELECT f.rel_path, d.heading, d.slug, d.start_line, d.end_line, d.summary, d.status, d.is_decision
           FROM doc_sections d JOIN files f ON f.id = d.file_id
           WHERE lower(d.heading) LIKE lower(?) OR lower(d.summary) LIKE lower(?) OR lower(f.rel_path) LIKE lower(?)
           ORDER BY d.is_decision DESC, (d.status != 'deprecated') DESC, f.rel_path ASC, d.start_line ASC
           LIMIT 24`,
        )
        .all(`%${q}%`, `%${q}%`, `%${q}%`) as typeof rows;
    }
  } else {
    rows = store.db
      .prepare(
        `SELECT f.rel_path, d.heading, d.slug, d.start_line, d.end_line, d.summary, d.status, d.is_decision
         FROM doc_sections d JOIN files f ON f.id = d.file_id
         ORDER BY d.is_decision DESC, (d.status != 'deprecated') DESC, f.rel_path ASC, d.start_line ASC
         LIMIT 24`,
      )
      .all() as typeof rows;
  }

  if (rows.length === 0) {
    return `# Besra Docs${q ? `: ${q}` : ''}\nNo indexed docs or decisions matched${q ? ` "${q}"` : ''}.`;
  }

  const lines = rows.map((r) => {
    const kind = r.is_decision ? 'decision' : 'doc';
    const statusTag = r.status !== 'accepted' ? ` [${r.status}]` : '';
    const exp = expandContainerDocSummary(store, r.rel_path, r.start_line, r.end_line, r.heading, r.summary, 6);
    const endLine = exp ? exp.endLine : r.end_line;
    const summary = exp ? exp.desc : r.summary;
    return `- [${kind}]${statusTag} ${r.heading} (${r.rel_path}:${r.start_line}-${endLine}) — ${summary}`;
  });

  let links: Array<{ from_path: string; line: number; to_fqn: string; confidence: string }> = [];
  if (q) {
    const matchedFilePaths = [...new Set(rows.map((r) => r.rel_path))];
    if (matchedFilePaths.length > 0) {
      const ph = matchedFilePaths.map(() => '?').join(',');
      const candLinks = store.db
        .prepare(
          `SELECT sf.rel_path AS from_path, e.line, e.to_fqn, e.confidence
           FROM edges e JOIN files sf ON sf.id = e.from_file_id
           WHERE e.kind = 'documents' AND sf.rel_path IN (${ph})
           ORDER BY (e.confidence = 'extracted') DESC, sf.rel_path, e.line
           LIMIT 120`,
        )
        .all(...matchedFilePaths) as typeof links;
      const qLower = q.toLowerCase();
      links = candLinks
        .filter(
          (l) =>
            rows.some((r) => r.rel_path === l.from_path && l.line >= r.start_line && l.line <= r.end_line) ||
            l.to_fqn.toLowerCase().includes(qLower),
        )
        .slice(0, 10);
    }
  } else {
    links = store.db
      .prepare(
        `SELECT sf.rel_path AS from_path, e.line, e.to_fqn, e.confidence
         FROM edges e JOIN files sf ON sf.id = e.from_file_id
         WHERE e.kind = 'documents'
         ORDER BY (e.confidence = 'extracted') DESC, sf.rel_path, e.line
         LIMIT 10`,
      )
      .all() as typeof links;
  }
  const linkLines = links.map((l) => `- [${l.confidence}] ${l.from_path}:${l.line} -> ${l.to_fqn}`);

  return packCardSections(
    `# Besra Docs${q ? `: ${q}` : ''} (${rows.length} sections)`,
    [
      { heading: 'Decisions & Docs', priority: 1, minLines: 3, lines },
      { heading: 'Document Links', priority: 2, minLines: 0, lines: linkLines },
    ],
    maxBytes,
  );
}

export function queryPath(store: BesraStore, target: string, maxBytes: number): string {
  const parts = target.split(/\s*(?:->|=>|\bto\b)\s*/i).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) {
    return `# Besra Path\nExpected target format: "A -> B" (e.g., "DealScreen -> deals").`;
  }
  const fromQuery = parts[0]!;
  const toQuery = parts[1]!;

  const AUTH_KINDS = new Set([
    'sql_table', 'laravel_migration', 'prisma_model', 'drizzle_table', 'pocketbase_collection',
  ]);
  const AUTH_OR_ORM = new Set([...AUTH_KINDS, 'eloquent_model', 'orm_model', 'room_entity']);

  // Tiered endpoint resolution: exact file > authoritative schema entity > exact symbol > fallback entity.
  const resolveEndpoint = (raw: string): string[] => {
    const lower = raw.toLowerCase();
    const stem = normalizeEntityName(raw);

    // Tier 1: exact file path / basename
    const fileHits = store.db
      .prepare(
        `SELECT id, rel_path FROM files
         WHERE lower(rel_path) = ? OR lower(rel_path) LIKE ? LIMIT 8`,
      )
      .all(lower, `%/${lower}`) as Array<{ id: number; rel_path: string }>;
    const exactFiles = fileHits.filter((f) => {
      const fl = f.rel_path.toLowerCase();
      const base = fl.split('/').pop() ?? '';
      return fl === lower || fl.endsWith(`/${lower}`) || base === lower;
    });
    if (exactFiles.length > 0) return exactFiles.map((f) => `file:${f.id}`);

    // Tier 2: authoritative schema entity/table (so "deals" targets SQL deals table, NOT DealDto.kt!)
    const authEnts = store.db
      .prepare(
        `SELECT DISTINCT norm_name FROM entities
         WHERE source_kind IN ('sql_table','laravel_migration','prisma_model','drizzle_table','pocketbase_collection')
           AND (lower(name) = ? OR norm_name = ?) LIMIT 4`,
      )
      .all(lower, stem) as Array<{ norm_name: string }>;
    if (authEnts.length > 0) return authEnts.map((e) => `entity:${e.norm_name}`);

    // Tier 3: exact symbol name / FQN
    const symHits = store.db
      .prepare('SELECT DISTINCT file_id FROM symbols WHERE lower(name) = ? OR lower(fqn) = ? LIMIT 6')
      .all(lower, lower) as Array<{ file_id: number }>;
    if (symHits.length > 0) return symHits.map((s) => `file:${s.file_id}`);

    // Tier 4: filename without extension
    const stemFiles = store.db
      .prepare('SELECT id, rel_path FROM files WHERE lower(rel_path) LIKE ? LIMIT 10')
      .all(`%/${lower}.%`) as Array<{ id: number; rel_path: string }>;
    const matchingStemFiles = stemFiles.filter((f) => {
      const base = (f.rel_path.toLowerCase().split('/').pop() ?? '').replace(/\.[^.]+$/, '');
      return base === lower;
    });
    if (matchingStemFiles.length > 0) return matchingStemFiles.map((f) => `file:${f.id}`);

    // Tier 5: non-authoritative entity fallback
    const anyEnts = store.db
      .prepare('SELECT DISTINCT norm_name FROM entities WHERE lower(name) = ? OR norm_name = ? LIMIT 4')
      .all(lower, stem) as Array<{ norm_name: string }>;
    return anyEnts.map((e) => `entity:${e.norm_name}`);
  };

  const starts = resolveEndpoint(fromQuery);
  const goalSet = new Set(resolveEndpoint(toQuery));
  if (starts.length === 0 || goalSet.size === 0) {
    return `# Besra Path: ${fromQuery} -> ${toQuery}\nCould not resolve endpoints (start=${starts.length}, end=${goalSet.size}).`;
  }

  const fileLabelCache = new Map<number, string>();
  const getFileLabel = (fileId: number): string => {
    const cached = fileLabelCache.get(fileId);
    if (cached) return cached;
    const row = store.db.prepare('SELECT rel_path FROM files WHERE id = ?').get(fileId) as { rel_path: string } | undefined;
    const label = row?.rel_path ?? `file:${fileId}`;
    fileLabelCache.set(fileId, label);
    return label;
  };
  const entityLabelCache = new Map<string, string>();
  const getEntityLabel = (norm: string): string => {
    const cached = entityLabelCache.get(norm);
    if (cached) return cached;
    const row = store.db
      .prepare(
        `SELECT e.name, f.rel_path, e.start_line FROM entities e JOIN files f ON f.id = e.file_id
         WHERE e.norm_name = ?
           AND e.source_kind IN ('sql_table','laravel_migration','prisma_model','drizzle_table','pocketbase_collection')
         LIMIT 1`,
      )
      .get(norm) as { name: string; rel_path: string; start_line: number } | undefined;
    const label = row ? `${row.name} (${row.rel_path}:${row.start_line})` : `entity:${norm}`;
    entityLabelCache.set(norm, label);
    return label;
  };
  const labelOf = (id: string): string =>
    id.startsWith('file:') ? getFileLabel(Number(id.slice(5))) : getEntityLabel(id.slice(7));

  interface FrontierStep {
    to: string;
    kind: string;
    loc: string;
    confidence: 'extracted' | 'inferred';
  }

  // Indexed frontier-expanded BFS (max depth 5) — ZERO full-table JS scans.
  const expandFrontier = (nodeIds: readonly string[]): Map<string, FrontierStep[]> => {
    const out = new Map<string, FrontierStep[]>();
    const fileIds = nodeIds.filter((n) => n.startsWith('file:')).map((n) => Number(n.slice(5)));
    const entNorms = nodeIds.filter((n) => n.startsWith('entity:')).map((n) => n.slice(7));

    const push = (from: string, step: FrontierStep): void => {
      const list = out.get(from) ?? [];
      list.push(step);
      out.set(from, list);
    };

    if (fileIds.length > 0) {
      const ph = fileIds.map(() => '?').join(',');
      const edgeRows = store.db
        .prepare(
          `SELECT e.from_file_id, e.to_file_id, e.to_fqn, e.kind, e.confidence, e.line, f.rel_path
           FROM edges e JOIN files f ON f.id = e.from_file_id
           WHERE e.from_file_id IN (${ph}) OR e.to_file_id IN (${ph})`,
        )
        .all(...fileIds, ...fileIds) as Array<{
        from_file_id: number;
        to_file_id: number | null;
        to_fqn: string;
        kind: string;
        confidence: string;
        line: number;
        rel_path: string;
      }>;
      for (const e of edgeRows) {
        const conf: 'extracted' | 'inferred' = e.confidence === 'inferred' ? 'inferred' : 'extracted';
        const fromKey = `file:${e.from_file_id}`;
        const loc = `${e.rel_path}:${e.line}`;
        if (e.to_file_id !== null && Number(e.to_file_id) !== Number(e.from_file_id)) {
          const toKey = `file:${e.to_file_id}`;
          push(fromKey, { to: toKey, kind: e.kind, loc, confidence: conf });
          push(toKey, { to: fromKey, kind: e.kind, loc, confidence: conf });
        }
        if (e.kind === 'queries_entity' || e.kind === 'mutates_entity') {
          push(fromKey, { to: `entity:${normalizeEntityName(e.to_fqn)}`, kind: e.kind, loc, confidence: conf });
        }
      }
      const entByFile = store.db
        .prepare(
          `SELECT e.file_id, e.norm_name, e.source_kind, e.start_line, f.rel_path
           FROM entities e JOIN files f ON f.id = e.file_id
           WHERE e.file_id IN (${ph})`,
        )
        .all(...fileIds) as Array<{
        file_id: number;
        norm_name: string;
        source_kind: string;
        start_line: number;
        rel_path: string;
      }>;
      for (const e of entByFile) {
        const conf: 'extracted' | 'inferred' = AUTH_OR_ORM.has(e.source_kind) ? 'extracted' : 'inferred';
        push(`file:${e.file_id}`, {
          to: `entity:${e.norm_name}`,
          kind: e.source_kind,
          loc: `${e.rel_path}:${e.start_line}`,
          confidence: conf,
        });
      }
    }

    if (entNorms.length > 0) {
      const ph = entNorms.map(() => '?').join(',');
      const entFiles = store.db
        .prepare(
          `SELECT e.file_id, e.norm_name, e.source_kind, e.start_line, f.rel_path
           FROM entities e JOIN files f ON f.id = e.file_id
           WHERE e.norm_name IN (${ph})`,
        )
        .all(...entNorms) as Array<{
        file_id: number;
        norm_name: string;
        source_kind: string;
        start_line: number;
        rel_path: string;
      }>;
      for (const e of entFiles) {
        const conf: 'extracted' | 'inferred' = AUTH_KINDS.has(e.source_kind)
          ? 'extracted'
          : AUTH_OR_ORM.has(e.source_kind)
            ? 'extracted'
            : 'inferred';
        push(`entity:${e.norm_name}`, {
          to: `file:${e.file_id}`,
          kind: e.source_kind,
          loc: `${e.rel_path}:${e.start_line}`,
          confidence: conf,
        });
      }
      const fkRows = store.db
        .prepare(
          `SELECT r.from_norm, r.to_norm, r.cardinality, r.line, f.rel_path
           FROM entity_relations r JOIN files f ON f.id = r.source_file_id
           WHERE r.from_norm IN (${ph}) OR r.to_norm IN (${ph})`,
        )
        .all(...entNorms, ...entNorms) as Array<{
        from_norm: string;
        to_norm: string;
        cardinality: string;
        line: number;
        rel_path: string;
      }>;
      for (const r of fkRows) {
        push(`entity:${r.from_norm}`, {
          to: `entity:${r.to_norm}`,
          kind: `fk(${r.cardinality})`,
          loc: `${r.rel_path}:${r.line}`,
          confidence: 'extracted',
        });
        push(`entity:${r.to_norm}`, {
          to: `entity:${r.from_norm}`,
          kind: `fk(${r.cardinality})`,
          loc: `${r.rel_path}:${r.line}`,
          confidence: 'extracted',
        });
      }
    }

    for (const list of out.values()) {
      list.sort((a, b) => (a.confidence === b.confidence ? 0 : a.confidence === 'extracted' ? -1 : 1));
    }
    return out;
  };

  const runBfs = (
    fromNodes: readonly string[],
    targets: ReadonlySet<string>,
  ): Array<{ from: string; to: string; kind: string; loc: string; confidence: 'extracted' | 'inferred' }> | null => {
    const parent = new Map<string, { prev: string; step: FrontierStep }>();
    const visited = new Set<string>();
    let frontier: string[] = [];
    for (const s of fromNodes) {
      visited.add(s);
      frontier.push(s);
    }

    let foundGoal: string | null = null;
    for (let depth = 0; depth < 5 && frontier.length > 0 && !foundGoal; depth++) {
      const adj = expandFrontier(frontier);
      const nextFrontier: string[] = [];
      for (const cur of frontier) {
        for (const step of adj.get(cur) ?? []) {
          if (visited.has(step.to)) continue;
          visited.add(step.to);
          parent.set(step.to, { prev: cur, step });
          if (targets.has(step.to)) {
            foundGoal = step.to;
            break;
          }
          nextFrontier.push(step.to);
        }
        if (foundGoal) break;
      }
      frontier = nextFrontier;
    }

    if (!foundGoal) return null;
    const hops: Array<{ from: string; to: string; kind: string; loc: string; confidence: 'extracted' | 'inferred' }> = [];
    let cursor = foundGoal;
    while (parent.has(cursor)) {
      const entry = parent.get(cursor)!;
      hops.unshift({
        from: labelOf(entry.prev),
        to: labelOf(cursor),
        kind: entry.step.kind,
        loc: entry.step.loc,
        confidence: entry.step.confidence,
      });
      cursor = entry.prev;
    }
    return hops;
  };

  for (const s of starts) {
    if (goalSet.has(s)) {
      return `# Besra Path: ${fromQuery} -> ${toQuery}\nSame node: ${labelOf(s)} (0 hops, confidence: extracted)`;
    }
  }

  let hops = runBfs(starts, goalSet);
  let heading = `Shortest Path`;
  let note: string | null = null;
  if (!hops) {
    const revHops = runBfs([...goalSet], new Set(starts));
    if (revHops) {
      hops = revHops;
      heading = `Reverse Path (${toQuery} -> ${fromQuery})`;
      note = `No directed path from ${fromQuery} to ${toQuery}; reverse path found:`;
    }
  }
  if (!hops) {
    return `# Besra Path: ${fromQuery} -> ${toQuery}\nNo path found in indexed graph.`;
  }

  const weakest: 'extracted' | 'inferred' = hops.some((h) => h.confidence === 'inferred') ? 'inferred' : 'extracted';
  const lines = [
    ...(note ? [note] : []),
    ...hops.map((h, idx) => `${idx + 1}. ${h.from} --[${h.kind}, ${h.confidence}]--> ${h.to} (${h.loc})`),
    `Weakest hop confidence: ${weakest} (${hops.length} hop${hops.length === 1 ? '' : 's'})`,
  ];

  return packCardSections(
    `# Besra Path: ${fromQuery} -> ${toQuery}`,
    [{ heading, priority: 1, minLines: lines.length, lines }],
    maxBytes,
  );
}

export function queryFileSkeleton(
  store: BesraStore,
  target: string,
  maxBytes: number,
  opts?: { compact?: boolean; repoRoot?: string },
): string {
  const norm = target.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  const lower = norm.toLowerCase();
  const baseName = lower.split('/').pop() ?? lower;
  const matched = store.db
    .prepare(
      `SELECT id, rel_path, lang, loc, layer, parse_error FROM files
       WHERE lower(rel_path) = ? OR lower(rel_path) LIKE ? OR lower(rel_path) = ?
       ORDER BY (lower(rel_path) = ?) DESC, (lower(rel_path) LIKE ?) DESC, length(rel_path) ASC
       LIMIT 1`,
    )
    .get(lower, `%/${lower}`, baseName, lower, `%/${lower}`) as
    | { id: number; rel_path: string; lang: string; loc: number; layer: string; parse_error: string | null }
    | undefined;

  if (!matched) {
    if (opts?.repoRoot) {
      const fallback = queryUnindexedFileCard(opts.repoRoot, target, maxBytes);
      if (fallback) return fallback;
    }
    return `# Besra File: ${target}\nNo indexed file matched "${target}".`;
  }

  const compact = Boolean(opts?.compact);
  const imports = compact
    ? []
    : (store.db
        .prepare(
          `SELECT e.line, e.to_fqn, tf.rel_path AS target_path
           FROM edges e LEFT JOIN files tf ON tf.id = e.to_file_id
           WHERE e.from_file_id = ? AND e.kind = 'imports'
           ORDER BY e.line, e.to_fqn LIMIT 20`,
        )
        .all(Number(matched.id)) as Array<{ line: number; to_fqn: string; target_path: string | null }>);

  const symbols = store.db
    .prepare(
      `SELECT kind, name, signature, start_line, end_line
       FROM symbols WHERE file_id = ?
       ORDER BY start_line LIMIT 80`,
    )
    .all(Number(matched.id)) as Array<{
    kind: string;
    name: string;
    signature: string;
    start_line: number;
    end_line: number;
  }>;

  const loopIos = store.db
    .prepare('SELECT line, io_kind, snippet FROM loop_io_sites WHERE file_id = ? ORDER BY line LIMIT 8')
    .all(Number(matched.id)) as Array<{ line: number; io_kind: string; snippet: string }>;

  const sigLimit = compact ? 68 : 90;
  const sections: CardSection[] = [
    ...(compact
      ? []
      : [
          {
            heading: 'Imports',
            priority: 2,
            minLines: imports.length > 0 ? 1 : 0,
            lines: imports.map((i) => `- L${i.line}: ${i.target_path ?? i.to_fqn}`),
          },
        ]),
    {
      heading: 'Symbols',
      priority: 1,
      minLines: Math.min(symbols.length, compact ? 10 : 6),
      lines: symbols.map(
        (s) => `- [${s.kind}] ${s.name} [${s.start_line}-${s.end_line}] :: ${s.signature.replace(/\s+/g, ' ').trim().slice(0, sigLimit)}`,
      ),
    },
    {
      heading: 'Warnings',
      priority: 1,
      minLines: loopIos.length > 0 || matched.parse_error ? 1 : 0,
      lines: [
        ...(matched.parse_error ? [`- [incomplete_parse] ${matched.parse_error}; symbol list may omit definitions`] : []),
        ...loopIos.map((l) => `- [loop_io:${l.io_kind}] L${l.line}: ${l.snippet}`),
      ],
    },
  ];

  return packCardSections(
    `# Besra File: ${matched.rel_path} (${matched.lang}, ${matched.loc}L, ${matched.layer})`,
    sections,
    maxBytes,
  );
}

function readRecentGitCommits(repoRoot: string, relPath: string, limit = 4): string[] {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return [];
  try {
    const out = execFileSync(
      'git',
      ['-C', repoRoot, 'log', '-n', String(limit), '--date=short', '--format=%h %ad %s', '--', relPath],
      { encoding: 'utf8', timeout: 400, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    return out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => `- ${l.slice(0, 140)}`);
  } catch {
    return [];
  }
}

function readDocExcerptsFromWhyLines(
  repoRoot: string,
  whyLines: readonly string[],
  maxDocs = 2,
  maxLinesEach = 16,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of whyLines) {
    if (seen.size >= maxDocs) break;
    // Match `- docs/FOO.md:12-34` or `- [extracted] docs/FOO.md:12-34`
    const m = /^-\s+(?:\[[^\]]+\]\s+)?([^\s:()]+\.md)(?::(\d+)(?:-(\d+))?)?/i.exec(raw.trim());
    if (!m?.[1]) continue;
    const rel = m[1];
    const startLn = m[2] ? Math.max(1, Number.parseInt(m[2], 10)) : 1;
    const endLn = m[3] ? Math.max(startLn, Number.parseInt(m[3], 10)) : startLn + maxLinesEach - 1;
    const key = `${rel}:${startLn}`;
    if (seen.has(key) || isSecretEnvFile(rel)) continue;
    seen.add(key);
    try {
      const abs = resolveSafeRepoPath(repoRoot, rel);
      if (!fs.existsSync(abs)) continue;
      const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
      const hi = Math.min(lines.length, endLn, startLn + maxLinesEach - 1);
      out.push(`### ${rel}:${startLn}-${hi}`);
      for (let ln = startLn; ln <= hi; ln++) {
        out.push(`  ${ln}: ${(lines[ln - 1] ?? '').slice(0, 140)}`);
      }
    } catch {
      // skip unreadable doc
    }
  }
  return out;
}

function readCallerSnippets(
  store: BesraStore,
  repoRoot: string,
  targetFileId: number,
  limit = 3,
): string[] {
  const rows = store.db
    .prepare(
      `SELECT DISTINCT sf.rel_path, e.line, e.kind, e.confidence
       FROM edges e JOIN files sf ON sf.id = e.from_file_id
       WHERE e.to_file_id = ? AND e.from_file_id != ? AND e.kind IN ('calls','imports','injects_di')
         AND sf.layer != 'doc'
       ORDER BY (CASE e.confidence
         WHEN 'ipc_seam' THEN 0 WHEN 'api_route' THEN 1 WHEN 'receiver_type' THEN 2
         WHEN 'import_scope' THEN 3 WHEN 'same_file' THEN 4 WHEN 'unique_name' THEN 5
         WHEN 'fqn' THEN 6 ELSE 7 END), sf.rel_path, e.line
       LIMIT ?`,
    )
    .all(targetFileId, targetFileId, limit) as Array<{ rel_path: string; line: number; kind: string; confidence: string }>;
  const out: string[] = [];
  for (const r of rows) {
    if (isSecretEnvFile(r.rel_path)) continue;
    try {
      const abs = resolveSafeRepoPath(repoRoot, r.rel_path);
      if (!fs.existsSync(abs)) continue;
      const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
      const ln = Math.max(1, Math.min(lines.length, Number(r.line)));
      out.push(`- ${r.rel_path}:${ln} [${r.kind}/${r.confidence}] :: ${(lines[ln - 1] ?? '').trim().slice(0, 120)}`);
    } catch {
      // ignore read failure
    }
  }
  return out;
}

export function queryDirectCallers(
  store: BesraStore,
  fileId: number,
  limit = 8,
): Array<{ rel_path: string; kind: string }> {
  return store
    .stmt(
      `SELECT DISTINCT sf.rel_path, e.kind FROM edges e JOIN files sf ON sf.id = e.from_file_id
       WHERE e.to_file_id = ? AND e.from_file_id != ? AND e.kind IN ('imports','calls','injects_di')
       ORDER BY sf.rel_path LIMIT ?`,
    )
    .all(fileId, fileId, limit) as Array<{ rel_path: string; kind: string }>;
}

const SECRET_KEY_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore)$/i;

function queryUnindexedFileCard(repoRoot: string, rawTarget: string, maxBytes: number): string | null {
  let absPath: string;
  try {
    absPath = resolveSafeRepoPath(repoRoot, rawTarget);
  } catch {
    return null;
  }
  const relPath = path.relative(repoRoot, absPath).replaceAll('\\', '/');
  if (!relPath || relPath.startsWith('..') || isSecretEnvFile(relPath) || SECRET_KEY_EXT_RE.test(relPath)) {
    return null;
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > 512 * 1024) return null;
  let buf: Buffer;
  try {
    buf = fs.readFileSync(absPath);
  } catch {
    return null;
  }
  if (buf.includes(0)) return null;
  const lines = buf.toString('utf8').split(/\r?\n/);
  const preview: string[] = [];
  for (let i = 0; i < lines.length && preview.length < 25; i++) {
    const t = lines[i]!.trimEnd();
    if (!t.trim()) continue;
    preview.push(`L${i + 1}: ${t.slice(0, 120)}`);
  }
  const gitLines: string[] = [];
  if (fs.existsSync(path.join(repoRoot, '.git'))) {
    try {
      const logOut = execFileSync(
        'git',
        ['-C', repoRoot, 'log', '-n', '5', '--format=%h %cs %s', '--', relPath],
        { encoding: 'utf8', timeout: 800, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      for (const ln of logOut.split(/\r?\n/)) {
        const trimmed = ln.trim();
        if (trimmed) gitLines.push(`- ${trimmed.slice(0, 120)}`);
      }
    } catch {
      // ignore git errors
    }
  }
  return packCardSections(
    `# Besra Auto: ${relPath} (config/unindexed, ${lines.length}L)`,
    [
      { heading: 'Preview', priority: 1, minLines: Math.min(preview.length, 6), lines: preview },
      { heading: 'Recent Git History', priority: 2, minLines: Math.min(gitLines.length, 2), lines: gitLines },
    ],
    maxBytes,
  );
}

/**
 * Smart zero-choice composite card: resolves path (`A -> B`), file, entity, symbol, or area/docs
 * into a single <= 2.5 KB view with 1-hop impact, docs, and linked tests.
 */
export function queryAuto(
  store: BesraStore,
  repoRoot: string,
  target: string,
  maxBytes: number,
): string {
  const q = target.trim();
  if (!q) return queryCompact(store, repoRoot, maxBytes);
  if (q.includes('->')) return queryPath(store, q, Math.min(maxBytes, 1536));

  const lower = q.toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
  let fRow = store.db
    .prepare(
      `SELECT id, rel_path, lang, loc, layer, parse_error FROM files
       WHERE lower(rel_path) = ? OR lower(rel_path) LIKE ?
       ORDER BY (lower(rel_path) = ?) DESC LIMIT 1`,
    )
    .get(lower, `%/${lower}`, lower) as
    | { id: number; rel_path: string; lang: string; loc: number; layer: string; parse_error: string | null }
    | undefined;
  if (!fRow && (lower.includes('-') || lower.includes('_'))) {
    const normSlug = lower.replace(/[-_]/g, '');
    if (normSlug.length >= 3) {
      const candidates = store.db
        .prepare(
          `SELECT id, rel_path, lang, loc, layer, parse_error FROM files
           WHERE replace(replace(lower(rel_path), '-', ''), '_', '') LIKE ?
              OR replace(replace(lower(rel_path), '-', ''), '_', '') = ?
           ORDER BY (layer != 'test') DESC, (layer != 'doc') DESC, length(rel_path) ASC
           LIMIT 12`,
        )
        .all(`%/${normSlug}.%`, normSlug) as Array<{
        id: number;
        rel_path: string;
        lang: string;
        loc: number;
        layer: string;
        parse_error: string | null;
      }>;
      fRow = candidates.find((c) => {
        const base = path.posix.basename(c.rel_path.toLowerCase());
        const dot = base.indexOf('.');
        const stem = (dot >= 0 ? base.slice(0, dot) : base).replace(/[-_]/g, '');
        return stem === normSlug && c.layer !== 'test' && c.layer !== 'doc';
      }) ?? candidates.find((c) => {
        const base = path.posix.basename(c.rel_path.toLowerCase());
        const dot = base.indexOf('.');
        const stem = (dot >= 0 ? base.slice(0, dot) : base).replace(/[-_]/g, '');
        return stem === normSlug;
      });
    }
  }

  if (fRow) {
    const syms = store
      .stmt('SELECT kind, name, start_line, end_line, signature FROM symbols WHERE file_id = ? ORDER BY start_line LIMIT 60')
      .all(Number(fRow.id)) as Array<{ kind: string; name: string; start_line: number; end_line: number; signature: string }>;
    const callers = queryDirectCallers(store, Number(fRow.id));
    const maxFilesDefault = 5;
    const whyDocs = queryWhyDocs(store, [Number(fRow.id)], [path.basename(fRow.rel_path, path.extname(fRow.rel_path))], [], maxFilesDefault, 110);
    const linkedTests = queryLinkedTests(store, [Number(fRow.id)], [fRow.rel_path], [path.basename(fRow.rel_path, path.extname(fRow.rel_path))], [], 3);
    const coChanged = queryCoChangedFiles(store, repoRoot, fRow.rel_path, 4);
    const warnings = fRow.parse_error ? [`- [incomplete_parse] ${fRow.parse_error}; symbol list may omit definitions`] : [];
    const isFrontier = maxBytes >= 6000;
    const sourceLines: string[] = [];
    if (isFrontier && fRow.loc <= 120 && !isSecretEnvFile(fRow.rel_path)) {
      try {
        const abs = resolveSafeRepoPath(repoRoot, fRow.rel_path);
        const rawLines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
        for (let ln = 1; ln <= Math.min(rawLines.length, 120); ln++) {
          sourceLines.push(`L${ln}: ${(rawLines[ln - 1] ?? '').slice(0, 130)}`);
        }
      } catch {
        // omit on read failure
      }
    }
    const callerSnippets = isFrontier ? readCallerSnippets(store, repoRoot, Number(fRow.id), 3) : [];
    const docExcerpts = isFrontier ? readDocExcerptsFromWhyLines(repoRoot, whyDocs, 1, 8) : [];
    const recentGit = isFrontier ? readRecentGitCommits(repoRoot, fRow.rel_path, 4) : [];
    return packCardSections(
      `# Besra Auto: ${fRow.rel_path} (${fRow.lang}, ${fRow.loc}L, ${fRow.layer})`,
      [
        { heading: 'Warnings', priority: 1, minLines: warnings.length, lines: warnings },
        { heading: 'Symbols', priority: 1, minLines: Math.min(syms.length, 6), lines: syms.map((s) => `- [${s.kind}] ${s.name} [${s.start_line}-${s.end_line}] :: ${s.signature.replace(/\s+/g, ' ').trim().slice(0, 88)}`) },
        { heading: 'Direct Callers', priority: 1, minLines: Math.min(callers.length, 3), lines: callers.map((c) => `- ${c.rel_path} [${c.kind}]`) },
        { heading: 'Caller Snippets', priority: 2, minLines: 0, lines: callerSnippets },
        { heading: 'Why / Docs', priority: 2, minLines: Math.min(whyDocs.length, 3), lines: whyDocs },
        { heading: 'Doc Excerpts', priority: 2, minLines: 0, lines: docExcerpts },
        { heading: 'Linked Tests', priority: 2, minLines: 0, lines: linkedTests },
        { heading: 'Co-Changed Files', priority: 2, minLines: 0, lines: coChanged.map((c) => `- ${c.relPath} (${c.count} co-commits)`) },
        { heading: 'Recent Git Commits', priority: 2, minLines: 0, lines: recentGit },
        { heading: 'Source', priority: 2, minLines: 0, lines: sourceLines },
      ],
      maxBytes,
    );
  }

  // Non-code config/data file fallback (e.g. vercel.json, Dockerfile, adapters/chatgpt.toml)
  const unindexedCard = queryUnindexedFileCard(repoRoot, q, maxBytes);
  if (unindexedCard) return unindexedCard;

  // Entity match (only when DB/ORM providers detected)
  if (getCachedActiveProviders(store, repoRoot).length > 0) {
    const stem = normalizeEntityName(q);
    const hasEnt = store.db
      .prepare('SELECT 1 FROM entities WHERE norm_name = ? OR lower(name) = lower(?) LIMIT 1')
      .get(stem, q);
    if (hasEnt) return queryEntity(store, q, maxBytes, repoRoot);
  }

  // Exact symbol match -> signature + 1-hop callers + docs + tests
  const isQualified = q.includes('::') || q.includes('.') || q.includes('#');
  const symHit = (isQualified
    ? store
        .stmt(
          `SELECT s.id, s.file_id, f.rel_path, s.name, s.kind, s.signature, s.start_line, s.end_line
           FROM symbols s JOIN files f ON f.id = s.file_id
           WHERE lower(s.fqn) = lower(?) OR lower(s.name) = lower(?)
           ORDER BY (f.layer != 'test') DESC, (f.layer != 'doc') DESC, (lower(s.fqn) = lower(?)) DESC, s.is_exported DESC, f.rel_path ASC LIMIT 1`,
        )
        .get(q, q, q)
    : store
        .stmt(
          `SELECT s.id, s.file_id, f.rel_path, s.name, s.kind, s.signature, s.start_line, s.end_line
           FROM symbols s JOIN files f ON f.id = s.file_id
           WHERE lower(s.fqn) = lower(?) OR lower(s.name) = lower(?)
           ORDER BY (f.layer != 'test') DESC, (f.layer != 'doc') DESC, s.is_exported DESC,
                    (s.kind IN ('class','struct','interface','trait','enum')) DESC,
                    (s.name = ?) DESC, (s.end_line - s.start_line) DESC, f.rel_path ASC LIMIT 1`,
        )
        .get(q, q, q)) as
    | { id: number; file_id: number; rel_path: string; name: string; kind: string; signature: string; start_line: number; end_line: number }
    | undefined;
  if (symHit) {
    const fileId = Number(symHit.file_id);
    const expandedSymIds = expandSymbolIdsForQuery(store, symHit);
    const { total: totalSymCallers, rows: symCallers } = querySymbolCallers(store, symHit, expandedSymIds, 14);
    const symImporters = querySymbolImporters(store, repoRoot, symHit, 10);
    const importerLines =
      symImporters.length > 0
        ? [`- ${symHit.rel_path}::${symHit.name} <- ${symImporters.map((i) => `${i.rel_path}:${i.line}`).join(', ')}`]
        : [];
    const flowOps = querySymbolCallees(store, symHit, expandedSymIds, 12);
    const entityOps = flowOps.filter((o) => o.kind === 'queries_entity' || o.kind === 'mutates_entity');
    const callOps = flowOps.filter((o) => o.kind !== 'queries_entity' && o.kind !== 'mutates_entity');
    const expPh = expandedSymIds.map(() => '?').join(',');
    const loopIos = store.db
      .prepare(
        `SELECT line, io_kind, snippet FROM loop_io_sites
         WHERE symbol_id IN (${expPh}) OR (file_id = ? AND line BETWEEN ? AND ?)
         ORDER BY line LIMIT 4`,
      )
      .all(...expandedSymIds, fileId, Number(symHit.start_line), Number(symHit.end_line)) as Array<{
      line: number;
      io_kind: string;
      snippet: string;
    }>;
    const targetHasIo = symbolSpanContainsIo(repoRoot, symHit, loopIos.length > 0, entityOps.length > 0);
    const autoLoopCache = new Map<string, string[]>();
    const directCallerLines =
      symCallers.length > 0
        ? [
            ...symCallers
              .slice(0, 12)
              .map((c) =>
                formatSymbolCallerLine(
                  c,
                  symHit.name,
                  targetHasIo && isCallLineInsideLoop(repoRoot, c.rel_path, c.line, autoLoopCache),
                ),
              ),
            ...(totalSymCallers > 12 ? [`... +${totalSymCallers - 12} more callers`] : []),
          ]
        : symImporters.length > 0
          ? symImporters.map((i) => `- ${i.rel_path}:${i.line} [imports ${symHit.name}]`)
          : queryDirectCallers(store, fileId).map((c) => `- ${c.rel_path} [${c.kind}]`);
    const whyDocs = queryWhyDocs(store, [fileId], [symHit.name], [], 5, 110);
    const linkedTests = queryLinkedTests(store, [fileId], [symHit.rel_path], [symHit.name], [], 3);
    const isFrontier = maxBytes >= 6000;
    const maxInlineSpan = isFrontier ? 120 : 35;
    const sourceLines: string[] = [];
    const span = symHit.end_line - symHit.start_line + 1;
    if (symHit.start_line >= 1 && span >= 1 && span <= maxInlineSpan && !isSecretEnvFile(symHit.rel_path)) {
      try {
        const abs = resolveSafeRepoPath(repoRoot, symHit.rel_path);
        const rawLines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
        const endLn = Math.min(symHit.end_line, rawLines.length);
        for (let ln = symHit.start_line; ln <= endLn; ln++) {
          const line = (rawLines[ln - 1] ?? '').slice(0, 130);
          sourceLines.push(`L${ln}: ${line}`);
        }
      } catch {
        // omit source on read failure
      }
    }
    const callerSnippets = isFrontier
      ? symCallers.length > 0
        ? readSymbolCallerSnippets(repoRoot, symCallers, 4)
        : symImporters.length > 0
          ? readSymbolCallerSnippets(
              repoRoot,
              symImporters.map((i) => ({
                rel_path: i.rel_path,
                layer: 'core',
                line: i.line,
                kind: 'imports',
                to_fqn: symHit.name,
                confidence: 'import_scope',
                target_sym: symHit.name,
                caller_name: null,
              })),
              4,
            )
          : readCallerSnippets(store, repoRoot, fileId, 3)
      : [];
    const docExcerpts = isFrontier ? readDocExcerptsFromWhyLines(repoRoot, whyDocs, 1, 8) : [];
    const recentGit = isFrontier ? readRecentGitCommits(repoRoot, symHit.rel_path, 4) : [];
    const compactSig = symHit.signature.replace(/\s+/g, ' ').trim();
    return packCardSections(
      `# Besra Auto: ${symHit.name} (${symHit.kind} @ ${symHit.rel_path}:${symHit.start_line}-${symHit.end_line})`,
      [
        { heading: 'Definition', priority: 1, minLines: 1, lines: [`- \`${compactSig}\``] },
        {
          heading: 'Loop-I/O Warnings',
          priority: 1,
          minLines: loopIos.length,
          lines: loopIos.map((l) => `- [LOOP_IO:${l.io_kind}] L${l.line} ${l.snippet}`),
        },
        {
          heading: totalSymCallers > 0 ? `Direct Callers (${totalSymCallers})` : 'Direct Callers',
          priority: 1,
          minLines: Math.min(directCallerLines.length, 4),
          lines: directCallerLines,
        },
        { heading: 'Symbol Importers', priority: 2, minLines: importerLines.length > 0 ? 1 : 0, lines: importerLines },
        { heading: 'Caller Snippets', priority: 2, minLines: 0, lines: callerSnippets },
        {
          heading: 'Entity Reads/Writes',
          priority: 2,
          minLines: 0,
          lines: entityOps.map((e) => `- ${e.kind} -> ${e.to_fqn} (L${e.line})`),
        },
        {
          heading: 'Callees',
          priority: 2,
          minLines: Math.min(callOps.length, 3),
          lines: callOps.map((c) => formatCalleeLine(c, false)),
        },
        { heading: 'Why / Docs', priority: 2, minLines: Math.min(whyDocs.length, 3), lines: whyDocs },
        { heading: 'Doc Excerpts', priority: 2, minLines: 0, lines: docExcerpts },
        { heading: 'Linked Tests', priority: 2, minLines: 0, lines: linkedTests },
        { heading: 'Recent Git Commits', priority: 2, minLines: 0, lines: recentGit },
        { heading: 'Source', priority: 2, minLines: 0, lines: sourceLines },
      ],
      maxBytes,
    );
  }

  return queryArea(store, q, maxBytes);
}

/**
 * Transitive 2-3 hop reverse BFS impact analysis (files, tests, docs, God Node risks).
 */
export function queryImpact(
  store: BesraStore,
  repoRoot: string,
  target: string,
  maxBytes: number,
): string {
  const q = target.trim();
  let seedFileIds: number[] = [];
  let seedEntityNorms: string[] = [];

  if (q.toLowerCase() === 'git') {
    if (fs.existsSync(path.join(repoRoot, '.git'))) {
      try {
        const raw = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain'], {
          encoding: 'utf8',
          timeout: 1500,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        const dirty = raw
          .split(/\r?\n/)
          .filter((l) => l.length >= 4)
          .map((l) => l.slice(3).trim().replaceAll('\\', '/'));
        if (dirty.length > 0) {
          const rows = store.db
            .prepare(`SELECT id FROM files WHERE rel_path IN (${dirty.map(() => '?').join(',')})`)
            .all(...dirty) as Array<{ id: number }>;
          seedFileIds = rows.map((r) => Number(r.id));
        }
      } catch {
        seedFileIds = [];
      }
    }
  } else {
    const lower = q.toLowerCase();
    const stem = normalizeEntityName(q);
    const fRows = store.db
      .prepare('SELECT id, rel_path FROM files WHERE lower(rel_path) = ? OR lower(rel_path) LIKE ? LIMIT 6')
      .all(lower, `%/${lower}`) as Array<{ id: number; rel_path: string }>;
    for (const r of fRows) {
      const fl = r.rel_path.toLowerCase();
      if (fl === lower || fl.endsWith(`/${lower}`) || fl.split('/').pop() === lower) {
        seedFileIds.push(Number(r.id));
      }
    }
    if (seedFileIds.length === 0) {
      const sRows = store.db
        .prepare('SELECT DISTINCT file_id FROM symbols WHERE lower(name) = ? OR lower(fqn) = ? LIMIT 6')
        .all(lower, lower) as Array<{ file_id: number }>;
      seedFileIds = sRows.map((r) => Number(r.file_id));
    }
    const eRows = store.db
      .prepare('SELECT DISTINCT norm_name, file_id FROM entities WHERE lower(name) = ? OR norm_name = ? LIMIT 8')
      .all(lower, stem) as Array<{ norm_name: string; file_id: number }>;
    for (const r of eRows) {
      if (!seedEntityNorms.includes(r.norm_name)) seedEntityNorms.push(r.norm_name);
      if (!seedFileIds.includes(Number(r.file_id))) seedFileIds.push(Number(r.file_id));
    }
  }

  if (seedFileIds.length === 0 && seedEntityNorms.length === 0) {
    return `# Besra Impact: ${q}\nNo indexed file, symbol, or entity matched "${q}".`;
  }

  const visitedFiles = new Set<number>(seedFileIds);
  const hop1Files = new Map<number, string>();
  const hop2PlusFiles = new Map<number, number>();
  let frontier = [...seedFileIds];

  // Include direct entity consumers as Hop 1.
  if (seedEntityNorms.length > 0) {
    const ph = seedEntityNorms.map(() => '?').join(',');
    const entConsumers = store.db
      .prepare(
        `SELECT DISTINCT from_file_id, kind FROM edges
         WHERE kind IN ('queries_entity','mutates_entity') AND lower(to_fqn) IN (${ph})`,
      )
      .all(...seedEntityNorms) as Array<{ from_file_id: number; kind: string }>;
    for (const ec of entConsumers) {
      const fid = Number(ec.from_file_id);
      if (!visitedFiles.has(fid)) {
        visitedFiles.add(fid);
        hop1Files.set(fid, ec.kind);
        frontier.push(fid);
      }
    }
  }

  // Skip expanding hops 2-3 through extreme God Nodes (degree >= 25, e.g. generated pb-types.ts / auth.ts)
  // so blast radius and Affected Tests stay tightly scoped instead of pulling the whole repo.
  const hubRows = store.db
    .prepare('SELECT file_id FROM communities WHERE degree >= 25')
    .all() as Array<{ file_id: number }>;
  const godNodeIds = new Set<number>(hubRows.map((r) => Number(r.file_id)));

  for (let depth = 1; depth <= 3 && frontier.length > 0; depth++) {
    const expandFrontier = depth === 1 ? frontier : frontier.filter((fid) => !godNodeIds.has(fid));
    if (expandFrontier.length === 0) break;
    const ph = expandFrontier.map(() => '?').join(',');
    const rev = store.db
      .prepare(
        `SELECT DISTINCT from_file_id, kind FROM edges
         WHERE kind IN ('imports','calls') AND to_file_id IN (${ph})`,
      )
      .all(...expandFrontier) as Array<{ from_file_id: number; kind: string }>;
    const diRev = store.db
      .prepare(
        `SELECT DISTINCT inj.from_file_id, 'injects_di' AS kind
         FROM edges prov
         JOIN edges inj ON inj.kind = 'injects_di' AND inj.to_fqn = prov.to_fqn
         WHERE prov.kind = 'provides_di' AND prov.from_file_id IN (${ph})`,
      )
      .all(...expandFrontier) as Array<{ from_file_id: number; kind: string }>;
    const next: number[] = [];
    for (const r of [...rev, ...diRev]) {
      const fid = Number(r.from_file_id);
      if (visitedFiles.has(fid)) continue;
      visitedFiles.add(fid);
      if (depth === 1) hop1Files.set(fid, r.kind);
      else hop2PlusFiles.set(fid, depth);
      next.push(fid);
    }
    frontier = next;
  }

  const allIds = [...visitedFiles];
  const fileInfo = new Map<number, { relPath: string; layer: string; degree: number; bridge: number }>();
  if (allIds.length > 0) {
    const rows = store.db
      .prepare(
        `SELECT f.id, f.rel_path, f.layer, COALESCE(c.degree, 0) AS degree, COALESCE(c.bridge_score, 0) AS bridge
         FROM files f LEFT JOIN communities c ON c.file_id = f.id
         WHERE f.id IN (${allIds.map(() => '?').join(',')})`,
      )
      .all(...allIds) as Array<{ id: number; rel_path: string; layer: string; degree: number; bridge: number }>;
    for (const r of rows) {
      fileInfo.set(Number(r.id), { relPath: r.rel_path, layer: r.layer, degree: Number(r.degree), bridge: Number(r.bridge) });
    }
  }

  const directLines = [...hop1Files.entries()]
    .map(([id, kind]) => {
      const info = fileInfo.get(id);
      return info ? `- ${info.relPath} [${kind}]` : null;
    })
    .filter((x): x is string => x !== null)
    .slice(0, 12);
  const transLines = [...hop2PlusFiles.entries()]
    .map(([id, d]) => {
      const info = fileInfo.get(id);
      return info ? `- ${info.relPath} [hop ${d}]` : null;
    })
    .filter((x): x is string => x !== null)
    .slice(0, 10);
  const riskLines = allIds
    .map((id) => fileInfo.get(id))
    .filter((x): x is NonNullable<typeof x> => Boolean(x && x.degree >= 5))
    .sort((a, b) => b.bridge - a.bridge || b.degree - a.degree)
    .slice(0, 4)
    .map((g) => `- ${g.relPath} (deg=${g.degree}, bridge=${g.bridge})`);

  // Prioritize Affected Tests by hop distance (Hop-1 direct test dependents FIRST, then Hop-2, then stem fallback).
  const hopSortedTests: string[] = [];
  const seenTests = new Set<string>();
  const addTest = (rel: string): void => {
    if (!seenTests.has(rel)) {
      seenTests.add(rel);
      hopSortedTests.push(`- ${rel}`);
    }
  };
  for (const id of [...seedFileIds, ...hop1Files.keys()]) {
    const info = fileInfo.get(id);
    if (info && info.layer === 'test') addTest(info.relPath);
  }
  const hop2Sorted = [...hop2PlusFiles.entries()].sort((a, b) => a[1] - b[1]);
  for (const [id] of hop2Sorted) {
    const info = fileInfo.get(id);
    if (info && info.layer === 'test') addTest(info.relPath);
  }
  const nearIds = [...new Set([...seedFileIds, ...hop1Files.keys()])];
  const nearPaths = nearIds.map((id) => fileInfo.get(id)?.relPath ?? '').filter(Boolean);
  for (const lt of queryLinkedTests(store, nearIds, nearPaths, [q], seedEntityNorms, 6)) {
    const m = /^-\s+(\S+)/.exec(lt);
    if (m?.[1]) addTest(m[1]);
    else if (lt.startsWith('Run:')) hopSortedTests.push(lt);
  }
  const linkedTests = hopSortedTests.slice(0, 5);
  const whyDocs = queryWhyDocs(store, nearIds, [q], seedEntityNorms, 3, 88);
  const coChangeLines: string[] = [];
  if (seedFileIds.length === 1) {
    const seedRel = fileInfo.get(seedFileIds[0]!)?.relPath;
    if (seedRel) {
      const visitedPaths = new Set([...visitedFiles].map((id) => fileInfo.get(id)?.relPath).filter(Boolean));
      for (const cc of queryCoChangedFiles(store, repoRoot, seedRel, 6)) {
        if (visitedPaths.has(cc.relPath)) continue;
        coChangeLines.push(`- ${cc.relPath} (${cc.count} co-commits)`);
        if (coChangeLines.length >= 4) break;
      }
    }
  }

  return packCardSections(
    `# Besra Impact: ${q} (${allIds.length} files in blast radius)`,
    [
      { heading: 'Direct Dependents (Hop 1)', priority: 1, minLines: Math.min(directLines.length, 4), lines: directLines },
      { heading: 'Affected Tests', priority: 1, minLines: linkedTests.length > 0 ? 1 : 0, lines: linkedTests },
      { heading: 'God Node Risks', priority: 2, minLines: riskLines.length > 0 ? 1 : 0, lines: riskLines },
      { heading: 'Transitive Impact (Hop 2-3)', priority: 2, minLines: 0, lines: transLines },
      { heading: 'Git Co-Change Coupling', priority: 2, minLines: 0, lines: coChangeLines },
      { heading: 'Affected Docs', priority: 3, minLines: 0, lines: whyDocs },
    ],
    maxBytes,
  );
}

/**
 * Zero-LLM cross-agent Turn-1 handoff card (Claude Code <-> Codex <-> Cursor <-> Antigravity).
 */
export function queryHandoff(
  store: BesraStore,
  repoRoot: string,
  maxBytes: number,
  extraFindings: readonly string[] = [],
): string {
  let branch = 'unknown';
  let dirtyFiles: string[] = [];
  let diffStat = '';
  if (fs.existsSync(path.join(repoRoot, '.git'))) {
    try {
      branch = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      dirtyFiles = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
        .split(/\r?\n/)
        .filter((l) => l.length >= 4)
        .map((l) => l.slice(3).trim().replaceAll('\\', '/'))
        .slice(0, 14);
      diffStat = execFileSync('git', ['-C', repoRoot, 'diff', '--stat'], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      // ignore git errors
    }
  }

  let activeTaskLines: string[] = [];
  for (const name of ['handoff.md', 'active-task.md']) {
    const p = path.join(repoRoot, '.besra', name);
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = fs
        .readFileSync(p, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 6)
        .map((l) => (l.startsWith('-') ? l : `- ${l}`));
      activeTaskLines.push(...parsed);
    } catch {
      // ignore
    }
  }
  activeTaskLines = activeTaskLines.slice(0, 8);

  const decisionRows = store.db
    .prepare(
      `SELECT f.rel_path, d.heading, d.start_line, d.summary
       FROM doc_sections d JOIN files f ON f.id = d.file_id
       WHERE d.is_decision = 1 AND d.status != 'deprecated'
       ORDER BY d.id DESC LIMIT 4`,
    )
    .all() as Array<{ rel_path: string; heading: string; start_line: number; summary: string }>;

  const manifestLines = formatRuntimeManifestLines(extractRuntimeManifest(repoRoot));
  const statLines = diffStat ? diffStat.split(/\r?\n/).slice(-3).map((l) => `- ${l.trim()}`) : [];

  return packCardSections(
    `# Besra Handoff (branch: ${branch}, dirty: ${dirtyFiles.length})`,
    [
      { heading: 'Active Task', priority: 1, minLines: activeTaskLines.length > 0 ? 1 : 0, lines: activeTaskLines },
      { heading: 'In-Flight Files', priority: 1, minLines: Math.min(dirtyFiles.length, 6), lines: dirtyFiles.map((f) => `- ${f}`) },
      { heading: 'Diff Stat', priority: 2, minLines: 0, lines: statLines },
      { heading: 'Active Decisions', priority: 1, minLines: Math.min(decisionRows.length, 3), lines: decisionRows.map((d) => `- ${d.heading} (${d.rel_path}:${d.start_line}) — ${d.summary}`) },
      { heading: 'Open Findings', priority: 2, minLines: 0, lines: [...extraFindings].slice(0, 5) },
      { heading: 'Runtime & Conventions', priority: 3, minLines: 0, lines: manifestLines },
    ],
    maxBytes,
  );
}
