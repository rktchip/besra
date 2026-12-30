import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BesraStore } from '../adapters/sqlite-store.js';
import { extractRuntimeManifest } from '../extractors/manifest-extractor.js';
import { normalizeEntityName, type ExtractedEntityField } from '../extractors/protocol.js';

export interface CheckFinding {
  rule: string;
  severity: 'error' | 'warn';
  file: string;
  line: number;
  message: string;
  fix?: string;
}

const AUTHORITATIVE_KINDS = new Set([
  'sql_table',
  'laravel_migration',
  'prisma_model',
  'drizzle_table',
  'pocketbase_collection',
]);

function parseFields(json: string): ExtractedEntityField[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? (parsed as ExtractedEntityField[]) : [];
  } catch {
    return [];
  }
}

const STANDARD_LAYER_DIRS = new Set([
  'src', 'app', 'lib', 'migrations', 'prisma', 'db', 'database', 'sql', 'schema', 'schemas',
  'server', 'backend', 'frontend', 'client', 'web', 'api', 'core', 'shared', 'common',
  'packages', 'crates', 'tests', 'scripts', 'docs', 'legacy', 'pb', 'android', 'ios', 'mobile',
]);

const SUBPROJECT_MARKERS = [
  'package.json', 'pyproject.toml', 'Cargo.toml', 'composer.json', 'go.mod',
  'manage.py', 'backend/manage.py', 'prisma/schema.prisma',
];

function createSubprojectScopeResolver(repoRoot: string): (relPath: string) => string {
  const cache = new Map<string, string>();
  return (relPath: string): string => {
    const slash = relPath.indexOf('/');
    if (slash < 0) return '';
    const topDir = relPath.slice(0, slash);
    const cached = cache.get(topDir);
    if (cached !== undefined) return cached;
    let scope = '';
    if (!STANDARD_LAYER_DIRS.has(topDir.toLowerCase())) {
      const absTop = path.join(repoRoot, topDir);
      if (SUBPROJECT_MARKERS.some((m) => fs.existsSync(path.join(absTop, m)))) {
        scope = topDir;
      }
    }
    cache.set(topDir, scope);
    return scope;
  };
}

export function queryScopedRows<T>(
  store: BesraStore,
  allSql: string,
  scopedSql: (placeholders: string) => string,
  changedFiles: ReadonlySet<string> | null,
): T[] {
  if (changedFiles === null) return store.stmt(allSql).all() as T[];
  if (changedFiles.size === 0) return [];
  const ph = [...changedFiles].map(() => '?').join(',');
  return store.db.prepare(scopedSql(ph)).all(...changedFiles) as T[];
}

export function createRustTestLineChecker(repoRoot: string): (relPath: string, line: number) => boolean {
  const cache = new Map<string, Array<[number, number]>>();
  const TEST_ATTR_RE = /#\[\s*(?:cfg\(\s*(?:test\s*\)|all\(\s*test\s*,)|(?:[A-Za-z_][A-Za-z0-9_]*::)*test\s*\])/g;
  const parseRanges = (src: string): Array<[number, number]> => {
    const ranges: Array<[number, number]> = [];
    const n = src.length;
    const isCode = new Uint8Array(n);
    const lineOf = new Int32Array(n);
    let line = 1;
    let i = 0;
    while (i < n) {
      const ch = src[i]!;
      const nx = i + 1 < n ? src[i + 1]! : '';
      // Line comment
      if (ch === '/' && nx === '/') {
        while (i < n && src[i] !== '\n') { lineOf[i] = line; i++; }
        continue;
      }
      // Nested block comment
      if (ch === '/' && nx === '*') {
        let depth = 1;
        lineOf[i] = line; lineOf[i + 1] = line; i += 2;
        while (i < n && depth > 0) {
          lineOf[i] = line;
          if (src[i] === '/' && src[i + 1] === '*') { depth++; lineOf[i + 1] = line; i += 2; continue; }
          if (src[i] === '*' && src[i + 1] === '/') { depth--; lineOf[i + 1] = line; i += 2; continue; }
          if (src[i] === '\n') line++;
          i++;
        }
        continue;
      }
      // Raw string r"..." / r#"..."# (and br"..." / br#"..."#)
      if ((ch === 'r' || (ch === 'b' && nx === 'r')) && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]!))) {
        let j = ch === 'b' ? i + 2 : i + 1;
        let hashes = 0;
        while (j < n && src[j] === '#') { hashes++; j++; }
        if (j < n && src[j] === '"') {
          const closeSeq = `"${'#'.repeat(hashes)}`;
          while (i <= j) { lineOf[i] = line; i++; }
          while (i < n) {
            if (src.startsWith(closeSeq, i)) {
              for (let k = 0; k < closeSeq.length; k++) lineOf[i + k] = line;
              i += closeSeq.length;
              break;
            }
            lineOf[i] = line;
            if (src[i] === '\n') line++;
            i++;
          }
          continue;
        }
      }
      // Normal string literal
      if (ch === '"') {
        lineOf[i] = line; i++;
        while (i < n) {
          lineOf[i] = line;
          if (src[i] === '\\' && i + 1 < n) {
            lineOf[i + 1] = line;
            if (src[i + 1] === '\n') line++;
            i += 2;
            continue;
          }
          if (src[i] === '\n') line++;
          if (src[i] === '"') { i++; break; }
          i++;
        }
        continue;
      }
      // Char literal (avoid lifetimes like 'a)
      if (ch === "'") {
        const end = nx === '\\' ? i + 3 : i + 2;
        if (nx === '\\' && src[i + 2] === 'x' && i + 5 < n && src[i + 5] === "'") {
          for (let k = i; k <= i + 5; k++) lineOf[k] = line;
          i += 6;
          continue;
        }
        if (end < n && src[end] === "'" && nx !== '\n') {
          for (let k = i; k <= end; k++) lineOf[k] = line;
          i = end + 1;
          continue;
        }
      }
      isCode[i] = 1;
      lineOf[i] = line;
      if (ch === '\n') line++;
      i++;
    }
    TEST_ATTR_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TEST_ATTR_RE.exec(src)) !== null) {
      const startIdx = m.index;
      if (!isCode[startIdx]) continue;
      const attrLine = lineOf[startIdx]!;
      let k = startIdx + m[0].length;
      while (k < n && !(isCode[k] && (src[k] === '{' || src[k] === ';'))) k++;
      if (k >= n || src[k] !== '{') continue;
      let depth = 0;
      let endLine = attrLine;
      while (k < n) {
        if (isCode[k]) {
          if (src[k] === '{') depth++;
          else if (src[k] === '}') {
            depth--;
            if (depth === 0) {
              endLine = lineOf[k]!;
              break;
            }
          }
        }
        k++;
      }
      ranges.push([attrLine, endLine]);
    }
    return ranges;
  };
  return (relPath: string, line: number): boolean => {
    if (!relPath.endsWith('.rs')) return false;
    let ranges = cache.get(relPath);
    if (!ranges) {
      try {
        const abs = path.join(repoRoot, relPath);
        ranges = fs.existsSync(abs) ? parseRanges(fs.readFileSync(abs, 'utf8')) : [];
      } catch {
        ranges = [];
      }
      cache.set(relPath, ranges);
    }
    return ranges.some(([s, e]) => line >= s && line <= e);
  };
}

export function isLikelyTestSymbol(
  relPath: string,
  layer: string,
  name: string,
  startLine: number,
  isRustTestLine?: (rel: string, line: number) => boolean,
): boolean {
  if (layer === 'test') return true;
  if (isRustTestLine?.(relPath, startLine)) return true;
  return /^(?:test_|Test[A-Z]|Benchmark[A-Z]|spec_)/.test(name);
}

export function runDefaultChecks(
  store: BesraStore,
  changedFiles: ReadonlySet<string> | null,
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  const inScope = (relPath: string): boolean => changedFiles === null || changedFiles.has(relPath);

  // 1. parse_error
  const parseErrs = store
    .stmt('SELECT rel_path, parse_error FROM files WHERE parse_error IS NOT NULL ORDER BY rel_path')
    .all() as Array<{ rel_path: string; parse_error: string }>;
  for (const row of parseErrs) {
    if (!inScope(row.rel_path)) continue;
    if (row.parse_error.startsWith('partial:')) continue;
    findings.push({
      rule: 'parse_error',
      severity: 'error',
      file: row.rel_path,
      line: 1,
      message: row.parse_error,
      fix: `Fix syntax error in ${row.rel_path}`,
    });
  }

  // 2. type_duplicate (same-language DTO/model/entity sharing >= 75% field overlap; SQL-scoped by changed langs)
  let typeDupEntities: Array<{
    id: number;
    name: string;
    norm_name: string;
    source_kind: string;
    start_line: number;
    fields_json: string;
    rel_path: string;
    lang: string;
  }> = [];
  if (changedFiles !== null) {
    if (changedFiles.size > 0) {
      const cfList = [...changedFiles];
      const touchedLangs = store.db
        .prepare(
          `SELECT DISTINCT f.lang FROM entities e JOIN files f ON f.id = e.file_id
           WHERE f.rel_path IN (${cfList.map(() => '?').join(',')})
             AND e.source_kind NOT IN ('ai_schema','sql_table','laravel_migration','prisma_model','drizzle_table','pocketbase_collection')`,
        )
        .all(...cfList) as Array<{ lang: string }>;
      if (touchedLangs.length > 0) {
        typeDupEntities = store.db
          .prepare(
            `SELECT e.id, e.name, e.norm_name, e.source_kind, e.start_line, e.fields_json, f.rel_path, f.lang
             FROM entities e JOIN files f ON f.id = e.file_id
             WHERE f.lang IN (${touchedLangs.map(() => '?').join(',')})
             ORDER BY f.lang, f.rel_path, e.start_line`,
          )
          .all(...touchedLangs.map((t) => t.lang)) as typeof typeDupEntities;
      }
    }
  } else {
    typeDupEntities = store.db
      .prepare(
        `SELECT e.id, e.name, e.norm_name, e.source_kind, e.start_line, e.fields_json, f.rel_path, f.lang
         FROM entities e JOIN files f ON f.id = e.file_id
         ORDER BY f.lang, f.rel_path, e.start_line`,
      )
      .all() as typeof typeDupEntities;
  }

  const byLang = new Map<string, typeof typeDupEntities>();
  const apiDtoCountByFile = new Map<string, number>();
  for (const e of typeDupEntities) {
    if (e.source_kind === 'ai_schema' || AUTHORITATIVE_KINDS.has(e.source_kind)) continue;
    if (e.source_kind === 'api_dto') {
      apiDtoCountByFile.set(e.rel_path, (apiDtoCountByFile.get(e.rel_path) ?? 0) + 1);
    }
    const list = byLang.get(e.lang) ?? [];
    list.push(e);
    byLang.set(e.lang, list);
  }
  const rustFileLines = new Map<string, string[]>();
  const ffiEntityIds = new Set<number>();
  for (const e of typeDupEntities) {
    if (e.lang !== 'rust') continue;
    let lines = rustFileLines.get(e.rel_path);
    if (!lines) {
      try {
        const abs = path.join(store.repoRoot, e.rel_path);
        lines = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8').split(/\r?\n/) : [];
      } catch {
        lines = [];
      }
      rustFileLines.set(e.rel_path, lines);
    }
    const lo = Math.max(0, e.start_line - 4);
    for (let k = lo; k < Math.min(lines.length, e.start_line); k++) {
      if (/#\[\s*(?:napi\s*\(|repr\s*\(\s*C\s*\))/.test(lines[k]!)) {
        ffiEntityIds.add(e.id);
        break;
      }
    }
  }

  for (const list of byLang.values()) {
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      if (ffiEntityIds.has(a.id)) continue;
      const aFields = new Set(parseFields(a.fields_json).map((f) => f.name.toLowerCase()));
      if (aFields.size < 3) continue;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!;
        if (ffiEntityIds.has(b.id)) continue;
        if (!inScope(a.rel_path) && !inScope(b.rel_path)) continue;
        // Skip distinct generated DB-table DTOs inside a single schema-generated types file (e.g. pb-types.ts).
        if (a.rel_path === b.rel_path && a.source_kind === 'api_dto' && (apiDtoCountByFile.get(a.rel_path) ?? 0) >= 8) {
          continue;
        }
        // Skip cross-boundary example/test fixture mirrors against prod structs.
        if (
          a.rel_path.includes('/examples/') ||
          b.rel_path.includes('/examples/') ||
          a.rel_path.includes('/tests/') !== b.rel_path.includes('/tests/')
        ) {
          continue;
        }
        // Skip intentional Room @Entity + Kotlin DTO mirror pair
        if (
          a.norm_name === b.norm_name &&
          ((a.source_kind === 'room_entity' && b.source_kind === 'api_dto') ||
            (b.source_kind === 'room_entity' && a.source_kind === 'api_dto'))
        ) {
          continue;
        }
        const bFields = new Set(parseFields(b.fields_json).map((f) => f.name.toLowerCase()));
        if (bFields.size < 3) continue;
        let overlap = 0;
        for (const fn of aFields) {
          if (bFields.has(fn)) overlap++;
        }
        // Use Jaccard similarity |A ∩ B| / |A ∪ B| so small join tables never false-match wide entities.
        const union = aFields.size + bFields.size - overlap;
        const ratio = union > 0 ? overlap / union : 0;
        if (ratio >= 0.75) {
          const pct = Math.round(ratio * 100);
          findings.push({
            rule: 'type_duplicate',
            severity: 'warn',
            file: b.rel_path,
            line: b.start_line,
            message: `"${b.name}" shares ${pct}% field overlap with "${a.name}".`,
            fix: `reuse ${a.rel_path}:${a.start_line}`,
          });
        }
      }
    }
  }

  // 3. function_clone: (a) SQL HAVING exact norm_ast_hash match (>= 20 LOC),
  //    (b) fuzzy k-shingle near-clone via 4-band MinHash LSH (>= 16 LOC, Jaccard >= 0.78).
  //    Skip test files and pb_migrations (repetitive test setup & migration boilerplate).
  const dupHashes = store.db
    .prepare(
      `SELECT s.norm_ast_hash FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.norm_ast_hash IS NOT NULL AND s.loc >= 20
         AND f.layer != 'test' AND f.rel_path NOT LIKE '%pb_migrations/%'
       GROUP BY s.norm_ast_hash HAVING COUNT(*) > 1`,
    )
    .all() as Array<{ norm_ast_hash: string }>;

  const reportedClonePairs = new Set<string>();
  const reportedDupFns = new Set<string>();
  const recordClonePair = (aFile: string, aLine: number, aName: string, bFile: string, bLine: number, bName: string, bLoc: number, detail: string): void => {
    const dupKey = `${bFile}:${bLine}`;
    const k1 = `${aFile}:${aLine}|${dupKey}`;
    const k2 = `${dupKey}|${aFile}:${aLine}`;
    if (reportedClonePairs.has(k1) || reportedClonePairs.has(k2) || reportedDupFns.has(dupKey)) return;
    reportedClonePairs.add(k1);
    reportedDupFns.add(dupKey);
    findings.push({
      rule: 'function_clone',
      severity: 'warn',
      file: bFile,
      line: bLine,
      message: `"${bName}" (${bLoc} LOC) duplicates "${aName}" (${detail}).`,
      fix: `reuse/extract ${aFile}:${aLine}`,
    });
  };

  const isInRustTest = createRustTestLineChecker(store.repoRoot);
  if (dupHashes.length > 0) {
    const hashStmt = store.db.prepare(
      `SELECT s.name, s.start_line, s.norm_ast_hash, s.loc, f.rel_path
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.norm_ast_hash = ? AND s.loc >= 20
         AND f.layer != 'test' AND f.rel_path NOT LIKE '%pb_migrations/%'
       ORDER BY f.rel_path, s.start_line`,
    );
    for (const h of dupHashes) {
      const group = (hashStmt.all(h.norm_ast_hash) as Array<{
        name: string;
        start_line: number;
        norm_ast_hash: string;
        loc: number;
        rel_path: string;
      }>).filter((g) => !isInRustTest(g.rel_path, g.start_line));
      if (group.length < 2) continue;
      const base = group[0]!;
      for (let i = 1; i < group.length; i++) {
        const dup = group[i]!;
        if (!inScope(dup.rel_path) && !inScope(base.rel_path)) continue;
        recordClonePair(base.rel_path, base.start_line, base.name, dup.rel_path, dup.start_line, dup.name, dup.loc, `ast=${h.norm_ast_hash}`);
      }
    }
  }

  // Fuzzy k-shingle near-clone detection (catches renamed/slightly-modified vibe-coded clones).
  const jaccardSets = (a: readonly string[], b: readonly string[]): number => {
    const setA = new Set(a);
    let inter = 0;
    for (const x of b) if (setA.has(x)) inter++;
    const union = setA.size + b.length - inter;
    return union > 0 ? inter / union : 0;
  };
  const fuzzyTargets = (changedFiles !== null
    ? (store.db
        .prepare(
          `SELECT s.id, s.name, s.start_line, s.loc, s.shingles_json, s.lsh_bands, f.rel_path
           FROM symbols s JOIN files f ON f.id = s.file_id
           WHERE s.shingles_json IS NOT NULL AND s.lsh_bands IS NOT NULL AND s.loc >= 16
             AND f.layer != 'test' AND f.rel_path NOT LIKE '%pb_migrations/%'
             AND f.rel_path IN (${[...changedFiles].map(() => '?').join(',') || "''"})`,
        )
        .all(...(changedFiles.size > 0 ? [...changedFiles] : [])) as Array<{
        id: number; name: string; start_line: number; loc: number; shingles_json: string; lsh_bands: string; rel_path: string;
      }>)
    : (store.db
        .prepare(
          `SELECT s.id, s.name, s.start_line, s.loc, s.shingles_json, s.lsh_bands, f.rel_path
           FROM symbols s JOIN files f ON f.id = s.file_id
           WHERE s.shingles_json IS NOT NULL AND s.lsh_bands IS NOT NULL AND s.loc >= 16
             AND f.layer != 'test' AND f.rel_path NOT LIKE '%pb_migrations/%'
           ORDER BY f.rel_path, s.start_line`,
        )
        .all() as Array<{
        id: number; name: string; start_line: number; loc: number; shingles_json: string; lsh_bands: string; rel_path: string;
      }>)).filter((r) => !isInRustTest(r.rel_path, r.start_line));

  if (fuzzyTargets.length > 0) {
    let allBandRows: typeof fuzzyTargets;
    if (changedFiles === null) {
      allBandRows = fuzzyTargets;
    } else {
      // Push LSH band tokens into SQL LIKE filter so scoped checks never load all 5,000+ shingle blobs.
      const bandTokens = [...new Set(fuzzyTargets.flatMap((t) => t.lsh_bands.split(' ').filter(Boolean)))].slice(0, 48);
      if (bandTokens.length === 0) {
        allBandRows = fuzzyTargets;
      } else {
        const likeClause = bandTokens.map(() => 's.lsh_bands LIKE ?').join(' OR ');
        allBandRows = (store.db
          .prepare(
            `SELECT s.id, s.name, s.start_line, s.loc, s.shingles_json, s.lsh_bands, f.rel_path
             FROM symbols s JOIN files f ON f.id = s.file_id
             WHERE s.shingles_json IS NOT NULL AND s.lsh_bands IS NOT NULL AND s.loc >= 16
               AND f.layer != 'test' AND f.rel_path NOT LIKE '%pb_migrations/%'
               AND (${likeClause})
             LIMIT 400`,
          )
          .all(...bandTokens.map((b) => `%${b}%`)) as typeof fuzzyTargets).filter((r) => !isInRustTest(r.rel_path, r.start_line));
      }
    }
    const bandBuckets = new Map<string, typeof fuzzyTargets>();
    for (const row of allBandRows) {
      for (const b of row.lsh_bands.split(' ')) {
        if (!b) continue;
        const arr = bandBuckets.get(b) ?? [];
        arr.push(row);
        bandBuckets.set(b, arr);
      }
    }
    const parsedShingles = new Map<number, string[]>();
    const getSh = (row: (typeof fuzzyTargets)[number]): string[] => {
      const c = parsedShingles.get(Number(row.id));
      if (c) return c;
      try {
        const arr = JSON.parse(row.shingles_json) as string[];
        parsedShingles.set(Number(row.id), arr);
        return arr;
      } catch {
        return [];
      }
    };
    for (const t of fuzzyTargets) {
      const cands = new Set<(typeof fuzzyTargets)[number]>();
      for (const b of t.lsh_bands.split(' ')) {
        const bucket = bandBuckets.get(b);
        if (!bucket || bucket.length > 48) continue;
        for (const c of bucket) {
          if (Number(c.id) !== Number(t.id)) cands.add(c);
        }
      }
      if (cands.size === 0) continue;
      const shA = getSh(t);
      if (shA.length < 4) continue;
      for (const c of cands) {
        const shB = getSh(c);
        if (shB.length < 4) continue;
        const sim = jaccardSets(shA, shB);
        if (sim >= 0.78) {
          const pct = Math.round(sim * 100);
          // Report the later file:line as duplicate for deterministic output.
          const tFirst = t.rel_path < c.rel_path || (t.rel_path === c.rel_path && t.start_line <= c.start_line);
          const base = tFirst ? t : c;
          const dup = tFirst ? c : t;
          recordClonePair(base.rel_path, base.start_line, base.name, dup.rel_path, dup.start_line, dup.name, dup.loc, `~${pct}% similar`);
        }
      }
    }
  }

  // 4. cycle (scoped SQL-driven DFS starting from changed files when scope='changed')
  const reportedCycles = new Set<string>();
  if (changedFiles !== null && changedFiles.size > 0) {
    const startList = [...changedFiles];
    const startRows = store.db
      .prepare(`SELECT id, rel_path FROM files WHERE rel_path IN (${startList.map(() => '?').join(',')})`)
      .all(...startList) as Array<{ id: number; rel_path: string }>;
    const outStmt = store.db.prepare(
      `SELECT DISTINCT dst.id, dst.rel_path
       FROM edges e JOIN files dst ON dst.id = e.to_file_id
       WHERE e.from_file_id = ? AND e.kind = 'imports' AND e.confidence != 'type_only'
         AND e.to_file_id IS NOT NULL AND e.from_file_id != e.to_file_id`,
    );
    const outCache = new Map<number, Array<{ id: number; rel_path: string }>>();
    const getOut = (fid: number) => {
      const c = outCache.get(fid);
      if (c) return c;
      const rows = outStmt.all(fid) as Array<{ id: number; rel_path: string }>;
      outCache.set(fid, rows);
      return rows;
    };
    const visitedIds = new Set<number>();
    const onStackIds = new Set<number>();
    const stackPaths: string[] = [];
    const stackIds: number[] = [];
    const dfsScoped = (fid: number, rel: string, depth: number): void => {
      if (depth > 32) return;
      visitedIds.add(fid);
      onStackIds.add(fid);
      stackIds.push(fid);
      stackPaths.push(rel);
      for (const nxt of getOut(fid)) {
        if (!visitedIds.has(Number(nxt.id))) {
          dfsScoped(Number(nxt.id), nxt.rel_path, depth + 1);
        } else if (onStackIds.has(Number(nxt.id))) {
          const idx = stackIds.indexOf(Number(nxt.id));
          const cycle = stackPaths.slice(idx);
          const canonical = [...cycle].sort().join('->');
          if (!reportedCycles.has(canonical) && cycle.some((f) => inScope(f))) {
            reportedCycles.add(canonical);
            findings.push({
              rule: 'cycle',
              severity: 'error',
              file: cycle[0]!,
              line: 1,
              message: `Circular import detected: ${[...cycle, nxt.rel_path].join(' -> ')}`,
              fix: 'Break circular dependency by extracting shared types/helpers.',
            });
          }
        }
      }
      stackIds.pop();
      stackPaths.pop();
      onStackIds.delete(fid);
    };
    for (const sr of startRows) {
      if (!visitedIds.has(Number(sr.id))) dfsScoped(Number(sr.id), sr.rel_path, 0);
    }
  } else {
    const impEdges = store.db
      .prepare(
        `SELECT src.rel_path AS from_path, dst.rel_path AS to_path
         FROM edges e
         JOIN files src ON src.id = e.from_file_id
         JOIN files dst ON dst.id = e.to_file_id
         WHERE e.kind = 'imports' AND e.confidence != 'type_only' AND e.from_file_id != e.to_file_id
         ORDER BY src.rel_path, dst.rel_path`,
      )
      .all() as Array<{ from_path: string; to_path: string }>;

    const adj = new Map<string, string[]>();
    for (const e of impEdges) {
      const list = adj.get(e.from_path) ?? [];
      if (!list.includes(e.to_path)) list.push(e.to_path);
      adj.set(e.from_path, list);
    }
    const visited = new Set<string>();
    const onStack = new Set<string>();
    const stack: string[] = [];

    const dfs = (node: string): void => {
      visited.add(node);
      onStack.add(node);
      stack.push(node);
      for (const next of adj.get(node) ?? []) {
        if (!visited.has(next)) {
          dfs(next);
        } else if (onStack.has(next)) {
          const startIdx = stack.indexOf(next);
          const cycle = stack.slice(startIdx);
          const canonical = [...cycle].sort().join('->');
          if (!reportedCycles.has(canonical) && cycle.some((f) => inScope(f))) {
            reportedCycles.add(canonical);
            findings.push({
              rule: 'cycle',
              severity: 'error',
              file: cycle[0]!,
              line: 1,
              message: `Circular import detected: ${[...cycle, next].join(' -> ')}`,
              fix: 'Break circular dependency by extracting shared types/helpers.',
            });
          }
        }
      }
      stack.pop();
      onStack.delete(node);
    };
    for (const node of adj.keys()) {
      if (!visited.has(node)) dfs(node);
    }
  }

  // 5. loop_io (SQL-scoped when changed)
  const loopRows = queryScopedRows<{ rel_path: string; line: number; io_kind: string; snippet: string }>(
    store,
    `SELECT f.rel_path, l.line, l.io_kind, l.snippet FROM loop_io_sites l JOIN files f ON f.id = l.file_id ORDER BY f.rel_path, l.line`,
    (ph) => `SELECT f.rel_path, l.line, l.io_kind, l.snippet FROM loop_io_sites l JOIN files f ON f.id = l.file_id WHERE f.rel_path IN (${ph}) ORDER BY f.rel_path, l.line`,
    changedFiles,
  );
  for (const l of loopRows) {
    findings.push({
      rule: 'loop_io',
      severity: 'warn',
      file: l.rel_path,
      line: l.line,
      message: `Potential N+1 (${l.io_kind}) inside loop: ${l.snippet}`,
      fix: 'Eager-load or batch query outside the loop.',
    });
  }

  // 6. schema_drift (authoritative schemas vs linked ORM / DTO / Room / AI contracts; SQL-scoped by touched norm_names)
  let driftEntities: typeof typeDupEntities = [];
  if (changedFiles !== null) {
    if (changedFiles.size > 0) {
      const cfList = [...changedFiles];
      const touchedNorms = store.db
        .prepare(
          `SELECT DISTINCT e.norm_name FROM entities e JOIN files f ON f.id = e.file_id
           WHERE f.rel_path IN (${cfList.map(() => '?').join(',')})`,
        )
        .all(...cfList) as Array<{ norm_name: string }>;
      if (touchedNorms.length > 0) {
        driftEntities = store.db
          .prepare(
            `SELECT e.id, e.name, e.norm_name, e.source_kind, e.start_line, e.fields_json, f.rel_path, f.lang
             FROM entities e JOIN files f ON f.id = e.file_id
             WHERE e.norm_name IN (${touchedNorms.map(() => '?').join(',')})
             ORDER BY f.lang, f.rel_path, e.start_line`,
          )
          .all(...touchedNorms.map((t) => t.norm_name)) as typeof typeDupEntities;
      }
    }
  } else {
    driftEntities = store.db
      .prepare(
        `SELECT e.id, e.name, e.norm_name, e.source_kind, e.start_line, e.fields_json, f.rel_path, f.lang
         FROM entities e JOIN files f ON f.id = e.file_id
         ORDER BY f.lang, f.rel_path, e.start_line`,
      )
      .all() as typeof typeDupEntities;
  }

  const entByNorm = new Map<string, typeof driftEntities>();
  for (const e of driftEntities) {
    const g = entByNorm.get(e.norm_name) ?? [];
    g.push(e);
    entByNorm.set(e.norm_name, g);
  }

  const getSubprojectScope = createSubprojectScopeResolver(store.repoRoot);

  for (const [normName, group] of entByNorm) {
    const auths = group.filter((e) => AUTHORITATIVE_KINDS.has(e.source_kind));
    if (auths.length === 0) continue;

    // Collect fields referenced across non-AI DTO/model layers so renamed columns
    // propagate into ai_schema drift checks while ignoring AI-only fields (e.g. risk_level).
    const dtoModelFields = new Set<string>();
    for (const c of group) {
      if (!AUTHORITATIVE_KINDS.has(c.source_kind) && c.source_kind !== 'ai_schema') {
        for (const f of parseFields(c.fields_json)) {
          dtoModelFields.add(f.name.toLowerCase());
        }
      }
    }

    const consumers = group.filter((e) => !AUTHORITATIVE_KINDS.has(e.source_kind));
    const schemaChanged = auths.some((a) => inScope(a.rel_path));

    for (const consumer of consumers) {
      if (!schemaChanged && !inScope(consumer.rel_path)) continue;
      const consumerScope = getSubprojectScope(consumer.rel_path);
      const compatibleAuths = auths.filter((a) => {
        const authScope = getSubprojectScope(a.rel_path);
        return authScope === '' || consumerScope === '' || authScope === consumerScope;
      });
      if (compatibleAuths.length === 0) continue;
      const authFieldNames = new Set<string>();
      const authSources: string[] = [];
      for (const a of compatibleAuths) {
        authSources.push(`${a.rel_path}:${a.start_line}`);
        for (const f of parseFields(a.fields_json)) {
          authFieldNames.add(f.name.toLowerCase());
        }
      }
      const authRef = authSources[0]!;
      const fields = parseFields(consumer.fields_json);
      const isToolInput = /_TOOL$/i.test(consumer.name);

      for (const f of fields) {
        // PHPDoc @property annotations routinely declare virtual getters/computed attributes; skip in schema_drift.
        if (typeof f.type === 'string' && f.type.startsWith('phpdoc:')) continue;
        const lower = f.name.toLowerCase();
        // Allow canonical `<entity>_id` alias for primary key `id`.
        if (lower === `${normName}_id` && authFieldNames.has('id')) continue;
        if (authFieldNames.has(lower)) continue;

        if (consumer.source_kind === 'ai_schema') {
          const sharedWithDto = dtoModelFields.has(lower);
          const requiredToolField = isToolInput && f.required;
          if (!sharedWithDto && !requiredToolField) continue;
        }

        findings.push({
          rule: 'schema_drift',
          severity: 'error',
          file: consumer.rel_path,
          line: consumer.start_line,
          message: `Field "${f.name}" on "${consumer.name}" (${consumer.source_kind}) is missing from schema "${normName}".`,
          fix: `Sync with ${authRef}`,
        });
      }
    }
  }

  // 7. doc_drift (explicit confidence='extracted' doc <-> code links only; excludes deprecated docs)
  const docEdges = store.db
    .prepare(
      `SELECT e.line, e.to_fqn, src.rel_path AS from_path, src.lang AS from_lang
       FROM edges e
       JOIN files src ON src.id = e.from_file_id
       WHERE e.kind = 'documents' AND e.confidence = 'extracted'
       ORDER BY src.rel_path, e.line`,
    )
    .all() as Array<{ line: number; to_fqn: string; from_path: string; from_lang: string }>;

  if (docEdges.length > 0) {
    const fileSet = new Set(
      (store.db.prepare('SELECT rel_path FROM files').all() as Array<{ rel_path: string }>).map((r) => r.rel_path),
    );
    const allSyms = store.db
      .prepare('SELECT f.rel_path, s.name, s.fqn FROM symbols s JOIN files f ON f.id = s.file_id')
      .all() as Array<{ rel_path: string; name: string; fqn: string }>;
    const symNames = new Set<string>();
    const changedSymNames = new Set<string>();
    const symsByFile = new Map<string, Set<string>>();
    for (const s of allSyms) {
      symNames.add(s.name.toLowerCase());
      symNames.add(s.fqn.toLowerCase());
      if (inScope(s.rel_path)) {
        changedSymNames.add(s.name.toLowerCase());
        changedSymNames.add(s.fqn.toLowerCase());
      }
      const bucket = symsByFile.get(s.rel_path) ?? new Set<string>();
      bucket.add(s.name.toLowerCase());
      bucket.add(s.fqn.toLowerCase());
      symsByFile.set(s.rel_path, bucket);
    }
    const entityNames = new Set<string>();
    const changedEntityNames = new Set<string>();
    const allEntNames = store.db
      .prepare('SELECT DISTINCT e.name, e.norm_name, f.rel_path FROM entities e JOIN files f ON f.id = e.file_id')
      .all() as Array<{ name: string; norm_name: string; rel_path: string }>;
    for (const e of allEntNames) {
      entityNames.add(e.name.toLowerCase());
      entityNames.add(e.norm_name.toLowerCase());
      if (inScope(e.rel_path)) {
        changedEntityNames.add(e.name.toLowerCase());
        changedEntityNames.add(e.norm_name.toLowerCase());
      }
    }
    const docSecs = store.db
      .prepare(
        `SELECT f.rel_path, d.slug, d.start_line, d.end_line, d.status
         FROM doc_sections d JOIN files f ON f.id = d.file_id`,
      )
      .all() as Array<{ rel_path: string; slug: string; start_line: number; end_line: number; status: string }>;
    const secsByFile = new Map<string, typeof docSecs>();
    for (const ds of docSecs) {
      const list = secsByFile.get(ds.rel_path) ?? [];
      list.push(ds);
      secsByFile.set(ds.rel_path, list);
    }
    const isDeprecatedDocLine = (relPath: string, line: number): boolean => {
      const list = secsByFile.get(relPath);
      if (!list || list.length === 0) return false;
      const containing = list.find((s) => line >= s.start_line && line <= s.end_line);
      if (containing) return containing.status === 'deprecated';
      return list[0]!.status === 'deprecated';
    };

    for (const de of docEdges) {
      const isCodeToDoc = de.to_fqn.startsWith('doc:');
      const rawTarget = isCodeToDoc ? de.to_fqn.slice(4) : de.to_fqn;
      const hashIdx = rawTarget.indexOf('#');
      const pathPart = (hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget).replaceAll('\\', '/');
      const anchor = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1) : '';

      // Skip links originating from deprecated doc sections.
      if (de.from_lang === 'markdown' && isDeprecatedDocLine(de.from_path, de.line)) {
        continue;
      }

      const lowerTarget = pathPart.toLowerCase();
      const targetStem = normalizeEntityName(pathPart);
      const relevant =
        inScope(de.from_path) ||
        inScope(pathPart) ||
        (changedFiles !== null &&
          !isCodeToDoc &&
          !pathPart.includes('/') &&
          !pathPart.includes('.') &&
          (changedSymNames.has(lowerTarget) ||
            changedEntityNames.has(lowerTarget) ||
            changedEntityNames.has(targetStem)));
      if (!relevant) continue;

      if (isCodeToDoc) {
        if (!fileSet.has(pathPart) && !fs.existsSync(path.join(store.repoRoot, pathPart))) {
          findings.push({
            rule: 'doc_drift',
            severity: 'warn',
            file: de.from_path,
            line: de.line,
            message: `@doc target "${rawTarget}" does not exist.`,
            fix: `update doc reference ${de.from_path}:${de.line}`,
          });
        } else if (anchor) {
          const docList = secsByFile.get(pathPart) ?? [];
          if (!docList.some((s) => s.slug === anchor.toLowerCase())) {
            findings.push({
              rule: 'doc_drift',
              severity: 'warn',
              file: de.from_path,
              line: de.line,
              message: `@doc anchor "#${anchor}" not found in "${pathPart}".`,
              fix: `update doc reference ${de.from_path}:${de.line}`,
            });
          }
        }
        continue;
      }

      const looksLikePath = pathPart.includes('/') || pathPart.startsWith('.') || /\.[A-Za-z0-9]{1,16}$/.test(pathPart);
      if (looksLikePath) {
        const exists = fileSet.has(pathPart) || fs.existsSync(path.join(store.repoRoot, pathPart));
        if (!exists) {
          findings.push({
            rule: 'doc_drift',
            severity: 'warn',
            file: de.from_path,
            line: de.line,
            message: `Doc link target "${pathPart}" was deleted or renamed.`,
            fix: `update doc reference ${de.from_path}:${de.line}`,
          });
        } else if (anchor) {
          const fileSyms = symsByFile.get(pathPart);
          const fileDocSecs = secsByFile.get(pathPart);
          const lowerAnchor = anchor.toLowerCase();
          const hasAnchor =
            (fileSyms && (fileSyms.has(lowerAnchor) || [...fileSyms].some((s) => s.endsWith(`#${lowerAnchor}`) || s.endsWith(`.${lowerAnchor}`)))) ||
            (fileDocSecs && fileDocSecs.some((s) => s.slug === lowerAnchor));
          if ((fileSyms || fileDocSecs) && !hasAnchor) {
            findings.push({
              rule: 'doc_drift',
              severity: 'warn',
              file: de.from_path,
              line: de.line,
              message: `Doc anchor "#${anchor}" not found in "${pathPart}".`,
              fix: `update doc reference ${de.from_path}:${de.line}`,
            });
          }
        }
      } else {
        const lower = pathPart.toLowerCase();
        const stem = normalizeEntityName(pathPart);
        const found =
          symNames.has(lower) ||
          entityNames.has(lower) ||
          entityNames.has(stem) ||
          fs.existsSync(path.join(store.repoRoot, pathPart)) ||
          [...fileSet].some((f) => path.basename(f).toLowerCase() === lower || path.basename(f, path.extname(f)).toLowerCase() === lower);
        if (!found) {
          findings.push({
            rule: 'doc_drift',
            severity: 'warn',
            file: de.from_path,
            line: de.line,
            message: `Doc reference "${pathPart}" no longer matches any symbol, entity, or file.`,
            fix: `update doc reference ${de.from_path}:${de.line}`,
          });
        }
      }
    }
  }

  // 8. Web seams: client_server_boundary & env_drift (zero secret reads; .env.example ONLY)
  const webIssues = queryScopedRows<{ rel_path: string; kind: string; line: number; snippet: string }>(
    store,
    `SELECT f.rel_path, h.kind, h.line, h.snippet FROM hygiene_issues h JOIN files f ON f.id = h.file_id WHERE h.kind IN ('client_server_leak', 'env_key') ORDER BY f.rel_path, h.line`,
    (ph) => `SELECT f.rel_path, h.kind, h.line, h.snippet FROM hygiene_issues h JOIN files f ON f.id = h.file_id WHERE h.kind IN ('client_server_leak', 'env_key') AND f.rel_path IN (${ph}) ORDER BY f.rel_path, h.line`,
    changedFiles,
  );
  if (webIssues.length > 0) {
    const manifest = extractRuntimeManifest(store.repoRoot);
    const envByDir = manifest.envExampleByDir.map((entry) => ({
      dirPrefix: entry.dirPrefix,
      file: entry.file,
      keys: new Set(entry.keys),
    }));
    for (const wi of webIssues) {
      if (wi.kind === 'client_server_leak') {
        findings.push({
          rule: 'client_server_boundary',
          severity: 'error',
          file: wi.rel_path,
          line: wi.line,
          message: wi.snippet,
          fix: 'Move server/DB access behind a server route or Server Action.',
        });
      } else if (wi.kind === 'env_key') {
        const governing = envByDir.find((e) => e.dirPrefix === '' || wi.rel_path.startsWith(e.dirPrefix));
        if (governing && governing.keys.size > 0 && !governing.keys.has(wi.snippet)) {
          findings.push({
            rule: 'env_drift',
            severity: 'warn',
            file: wi.rel_path,
            line: wi.line,
            message: `Env var "${wi.snippet}" is used in code but missing from ${governing.file}.`,
            fix: `Add "${wi.snippet}=" to ${governing.file}.`,
          });
        }
      }
    }
  }

  // 9. Cross-layer contract drift: Tauri IPC commands & frontend /api/ routes
  const hasIpcCmds = Boolean(
    store.db.prepare("SELECT 1 FROM symbols WHERE kind = 'route' AND fqn LIKE 'ipc:%' LIMIT 1").get(),
  );
  if (hasIpcCmds) {
    const brokenIpc = queryScopedRows<{ rel_path: string; line: number; to_fqn: string }>(
      store,
      `SELECT f.rel_path, e.line, e.to_fqn FROM edges e JOIN files f ON f.id = e.from_file_id
       WHERE e.kind = 'calls' AND e.to_fqn LIKE 'ipc:%' AND e.to_file_id IS NULL ORDER BY f.rel_path, e.line`,
      (ph) => `SELECT f.rel_path, e.line, e.to_fqn FROM edges e JOIN files f ON f.id = e.from_file_id
       WHERE e.kind = 'calls' AND e.to_fqn LIKE 'ipc:%' AND e.to_file_id IS NULL AND f.rel_path IN (${ph}) ORDER BY f.rel_path, e.line`,
      changedFiles,
    );
    for (const bi of brokenIpc) {
      findings.push({
        rule: 'ipc_contract_drift',
        severity: 'error',
        file: bi.rel_path,
        line: bi.line,
        message: `Frontend invoke("${bi.to_fqn.slice(4)}") matches no #[tauri::command] handler.`,
        fix: `Add #[tauri::command] fn ${bi.to_fqn.slice(4)} or update the invoke() call.`,
      });
    }
  }

  const hasApiRoutes = Boolean(
    store.db.prepare("SELECT 1 FROM symbols WHERE kind = 'route' AND name LIKE '%/api/%' LIMIT 1").get(),
  );
  if (hasApiRoutes) {
    const hasPocketBase = Boolean(
      store.db.prepare("SELECT 1 FROM entities WHERE source_kind = 'pocketbase_collection' LIMIT 1").get() ||
        store.db
          .prepare("SELECT 1 FROM files WHERE rel_path LIKE 'pb_hooks/%' OR rel_path LIKE '%/pb_hooks/%' LIMIT 1")
          .get(),
    );
    const POCKETBASE_BUILTIN_API_RE =
      /^\/api\/(?:collections|files|realtime|health|admins|backups|logs|settings|batch)(?:\/|$)/i;
    const brokenApi = queryScopedRows<{ rel_path: string; line: number; to_fqn: string }>(
      store,
      `SELECT f.rel_path, e.line, e.to_fqn FROM edges e JOIN files f ON f.id = e.from_file_id
       WHERE e.kind = 'calls' AND e.to_fqn LIKE 'api:/api/%' AND e.to_file_id IS NULL ORDER BY f.rel_path, e.line`,
      (ph) => `SELECT f.rel_path, e.line, e.to_fqn FROM edges e JOIN files f ON f.id = e.from_file_id
       WHERE e.kind = 'calls' AND e.to_fqn LIKE 'api:/api/%' AND e.to_file_id IS NULL AND f.rel_path IN (${ph}) ORDER BY f.rel_path, e.line`,
      changedFiles,
    );
    for (const ba of brokenApi) {
      const apiPath = ba.to_fqn.slice(4);
      if (hasPocketBase && POCKETBASE_BUILTIN_API_RE.test(apiPath)) continue;
      findings.push({
        rule: 'api_contract_drift',
        severity: 'warn',
        file: ba.rel_path,
        line: ba.line,
        message: `API call "${apiPath}" matches no indexed backend route.`,
        fix: `Verify route handler exists for ${apiPath}.`,
      });
    }
  }

  return findings;
}
