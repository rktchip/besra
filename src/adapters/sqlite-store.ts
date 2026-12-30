/**
 * Adapted from vendor/spannercg-local-win/src/db/sqlite-adapter.ts
 * MIT License — Copyright (c) 2026 Google LLC; Copyright (c) 2026 Colby Mchenry
 *
 * Besra metadata-only SQLite store backed by Node's built-in `node:sqlite`.
 * Raw source code storage (`storeSource`) is permanently disabled.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

const SQLITE_WARN_FLAG = Symbol.for('besra.sqliteWarningSilenced');
const _globalFlags = globalThis as Record<symbol, boolean>;
if (!_globalFlags[SQLITE_WARN_FLAG]) {
  _globalFlags[SQLITE_WARN_FLAG] = true;
  const _origEmitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
    if (msg.includes('SQLite is an experimental feature')) return;
    return (_origEmitWarning as (...a: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}
import { getRepoDbPath, normalizeRepoRoot } from '../core/paths.js';
import {
  extractReturnTypeFromSignature,
  type ExtractedFileRecord,
} from '../extractors/protocol.js';

export function splitIdentifierTokens(raw: string, maxChars = 3072): string {
  const spaced = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ');
  const seen = new Set<string>();
  const out: string[] = [];
  let len = 0;
  for (const tok of spaced.split(/\s+/)) {
    const clean = tok.trim().toLowerCase();
    if (clean.length < 2 || seen.has(clean)) continue;
    seen.add(clean);
    if (len + clean.length + 1 > maxChars) break;
    out.push(clean);
    len += clean.length + 1;
  }
  return out.join(' ');
}

const NOISE_CALL_PREFIXES: readonly string[] = [
  'std::', 'cuda', 'cublas', 'cudnn', 'nccl', 'nvtx', 'JSON.', 'Math.', 'Object.', 'Array.',
  'Number.', 'String.', 'Promise.', 'Date.', 'timezone.', 'datetime.', 're.', 'logging.',
  'logger.', 'pytest.', 'unittest.', 'console.', 'Vec::', 'String::', 'Option::', 'Result::', 'Box::',
  'Arc::', 'Rc::', 'HashMap::', 'HashSet::', 'BTreeMap::', 'BTreeSet::', 'Path::', 'PathBuf::',
  'fs::', 'std::fs::', 'Yii.', 'Yii::',
];

const NOISE_CALL_TARGETS = new Set<string>([
  'push', 'push_back', 'emplace_back', 'pop', 'pop_back', 'size', 'len', 'length',
  'empty', 'is_empty', 'begin', 'end', 'cbegin', 'cend', 'c_str', 'data', 'get',
  'set', 'at', 'front', 'back', 'clear', 'reserve', 'resize', 'insert', 'erase',
  'find', 'count', 'contains', 'to_string', 'toString', 'clone', 'copy', 'unwrap',
  'unwrap_or', 'unwrap_or_else', 'unwrap_or_default', 'expect', 'ok', 'err', 'some', 'none',
  'is_some', 'is_none', 'is_ok', 'is_err', 'and_then', 'or_else', 'ok_or', 'ok_or_else',
  'into_inner', 'to_ascii_lowercase', 'to_ascii_uppercase', 'to_owned', 'to_vec',
  'as_slice', 'as_mut', 'borrow', 'borrow_mut', 'lock', 'try_lock',
  'map', 'filter', 'reduce', 'forEach', 'flatMap', 'slice', 'splice',
  'concat', 'join', 'split', 'trim', 'toLowerCase', 'toUpperCase', 'startsWith',
  'endsWith', 'includes', 'indexOf', 'replace', 'match', 'test', 'has', 'keys',
  'values', 'entries', 'from', 'into', 'as_ref', 'as_str', 'as_bytes', 'iter',
  'into_iter', 'collect', 'next', 'move', 'min', 'max', 'abs', 'floor',
  'ceil', 'round', 'sqrt', 'pow', 'clamp', 'swap', 'sort', 'printf', 'fprintf',
  'snprintf', 'sprintf', 'memcpy', 'memset', 'memmove', 'memcmp', 'malloc', 'free',
  'calloc', 'realloc', 'assert', 'static_assert', 'make_shared', 'make_unique',
  'make_pair', 'make_tuple', 'log', 'warn', 'error', 'info', 'debug', 'trace',
  'format', 'println', 'eprintln', 'print', 'write', 'writeln', 'vec', 'str', 'int',
  'float', 'bool', 'list', 'dict', 'tuple', 'range', 'enumerate', 'zip', 'isinstance',
  'getattr', 'setattr', 'hasattr', 'append', 'extend',
  '__syncthreads', '__shfl_down_sync', '__shfl_xor_sync',
  'assertEqual', 'assertEquals', 'assertTrue', 'assertFalse', 'assertIn', 'assertNotIn',
  'assertIsNone', 'assertIsNotNone', 'assertRaises', 'assertAlmostEqual',
  'assert_eq', 'assert_ne', 'debug_assert',
  'Some', 'None', 'Ok', 'Err',
  'isset', 'unset', 'compact', 'require', 'require_once', 'include_once',
  'parseInt', 'parseFloat', 'isNaN', 'setTimeout', 'clearTimeout', 'setInterval',
  'clearInterval', 'readFileSync', 'writeFileSync', 'existsSync', 'statSync',
  'stringify', 'parse', 'isArray',
  'String', 'Number', 'Boolean', 'then', 'catch', 'finally',
  'useState', 'useEffect', 'useMemo', 'useCallback', 'useRef', 'useContext',
  'strip', 'lstrip', 'rstrip', 'startswith', 'endswith', 'lower', 'upper',
  'sorted', 'super', 'sum', 'import',
  'MagicMock', 'Mock', 'AsyncMock', 'patch', 'getLogger', 'open', 'read', 'items',
]);

export interface StoredFileStat {
  id: number;
  relPath: string;
  lang: string;
  mtimeMs: number;
  byteSize: number;
  contentHash: string;
}

export class BesraStore {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  public readonly repoRoot: string;
  private txDepth = 0;
  private readonly stmtCache = new Map<string, StatementSync>();

  constructor(repoRoot: string, dbPath: string, opts?: { readOnly?: boolean }) {
    this.repoRoot = normalizeRepoRoot(repoRoot);
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = opts?.readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
    if (!opts?.readOnly) {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
      this.db.exec('PRAGMA foreign_keys = ON;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.exec('PRAGMA wal_autocheckpoint = 1000;');
      this.applySchema();
    } else {
      this.db.exec('PRAGMA busy_timeout = 5000;');
    }
  }

  private applySchema(): void {
    const schemaPath = path.resolve(import.meta.dirname, '..', 'store', 'schema.sql');
    const sql = fs.readFileSync(schemaPath, 'utf8');
    this.db.exec(sql);
    // Idempotent upgrade for existing DBs created before entities.meta_json existed.
    const cols = this.db.prepare('PRAGMA table_info(entities)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'meta_json')) {
      this.db.exec("ALTER TABLE entities ADD COLUMN meta_json TEXT NOT NULL DEFAULT '{}';");
    }
    // Idempotent upgrade for existing DBs created before edges.confidence existed.
    const edgeCols = this.db.prepare('PRAGMA table_info(edges)').all() as Array<{ name: string }>;
    if (!edgeCols.some((c) => c.name === 'confidence')) {
      this.db.exec("ALTER TABLE edges ADD COLUMN confidence TEXT NOT NULL DEFAULT 'extracted';");
    }
    // Idempotent upgrade for existing DBs created before symbols.params_json / shingles / const_value existed.
    const symCols = this.db.prepare('PRAGMA table_info(symbols)').all() as Array<{ name: string }>;
    const symColNames = new Set(symCols.map((c) => c.name));
    if (!symColNames.has('params_json')) {
      this.db.exec('ALTER TABLE symbols ADD COLUMN params_json TEXT;');
    }
    if (!symColNames.has('shingles_json')) {
      this.db.exec('ALTER TABLE symbols ADD COLUMN shingles_json TEXT;');
    }
    if (!symColNames.has('lsh_bands')) {
      this.db.exec('ALTER TABLE symbols ADD COLUMN lsh_bands TEXT;');
    }
    if (!symColNames.has('const_value')) {
      this.db.exec('ALTER TABLE symbols ADD COLUMN const_value TEXT;');
    }
    if (!symColNames.has('return_type')) {
      this.db.exec('ALTER TABLE symbols ADD COLUMN return_type TEXT;');
    }
    this.db.exec('DROP INDEX IF EXISTS idx_edges_from_file; DROP INDEX IF EXISTS idx_edges_to_file; DROP INDEX IF EXISTS idx_edges_kind;');
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('repo_root', ?)").run(this.repoRoot);
    this.backfillIntentFtsIfEmpty();
  }

  private backfillIntentFtsIfEmpty(): void {
    const fileCount = (this.db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n;
    if (fileCount === 0) return;
    const intentCount = (this.db.prepare('SELECT COUNT(*) AS n FROM intent_fts').get() as { n: number }).n;
    if (intentCount > 0) return;

    const files = this.db.prepare('SELECT id, rel_path FROM files ORDER BY id').all() as Array<{ id: number; rel_path: string }>;
    const symsByFile = new Map<number, string[]>();
    for (const s of this.db.prepare('SELECT file_id, name, fqn FROM symbols').all() as Array<{
      file_id: number;
      name: string;
      fqn: string;
    }>) {
      const list = symsByFile.get(Number(s.file_id)) ?? [];
      list.push(s.name, s.fqn);
      symsByFile.set(Number(s.file_id), list);
    }
    const ins = this.db.prepare('INSERT INTO intent_fts (file_id, rel_path, kind, title, body_tokens) VALUES (?, ?, ?, ?, ?)');
    this.transaction(() => {
      for (const f of files) {
        const fid = Number(f.id);
        const symWords = symsByFile.get(fid) ?? [];
        const base = path.posix.basename(f.rel_path);
        ins.run(fid, splitIdentifierTokens(f.rel_path, 512), 'file', base, splitIdentifierTokens(`${f.rel_path} ${symWords.join(' ')}`));
      }
      const docs = this.db
        .prepare("SELECT d.file_id, f.rel_path, d.heading, d.summary FROM doc_sections d JOIN files f ON f.id = d.file_id WHERE d.status != 'deprecated'")
        .all() as Array<{ file_id: number; rel_path: string; heading: string; summary: string }>;
      for (const d of docs) {
        ins.run(
          Number(d.file_id),
          splitIdentifierTokens(d.rel_path, 512),
          'doc',
          d.heading,
          splitIdentifierTokens(`${d.rel_path} ${d.heading} ${d.summary}`, 1024),
        );
      }
    });
  }

  recordTestRuns(
    testPaths: readonly string[],
    status: 'PASS' | 'FAIL',
    command: string,
    treeStamp: string | null,
  ): void {
    if (testPaths.length === 0) return;
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT INTO test_runs (test_path, status, command, tree_stamp, ran_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(test_path) DO UPDATE SET
         status = excluded.status,
         command = excluded.command,
         tree_stamp = excluded.tree_stamp,
         ran_at = excluded.ran_at`,
    );
    this.transaction(() => {
      for (const tp of testPaths) {
        stmt.run(tp.replaceAll('\\', '/'), status, command.slice(0, 140), treeStamp, now);
      }
    });
  }

  getTestRunStatusMap(testPaths: readonly string[]): Map<string, { status: string; treeStamp: string | null; ranAt: number }> {
    const out = new Map<string, { status: string; treeStamp: string | null; ranAt: number }>();
    if (testPaths.length === 0) return out;
    try {
      const ph = testPaths.map(() => '?').join(',');
      const rows = this.db
        .prepare(`SELECT test_path, status, tree_stamp, ran_at FROM test_runs WHERE test_path IN (${ph})`)
        .all(...testPaths) as Array<{ test_path: string; status: string; tree_stamp: string | null; ran_at: number }>;
      for (const r of rows) {
        out.set(r.test_path, { status: r.status, treeStamp: r.tree_stamp, ranAt: Number(r.ran_at) });
      }
    } catch {
      // ignore on legacy read-only DB without test_runs
    }
    return out;
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth++;
      try {
        return fn();
      } finally {
        this.txDepth--;
      }
    }
    this.db.exec('BEGIN');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      this.txDepth = 0;
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      this.txDepth = 0;
      throw err;
    }
  }

  stmt(sql: string): StatementSync {
    let s = this.stmtCache.get(sql);
    if (!s) {
      if (this.stmtCache.size >= 128) this.stmtCache.clear();
      s = this.db.prepare(sql);
      this.stmtCache.set(sql, s);
    }
    return s;
  }

  getMeta(key: string): string | null {
    const row = this.stmt('SELECT value FROM meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.stmt('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  getFileCount(): number {
    const row = this.stmt('SELECT COUNT(*) AS cnt FROM files').get() as { cnt: number };
    return Number(row.cnt);
  }

  getAllFileStats(): Map<string, StoredFileStat> {
    const rows = this.stmt('SELECT id, rel_path, lang, mtime_ms, byte_size, content_hash FROM files').all() as Array<{
      id: number;
      rel_path: string;
      lang: string;
      mtime_ms: number;
      byte_size: number;
      content_hash: string;
    }>;
    const map = new Map<string, StoredFileStat>();
    for (const r of rows) {
      map.set(r.rel_path, {
        id: Number(r.id),
        relPath: r.rel_path,
        lang: r.lang,
        mtimeMs: Number(r.mtime_ms),
        byteSize: Number(r.byte_size),
        contentHash: r.content_hash,
      });
    }
    return map;
  }

  upsertFiles(records: readonly ExtractedFileRecord[], onProgress?: (done: number, total: number) => void): number[] {
    if (records.length === 0) return [];
    const dedupedByPath = new Map<string, ExtractedFileRecord>();
    for (const rec of records) dedupedByPath.set(rec.relPath, rec);
    const uniqueRecords = [...dedupedByPath.values()];
    const upsertedFileIds: number[] = [];

    const isColdEmpty = this.db.prepare('SELECT 1 FROM files LIMIT 1').get() === undefined;
    if (!isColdEmpty) {
      const findFileStmt = this.db.prepare('SELECT id FROM files WHERE rel_path = ?');
      const existingIds: number[] = [];
      for (const rec of uniqueRecords) {
        const existing = findFileStmt.get(rec.relPath) as { id: number } | undefined;
        if (existing) existingIds.push(Number(existing.id));
      }
      if (existingIds.length > 0) {
        this.deleteFileIdsFast(existingIds);
      }
    }
    const dropIndexesForBulk = isColdEmpty && uniqueRecords.length >= 200;
    const bulkIndexNames = [
      'idx_files_rel_path',
      'idx_files_layer',
      'idx_symbols_file_id',
      'idx_symbols_name',
      'idx_symbols_fqn',
      'idx_symbols_name_lower',
      'idx_symbols_fqn_lower',
      'idx_symbols_norm_ast',
      'idx_edges_to_fqn',
      'idx_edges_from_kind',
      'idx_edges_to_kind',
      'idx_entities_norm_name',
      'idx_entities_file_id',
      'idx_entity_rel_from',
      'idx_entity_rel_to',
      'idx_loop_io_file',
      'idx_doc_sections_file',
      'idx_doc_sections_decision',
      'idx_call_sites_file',
      'idx_call_sites_callee',
      'idx_symbols_const',
      'idx_hygiene_file',
      'idx_reexports_file',
      'idx_communities_cluster',
    ];
    const bulkIndexCreateSql = `
      CREATE INDEX IF NOT EXISTS idx_files_rel_path ON files(rel_path);
      CREATE INDEX IF NOT EXISTS idx_files_layer ON files(layer);
      CREATE INDEX IF NOT EXISTS idx_symbols_file_id ON symbols(file_id);
      CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
      CREATE INDEX IF NOT EXISTS idx_symbols_fqn ON symbols(fqn);
      CREATE INDEX IF NOT EXISTS idx_symbols_name_lower ON symbols(lower(name));
      CREATE INDEX IF NOT EXISTS idx_symbols_fqn_lower ON symbols(lower(fqn));
      CREATE INDEX IF NOT EXISTS idx_symbols_norm_ast ON symbols(norm_ast_hash);
      CREATE INDEX IF NOT EXISTS idx_edges_to_fqn ON edges(to_fqn);
      CREATE INDEX IF NOT EXISTS idx_edges_from_kind ON edges(from_file_id, kind);
      CREATE INDEX IF NOT EXISTS idx_edges_to_kind ON edges(to_file_id, kind);
      CREATE INDEX IF NOT EXISTS idx_entities_norm_name ON entities(norm_name);
      CREATE INDEX IF NOT EXISTS idx_entities_file_id ON entities(file_id);
      CREATE INDEX IF NOT EXISTS idx_entity_rel_from ON entity_relations(from_norm);
      CREATE INDEX IF NOT EXISTS idx_entity_rel_to ON entity_relations(to_norm);
      CREATE INDEX IF NOT EXISTS idx_loop_io_file ON loop_io_sites(file_id);
      CREATE INDEX IF NOT EXISTS idx_doc_sections_file ON doc_sections(file_id);
      CREATE INDEX IF NOT EXISTS idx_doc_sections_decision ON doc_sections(is_decision);
      CREATE INDEX IF NOT EXISTS idx_call_sites_file ON call_sites(file_id);
      CREATE INDEX IF NOT EXISTS idx_call_sites_callee ON call_sites(callee_file_path, callee_name);
      CREATE INDEX IF NOT EXISTS idx_symbols_const ON symbols(kind, name);
      CREATE INDEX IF NOT EXISTS idx_hygiene_file ON hygiene_issues(file_id);
      CREATE INDEX IF NOT EXISTS idx_reexports_file ON reexports(file_id);
      CREATE INDEX IF NOT EXISTS idx_communities_cluster ON communities(cluster_id);
    `;

    const insFileStmt = this.db.prepare(
      'INSERT INTO files (rel_path, lang, mtime_ms, byte_size, content_hash, loc, layer, parse_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insSymbolStmt = this.db.prepare(
      'INSERT INTO symbols (file_id, fqn, name, kind, signature, start_line, end_line, is_exported, body_hash, norm_ast_hash, loc, params_json, shingles_json, lsh_bands, const_value, return_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insCallSiteStmt = this.db.prepare(
      'INSERT INTO call_sites (file_id, callee_name, callee_file_path, positional_count, keyword_names_json, has_star_args, has_double_star, line) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insHygieneStmt = this.db.prepare(
      'INSERT INTO hygiene_issues (file_id, kind, line, snippet) VALUES (?, ?, ?, ?)',
    );
    const insReexportStmt = this.db.prepare(
      'INSERT INTO reexports (file_id, export_name, target_file_path, orig_name, is_star, line) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insFtsStmt = this.db.prepare(
      'INSERT INTO symbols_fts (symbol_id, file_id, rel_path, name, fqn, signature, entity_fields) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const insDocStmt = this.db.prepare(
      'INSERT INTO doc_sections (file_id, heading, slug, level, start_line, end_line, summary, status, is_decision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insDocFtsStmt = this.db.prepare(
      'INSERT INTO doc_sections_fts (section_id, file_id, rel_path, heading, summary) VALUES (?, ?, ?, ?, ?)',
    );
    const insIntentFtsStmt = this.db.prepare(
      'INSERT INTO intent_fts (file_id, rel_path, kind, title, body_tokens) VALUES (?, ?, ?, ?, ?)',
    );
    const insEdgeStmt = this.db.prepare(
      'INSERT INTO edges (from_file_id, from_symbol_id, to_file_id, to_symbol_id, to_fqn, kind, confidence, line) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?)',
    );
    const insEntityStmt = this.db.prepare(
      'INSERT INTO entities (name, norm_name, source_kind, file_id, start_line, end_line, fields_json, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insRelStmt = this.db.prepare(
      'INSERT INTO entity_relations (from_entity, from_norm, from_field, to_entity, to_norm, to_field, cardinality, source_file_id, line) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const insLoopIoStmt = this.db.prepare(
      'INSERT INTO loop_io_sites (file_id, symbol_id, line, io_kind, snippet) VALUES (?, ?, ?, ?, ?)',
    );

    this.transaction(() => {
      if (dropIndexesForBulk) {
        this.db.exec(bulkIndexNames.map((n) => `DROP INDEX IF EXISTS ${n};`).join('\n'));
      }
      try {
      let ri = 0;
      for (const rec of uniqueRecords) {
        ri++;
        if (onProgress && (ri % 50 === 0 || ri === uniqueRecords.length)) onProgress(ri, uniqueRecords.length);

        const fileRes = insFileStmt.run(
          rec.relPath,
          rec.lang,
          rec.mtimeMs,
          rec.byteSize,
          rec.contentHash,
          rec.loc,
          rec.layer,
          rec.parseError,
        );
        const fileId = Number(fileRes.lastInsertRowid);
        upsertedFileIds.push(fileId);
        const symbolIdByFqn = new Map<string, number>();

        // Index entity field names alongside matching symbols for FTS reuse lookup.
        const fieldsByEntityName = new Map<string, string>();
        for (const ent of rec.entities) {
          const fieldsText = ent.fields.map((f) => f.name).join(' ');
          fieldsByEntityName.set(ent.name, fieldsText);
          fieldsByEntityName.set(ent.normName, fieldsText);
        }

        for (const sym of rec.symbols) {
          const returnType = sym.returnType ?? extractReturnTypeFromSignature(sym.signature, sym.name, sym.kind);
          const symRes = insSymbolStmt.run(
            fileId,
            sym.fqn,
            sym.name,
            sym.kind,
            sym.signature,
            sym.startLine,
            sym.endLine,
            sym.isExported ? 1 : 0,
            sym.bodyHash ?? null,
            sym.normAstHash ?? null,
            sym.loc,
            sym.paramSpec ? JSON.stringify(sym.paramSpec) : null,
            sym.shingles ? JSON.stringify(sym.shingles) : null,
            sym.lshBands ?? null,
            sym.constValue ?? null,
            returnType ?? null,
          );
          const symId = Number(symRes.lastInsertRowid);
          symbolIdByFqn.set(sym.fqn, symId);
          symbolIdByFqn.set(sym.name, symId);

          const entFields = fieldsByEntityName.get(sym.name) ?? '';
          insFtsStmt.run(symId, fileId, rec.relPath, sym.name, sym.fqn, sym.signature, entFields);
        }

        for (const ent of rec.entities) {
          const fieldsJson = JSON.stringify(ent.fields);
          const metaJson = JSON.stringify(ent.meta ?? {});
          insEntityStmt.run(ent.name, ent.normName, ent.sourceKind, fileId, ent.startLine, ent.endLine, fieldsJson, metaJson);
          // Also index standalone entities (e.g., SQL tables) in FTS5.
          if (!symbolIdByFqn.has(ent.name)) {
            insFtsStmt.run(
              null,
              fileId,
              rec.relPath,
              ent.name,
              `${ent.sourceKind}:${ent.normName}`,
              `${ent.sourceKind} ${ent.name}`,
              ent.fields.map((f) => f.name).join(' '),
            );
          }
        }

        for (const rel of rec.entityRelations) {
          insRelStmt.run(
            rel.fromEntity,
            rel.fromNorm,
            rel.fromField,
            rel.toEntity,
            rel.toNorm,
            rel.toField,
            rel.cardinality,
            fileId,
            rel.line,
          );
        }

        const localSymNames = new Set(rec.symbols.map((s) => s.name));
        const seenEdges = new Set<string>();
        for (const edge of rec.edges) {
          const fromSymId = edge.fromSymbolFqn ? (symbolIdByFqn.get(edge.fromSymbolFqn) ?? null) : null;
          const target =
            edge.kind === 'calls' && edge.toFqPath && edge.toFqn && edge.toFqn !== edge.toFqPath
              ? (edge.toFqn.includes('#') ? edge.toFqn : `${edge.toFqPath}#${edge.toFqn}`)
              : (edge.toFqPath ?? edge.toFqn);
          if (edge.kind === 'calls' && !edge.toFqPath && !target.startsWith('ipc:') && !target.startsWith('api:')) {
            if (NOISE_CALL_PREFIXES.some((p) => target.startsWith(p))) continue;
            const bare = target.split(/::|\./).pop() ?? target;
            if (NOISE_CALL_TARGETS.has(bare) && !localSymNames.has(bare)) continue;
          }
          const edgeKey = `${fromSymId ?? ''}\u0000${target}\u0000${edge.kind}`;
          if (seenEdges.has(edgeKey)) continue;
          seenEdges.add(edgeKey);
          insEdgeStmt.run(
            fileId,
            fromSymId,
            target,
            edge.kind,
            edge.confidence ?? 'extracted',
            edge.line,
          );
        }

        for (const sec of rec.docSections ?? []) {
          const secRes = insDocStmt.run(
            fileId,
            sec.heading,
            sec.slug,
            sec.level,
            sec.startLine,
            sec.endLine,
            sec.summary,
            sec.status,
            sec.isDecision ? 1 : 0,
          );
          insDocFtsStmt.run(Number(secRes.lastInsertRowid), fileId, rec.relPath, sec.heading, sec.summary);
          if (sec.status !== 'deprecated') {
            insIntentFtsStmt.run(
              fileId,
              splitIdentifierTokens(rec.relPath, 512),
              'doc',
              sec.heading,
              splitIdentifierTokens(`${rec.relPath} ${sec.heading} ${sec.summary}`, 1024),
            );
          }
        }

        // Index one aggregated intent_fts metadata row per code/entity file.
        if (rec.lang !== 'markdown') {
          const metaTerms: string[] = [rec.relPath];
          for (const s of rec.symbols) metaTerms.push(s.name, s.fqn);
          for (const e of rec.entities) {
            metaTerms.push(e.name, ...e.fields.map((f) => f.name));
          }
          insIntentFtsStmt.run(
            fileId,
            splitIdentifierTokens(rec.relPath, 512),
            'file',
            path.posix.basename(rec.relPath),
            splitIdentifierTokens(metaTerms.join(' ')),
          );
        }

        for (const io of rec.loopIoSites) {
          const symId = io.symbolFqn ? (symbolIdByFqn.get(io.symbolFqn) ?? null) : null;
          const clipped = io.snippet.length > 140 ? `${io.snippet.slice(0, 137)}...` : io.snippet;
          insLoopIoStmt.run(fileId, symId, io.line, io.ioKind, clipped);
        }

        for (const cs of rec.callSites ?? []) {
          insCallSiteStmt.run(
            fileId,
            cs.calleeName,
            cs.calleeFilePath,
            cs.positionalCount,
            JSON.stringify(cs.keywordNames),
            cs.hasStarArgs ? 1 : 0,
            cs.hasDoubleStar ? 1 : 0,
            cs.line,
          );
        }

        for (const h of rec.hygieneIssues ?? []) {
          insHygieneStmt.run(fileId, h.kind, h.line, h.snippet.slice(0, 140));
        }

        for (const rx of rec.reexports ?? []) {
          insReexportStmt.run(fileId, rx.exportName, rx.targetFilePath, rx.origName, rx.isStar ? 1 : 0, rx.line);
        }
      }
      } finally {
        if (dropIndexesForBulk) {
          this.db.exec(bulkIndexCreateSql);
        }
      }
    });
    return upsertedFileIds;
  }

  clearForFullRebuild(): void {
    const toggledFk = this.txDepth === 0;
    if (toggledFk) this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.transaction(() => {
        this.db.exec(`
          DELETE FROM edges;
          DELETE FROM symbols;
          DELETE FROM entities;
          DELETE FROM entity_relations;
          DELETE FROM loop_io_sites;
          DELETE FROM doc_sections;
          DELETE FROM call_sites;
          DELETE FROM hygiene_issues;
          DELETE FROM reexports;
          DELETE FROM communities;
          DELETE FROM symbols_fts;
          DELETE FROM doc_sections_fts;
          DELETE FROM intent_fts;
          DELETE FROM files;
        `);
      });
    } finally {
      if (toggledFk) this.db.exec('PRAGMA foreign_keys = ON;');
    }
    this.checkpoint();
    this.vacuum();
  }

  private deleteFileIdsFast(fileIds: readonly number[]): void {
    const uniqIds = [...new Set(fileIds)];
    if (uniqIds.length === 0) return;
    const toggledFk = this.txDepth === 0;
    if (toggledFk) this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.transaction(() => {
        const CHUNK = 200;
        for (let i = 0; i < uniqIds.length; i += CHUNK) {
          const chunk = uniqIds.slice(i, i + CHUNK);
          const ph = chunk.map(() => '?').join(',');
          this.db.prepare(`DELETE FROM edges WHERE from_file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`UPDATE edges SET to_file_id = NULL, to_symbol_id = NULL WHERE to_file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM symbols WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM entities WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM entity_relations WHERE source_file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM loop_io_sites WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM doc_sections WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM call_sites WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM hygiene_issues WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM reexports WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM communities WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM symbols_fts WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM doc_sections_fts WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM intent_fts WHERE file_id IN (${ph})`).run(...chunk);
          this.db.prepare(`DELETE FROM files WHERE id IN (${ph})`).run(...chunk);
        }
      });
    } finally {
      if (toggledFk) this.db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  deleteFiles(relPaths: readonly string[]): void {
    if (relPaths.length === 0) return;
    const findFileStmt = this.db.prepare('SELECT id FROM files WHERE rel_path = ?');
    const existingIds: number[] = [];
    for (const rel of relPaths) {
      const existing = findFileStmt.get(rel) as { id: number } | undefined;
      if (existing) existingIds.push(Number(existing.id));
    }
    this.deleteFileIdsFast(existingIds);
  }

  /**
   * Pass 2 cross-file link resolution: maps unresolved `edges.to_fqn` entries
   * against indexed `files.rel_path`, `symbols.fqn`, and unique `symbols.name`.
   * When `dirtyFileIds` is provided, scopes queries to touched edges + indexed point lookups
   * so incremental 1-file edits stay fast even on 10k-file repos.
   */
  resolveCrossFileLinks(dirtyFileIds?: readonly number[], onProgress?: (done: number, total: number) => void): void {
    const updStmt = this.db.prepare('UPDATE edges SET to_file_id = ?, to_symbol_id = ?, confidence = ? WHERE id = ?');
    const langFamily = (lang: string): string => {
      const l = lang.toLowerCase();
      if (l === 'ts' || l === 'tsx' || l === 'js' || l === 'jsx' || l === 'vue' || l === 'svelte' || l === 'astro') return 'js';
      if (l === 'c' || l === 'cpp') return 'c';
      if (l === 'java' || l === 'kotlin') return 'jvm';
      return l;
    };
    const isSameLangEdgeKind = (kind: string): boolean =>
      kind === 'calls' || kind === 'extends' || kind === 'implements';
    const isCrossLangSeamTarget = (target: string): boolean =>
      target.startsWith('ipc:') || target.startsWith('api:');
    const sameDirEligibleLang = (lang: string): boolean => {
      const l = lang.toLowerCase();
      return l === 'c' || l === 'cpp' || l === 'rust' || l === 'go' || l === 'java' || l === 'kotlin';
    };
    const QUALIFIER_SUFFIX_RE = /([A-Za-z_][A-Za-z0-9_]*)(?:::|\.)([A-Za-z_][A-Za-z0-9_]*)$/;
    const extractQualifierSuffix = (fqn: string): string | null => {
      if (!fqn.includes('.') && !fqn.includes(':')) return null;
      const tail = fqn.includes('#') ? fqn.slice(fqn.lastIndexOf('#') + 1) : fqn;
      const m = QUALIFIER_SUFFIX_RE.exec(tail);
      return m?.[1] && m[2] ? `${m[1]}::${m[2]}` : null;
    };
    const filterByFam = <T extends { fam: string }>(arr: T[], srcFam: string): T[] => {
      if (!srcFam || arr.length === 0) return arr;
      let allMatch = true;
      for (let i = 0; i < arr.length; i++) {
        if (arr[i]!.fam !== srcFam) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) return arr;
      const out: T[] = [];
      for (let i = 0; i < arr.length; i++) {
        if (arr[i]!.fam === srcFam) out.push(arr[i]!);
      }
      return out;
    };
    const FACTORY_RET_CALL_RE = /^(?:([A-Za-z_][A-Za-z0-9_]*):)?([A-Za-z_][A-Za-z0-9_]*)\(\)::([A-Za-z_][A-Za-z0-9_]*)$/;
    const extractFactoryReturnCall = (
      raw: string,
    ): { recv: string | null; factoryFn: string; method: string } | null => {
      if (!raw.includes('()::')) return null;
      const m = FACTORY_RET_CALL_RE.exec(raw);
      return m?.[2] && m[3] ? { recv: m[1] ?? null, factoryFn: m[2], method: m[3] } : null;
    };
    const resolveFactoryReturnType = <T extends { fileId: number; returnType?: string | null }>(
      fromFileId: number,
      srcLang: string,
      factoryCandidates: ReadonlyArray<T>,
      importScope: ReadonlyMap<number, ReadonlySet<number>>,
      dirByFileId: ReadonlyMap<number, string>,
    ): string | null => {
      const typed = factoryCandidates.filter((c) => Boolean(c.returnType));
      if (typed.length === 0) return null;
      const scoped = pickScopedCandidate(fromFileId, srcLang, typed, importScope, dirByFileId, 'return_type');
      if (scoped?.hit.returnType) return scoped.hit.returnType;
      const distinct = new Set(typed.map((c) => c.returnType!));
      return distinct.size === 1 ? typed[0]!.returnType! : null;
    };
    const NOISE_RECEIVERS = new Set(['self', 'this', 'super', 'cls', 'obj', 'item', 'node', 'res', 'ret', 'val', 'tmp', 'ctx', 'req', 'app']);
    const TEST_STUB_CLASS_RE = /^(?:fake|mock|stub|dummy)/i;
    const extractNormClass = (fqn: string): string => {
      const hash = fqn.lastIndexOf('#');
      const tail = hash >= 0 ? fqn.slice(hash + 1) : fqn;
      const clsSep = tail.indexOf('::');
      return clsSep > 0 ? tail.slice(0, clsSep).toLowerCase().replace(/_/g, '') : '';
    };
    const isTestOrStub = (layer: string | undefined, normCls: string | undefined): boolean =>
      layer === 'test' || Boolean(normCls && TEST_STUB_CLASS_RE.test(normCls));
    const pickReceiverStemCandidate = <T extends { id: number; fileId: number; normCls?: string; layer?: string }>(
      fromFileId: number,
      fromLayer: string,
      srcLang: string,
      qual: string,
      methodCandidates: ReadonlyArray<T>,
      importScope: ReadonlyMap<number, ReadonlySet<number>>,
      dirByFileId: ReadonlyMap<number, string>,
      normBaseByFileId: ReadonlyMap<number, string>,
    ): { hit: T; conf: string } | null => {
      if (methodCandidates.length === 0 || methodCandidates.length > 64) return null;
      const sep = qual.indexOf('::');
      if (sep < 1) return null;
      const trimmedRecv = qual.slice(0, sep).replace(/^_+/, '');
      const rawRecv = trimmedRecv.toLowerCase();
      const normRecv = rawRecv.replace(/_/g, '');
      if (normRecv.length < 3 || NOISE_RECEIVERS.has(rawRecv)) return null;
      // Also support trailing snake_case tokens: `parent_controller` / `delegate_controller` -> `controller`.
      const tailTok = rawRecv.includes('_') ? rawRecv.slice(rawRecv.lastIndexOf('_') + 1) : '';
      const normTail = tailTok.length >= 5 && !NOISE_RECEIVERS.has(tailTok) ? tailTok : '';

      const tryPool = (pool: ReadonlyArray<T>): { hit: T; conf: string } | null => {
        if (pool.length === 0) return null;
        // For production callers, filter out Fake*/Mock*/Stub*/Dummy* test doubles when real targets exist.
        const filtered =
          fromLayer !== 'test' && pool.some((c) => !isTestOrStub(c.layer, c.normCls))
            ? pool.filter((c) => !isTestOrStub(c.layer, c.normCls))
            : pool;
        return pickScopedCandidate(fromFileId, srcLang, filtered, importScope, dirByFileId, 'receiver_type');
      };

      const classStemHits: T[] = [];
      for (const c of methodCandidates) {
        const clsLower = c.normCls;
        if (!clsLower) continue;
        if (clsLower === normRecv || clsLower.startsWith(normRecv) || (normRecv.length >= 5 && clsLower.includes(normRecv))) {
          classStemHits.push(c);
        }
      }
      const primaryHit = tryPool(classStemHits);
      if (primaryHit) return primaryHit;

      if (normTail) {
        const tailHits: T[] = [];
        for (const c of methodCandidates) {
          const clsLower = c.normCls;
          if (clsLower && (clsLower.endsWith(normTail) || clsLower.includes(normTail))) {
            tailHits.push(c);
          }
        }
        const tailHit = tryPool(tailHits);
        if (tailHit) return tailHit;
      }

      const fileStemHits: T[] = [];
      for (const c of methodCandidates) {
        if (normBaseByFileId.get(c.fileId) === normRecv) fileStemHits.push(c);
      }
      return tryPool(fileStemHits);
    };
    const buildImportScope = (): Map<number, Set<number>> => {
      const map = new Map<number, Set<number>>();
      const rows = this.db
        .prepare("SELECT from_file_id, to_file_id FROM edges WHERE kind = 'imports' AND to_file_id IS NOT NULL")
        .all() as Array<{ from_file_id: number; to_file_id: number }>;
      for (const r of rows) {
        const from = Number(r.from_file_id);
        const to = Number(r.to_file_id);
        let set = map.get(from);
        if (!set) {
          set = new Set();
          map.set(from, set);
        }
        set.add(to);
      }
      return map;
    };
    const twoHopImportCache = new Map<number, Set<number>>();
    const getTwoHopImports = (fromFileId: number, importScope: ReadonlyMap<number, ReadonlySet<number>>): Set<number> => {
      const cached = twoHopImportCache.get(fromFileId);
      if (cached) return cached;
      const out = new Set<number>();
      const hop1 = importScope.get(fromFileId);
      if (hop1) {
        for (const h1 of hop1) {
          const hop2 = importScope.get(h1);
          if (!hop2) continue;
          for (const h2 of hop2) {
            if (h2 !== fromFileId && !hop1.has(h2)) out.add(h2);
          }
        }
      }
      twoHopImportCache.set(fromFileId, out);
      return out;
    };
    const pickScopedCandidate = <T extends { fileId: number }>(
      fromFileId: number,
      srcLang: string,
      candidates: ReadonlyArray<T>,
      importScope: ReadonlyMap<number, ReadonlySet<number>>,
      dirByFileId: ReadonlyMap<number, string>,
      exactUniqueConf: string,
    ): { hit: T; conf: string } | null => {
      if (candidates.length === 0) return null;
      if (candidates.length === 1) return { hit: candidates[0]!, conf: exactUniqueConf };
      const sameFile = candidates.filter((c) => c.fileId === fromFileId);
      if (sameFile.length === 1) return { hit: sameFile[0]!, conf: 'same_file' };
      const imported = importScope.get(fromFileId);
      if (imported && imported.size > 0) {
        const inImports = candidates.filter((c) => imported.has(c.fileId));
        if (inImports.length === 1) return { hit: inImports[0]!, conf: 'import_scope' };
        const hop2 = getTwoHopImports(fromFileId, importScope);
        if (hop2.size > 0) {
          const inHop2 = candidates.filter((c) => hop2.has(c.fileId));
          if (inHop2.length === 1) return { hit: inHop2[0]!, conf: 'import_scope' };
        }
      }
      if (sameDirEligibleLang(srcLang)) {
        const srcDir = dirByFileId.get(fromFileId);
        if (srcDir !== undefined) {
          const inDir = candidates.filter((c) => dirByFileId.get(c.fileId) === srcDir);
          if (inDir.length === 1) return { hit: inDir[0]!, conf: 'same_dir' };
        }
      }
      return null;
    };
    const normalizeRoutePattern = (raw: string): string => {
      const noMethod = raw.replace(/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL|ANY|PAGE)\s+/i, '').trim();
      return noMethod
        .replace(/\[[^\]]+\]/g, '*')
        .replace(/\{[^}]+\}/g, '*')
        .replace(/:[A-Za-z_][A-Za-z0-9_]*/g, '*')
        .replace(/\/+$/, '')
        .toLowerCase();
    };
    const resolveApiRoute = (
      apiTarget: string,
      routes: ReadonlyArray<{ id: number; fileId: number; normPath: string }>,
    ): { id: number; fileId: number } | null => {
      const want = apiTarget.slice(4).replace(/\/+$/, '').toLowerCase();
      if (!want) return null;
      const wantSegs = want.split('/');
      for (const r of routes) {
        if (r.normPath === want) return { id: r.id, fileId: r.fileId };
        if (r.normPath.endsWith('/*')) {
          const base = r.normPath.slice(0, -2);
          if (want === base || want.startsWith(`${base}/`)) return { id: r.id, fileId: r.fileId };
        }
        const rSegs = r.normPath.split('/');
        if (rSegs.length !== wantSegs.length) continue;
        let match = true;
        for (let i = 0; i < rSegs.length; i++) {
          if (rSegs[i] !== wantSegs[i] && rSegs[i] !== '*' && wantSegs[i] !== '*') {
            match = false;
            break;
          }
        }
        if (match) return { id: r.id, fileId: r.fileId };
      }
      return null;
    };
    const routeSymbols = (
      this.db
        .prepare("SELECT id, file_id, name, fqn FROM symbols WHERE kind = 'route'")
        .all() as Array<{ id: number; file_id: number; name: string; fqn: string }>
    )
      .filter((r) => !r.fqn.startsWith('ipc:'))
      .map((r) => ({ id: Number(r.id), fileId: Number(r.file_id), normPath: normalizeRoutePattern(r.name) }))
      .filter((r) => r.normPath.startsWith('/'));

    const applyBarrelReexports = (): void => {
      const rxRows = this.db
        .prepare("SELECT file_id, export_name, target_file_path, orig_name, is_star FROM reexports WHERE target_file_path != ''")
        .all() as Array<{ file_id: number; export_name: string; target_file_path: string; orig_name: string; is_star: number }>;
      if (rxRows.length === 0) return;

      const fileMap = new Map<string, number>();
      for (const r of this.db.prepare('SELECT id, rel_path FROM files').all() as Array<{ id: number; rel_path: string }>) {
        fileMap.set(r.rel_path, Number(r.id));
      }
      const existingImportStmt = this.db.prepare(
        "SELECT 1 FROM edges WHERE from_file_id = ? AND to_file_id = ? AND kind = 'imports' LIMIT 1",
      );
      const insReexportEdgeStmt = this.db.prepare(
        "INSERT INTO edges (from_file_id, from_symbol_id, to_file_id, to_symbol_id, to_fqn, kind, confidence, line) VALUES (?, NULL, ?, NULL, ?, 'imports', 'reexport', 1)",
      );
      const rxByBarrel = new Map<number, Array<{ exportName: string; origName: string; targetFileId: number }>>();
      const findSymStmt = this.db.prepare('SELECT id FROM symbols WHERE file_id = ? AND name = ? LIMIT 1');

      this.transaction(() => {
        for (const rx of rxRows) {
          const barrelId = Number(rx.file_id);
          const targetId = fileMap.get(rx.target_file_path);
          if (targetId === undefined || targetId === barrelId) continue;
          if (!existingImportStmt.get(barrelId, targetId)) {
            insReexportEdgeStmt.run(barrelId, targetId, rx.target_file_path);
          }
          if (!rx.is_star && rx.export_name) {
            const list = rxByBarrel.get(barrelId) ?? [];
            list.push({ exportName: rx.export_name, origName: rx.orig_name || rx.export_name, targetFileId: targetId });
            rxByBarrel.set(barrelId, list);
          }
        }
        if (rxByBarrel.size === 0) return;
        const barrelIds = [...rxByBarrel.keys()];
        const ph = barrelIds.map(() => '?').join(',');
        const callEdges = this.db
          .prepare(`SELECT id, to_file_id, to_fqn FROM edges WHERE kind = 'calls' AND to_file_id IN (${ph})`)
          .all(...barrelIds) as Array<{ id: number; to_file_id: number; to_fqn: string }>;
        for (const ce of callEdges) {
          const exports = rxByBarrel.get(Number(ce.to_file_id));
          if (!exports) continue;
          const bare = ce.to_fqn.split(/#|::|\./).pop() ?? ce.to_fqn;
          const matches = exports.filter((x) => x.exportName === bare);
          if (matches.length !== 1) continue;
          const tgt = matches[0]!;
          const symRow = findSymStmt.get(tgt.targetFileId, tgt.origName) as { id: number } | undefined;
          updStmt.run(tgt.targetFileId, symRow ? Number(symRow.id) : null, 'reexport', Number(ce.id));
        }
      });
    };

    if (dirtyFileIds && dirtyFileIds.length > 0) {
      const fileLangById = new Map<number, string>();
      const fileLayerById = new Map<number, string>();
      const dirByFileId = new Map<number, string>();
      const normBaseByFileId = new Map<number, string>();
      for (const r of this.db.prepare('SELECT id, rel_path, lang, layer FROM files').all() as Array<{ id: number; rel_path: string; lang: string; layer: string }>) {
        const fid = Number(r.id);
        fileLangById.set(fid, r.lang);
        fileLayerById.set(fid, r.layer);
        dirByFileId.set(fid, path.posix.dirname(r.rel_path));
        normBaseByFileId.set(fid, path.posix.basename(r.rel_path, path.posix.extname(r.rel_path)).toLowerCase().replace(/_/g, ''));
      }
      const importScope = buildImportScope();
      const ph = dirtyFileIds.map(() => '?').join(',');
      type EdgeRow = {
        id: number;
        from_file_id: number;
        to_fqn: string;
        kind: string;
        to_file_id: number | null;
        to_symbol_id: number | null;
        confidence: string;
      };
      const directEdges = this.db
        .prepare(
          `SELECT id, from_file_id, to_fqn, kind, to_file_id, to_symbol_id, confidence
           FROM edges
           WHERE kind NOT IN ('queries_entity', 'mutates_entity')
             AND (from_file_id IN (${ph}) OR to_file_id IN (${ph}))`,
        )
        .all(...dirtyFileIds, ...dirtyFileIds) as EdgeRow[];

      // Only pull unresolved (`to_file_id IS NULL`) edges from untouched files if their
      // `to_fqn` can actually match a dirty file path or dirty symbol (uses idx_edges_to_fqn).
      const dirtyTargetSet = new Set<string>();
      for (const r of this.db.prepare(`SELECT rel_path FROM files WHERE id IN (${ph})`).all(...dirtyFileIds) as Array<{ rel_path: string }>) {
        dirtyTargetSet.add(r.rel_path);
      }
      let hasDirtyRoutes = false;
      for (const r of this.db.prepare(`SELECT name, fqn, kind FROM symbols WHERE file_id IN (${ph})`).all(...dirtyFileIds) as Array<{ name: string; fqn: string; kind: string }>) {
        if (r.name) dirtyTargetSet.add(r.name);
        if (r.fqn) dirtyTargetSet.add(r.fqn);
        if (r.kind === 'route') hasDirtyRoutes = true;
      }
      const seenEdgeIds = new Set<number>(directEdges.map((e) => Number(e.id)));
      const edges: EdgeRow[] = [...directEdges];
      const dirtyTargets = [...dirtyTargetSet];
      if (dirtyTargets.length > 0 && dirtyTargets.length <= 1200) {
        for (let i = 0; i < dirtyTargets.length; i += 400) {
          const chunk = dirtyTargets.slice(i, i + 400);
          const tph = chunk.map(() => '?').join(',');
          const newlyLinkable = this.db
            .prepare(
              `SELECT id, from_file_id, to_fqn, kind, to_file_id, to_symbol_id, confidence
               FROM edges
               WHERE to_file_id IS NULL
                 AND kind NOT IN ('queries_entity', 'mutates_entity')
                 AND to_fqn IN (${tph})`,
            )
            .all(...chunk) as EdgeRow[];
          for (const e of newlyLinkable) {
            const eid = Number(e.id);
            if (!seenEdgeIds.has(eid)) {
              seenEdgeIds.add(eid);
              edges.push(e);
            }
          }
        }
      }
      if (hasDirtyRoutes) {
        const unresolvedSeams = this.db
          .prepare(
            `SELECT id, from_file_id, to_fqn, kind, to_file_id, to_symbol_id, confidence
             FROM edges
             WHERE to_file_id IS NULL
               AND kind = 'calls'
               AND (to_fqn LIKE 'api:%' OR to_fqn LIKE 'ipc:%')`,
          )
          .all() as EdgeRow[];
        for (const e of unresolvedSeams) {
          const eid = Number(e.id);
          if (!seenEdgeIds.has(eid)) {
            seenEdgeIds.add(eid);
            edges.push(e);
          }
        }
      }
      if (edges.length === 0) return;

      const fileStmt = this.db.prepare('SELECT id FROM files WHERE rel_path = ?');
      const symFqnStmt = this.db.prepare(
        'SELECT s.id, s.file_id, f.lang FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.fqn = ? LIMIT 8',
      );
      const symNameStmt = this.db.prepare(
        'SELECT s.id, s.file_id, s.fqn, s.return_type, f.lang, f.layer FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.name = ? LIMIT 64',
      );
      const symNameInFileStmt = this.db.prepare('SELECT id FROM symbols WHERE file_id = ? AND name = ? LIMIT 1');

      const fileCache = new Map<string, number | null>();
      const getFileId = (rel: string): number | null => {
        if (fileCache.has(rel)) return fileCache.get(rel)!;
        const row = fileStmt.get(rel) as { id: number } | undefined;
        const id = row ? Number(row.id) : null;
        fileCache.set(rel, id);
        return id;
      };
      // Memoized lookups: the same callee/target recurs across edges; the statements
      // are indexed, but repeated round-trips still dominate on 300k+ edge repos.
      const fqnCache = new Map<string, Array<{ id: number; file_id: number; lang: string }>>();
      const getFqnHits = (fqn: string): Array<{ id: number; file_id: number; lang: string }> => {
        if (fqnCache.has(fqn)) return fqnCache.get(fqn)!;
        const rows = symFqnStmt.all(fqn) as Array<{ id: number; file_id: number; lang: string }>;
        const hits = rows.map((r) => ({ id: Number(r.id), file_id: Number(r.file_id), lang: r.lang }));
        fqnCache.set(fqn, hits);
        return hits;
      };
      const nameHitsCache = new Map<string, Array<{ id: number; fileId: number; fqn: string; returnType: string | null; lang: string; layer: string; normCls: string }>>();
      const getNameHits = (name: string): Array<{ id: number; fileId: number; fqn: string; returnType: string | null; lang: string; layer: string; normCls: string }> => {
        if (nameHitsCache.has(name)) return nameHitsCache.get(name)!;
        const rows = symNameStmt.all(name) as Array<{ id: number; file_id: number; fqn: string; return_type: string | null; lang: string; layer: string }>;
        const hits = rows.map((r) => ({ id: Number(r.id), fileId: Number(r.file_id), fqn: r.fqn, returnType: r.return_type ?? null, lang: r.lang, layer: r.layer, normCls: extractNormClass(r.fqn) }));
        nameHitsCache.set(name, hits);
        return hits;
      };
      const suffixCache = new Map<string, Array<{ id: number; fileId: number; lang: string }>>();
      const getSuffixHits = (qual: string): Array<{ id: number; fileId: number; lang: string }> => {
        if (suffixCache.has(qual)) return suffixCache.get(qual)!;
        const sep = qual.indexOf('::');
        const methodPart = sep >= 0 ? qual.slice(sep + 2) : qual;
        const dotted = qual.replace('::', '.');
        // Uses idx_symbols_name instead of unindexed `fqn LIKE '%...'` full-table scan.
        const hits = getNameHits(methodPart)
          .filter((r) => r.fqn.endsWith(qual) || r.fqn.endsWith(dotted))
          .slice(0, 12)
          .map((r) => ({ id: r.id, fileId: r.fileId, lang: r.lang }));
        suffixCache.set(qual, hits);
        return hits;
      };
      const nameInFileCache = new Map<string, number | null>();
      const getNameInFile = (fileId: number, anchor: string): number | null => {
        const key = `${fileId}\u0000${anchor}`;
        if (nameInFileCache.has(key)) return nameInFileCache.get(key)!;
        const row = symNameInFileStmt.get(fileId, anchor) as { id: number } | undefined;
        const id = row ? Number(row.id) : null;
        nameInFileCache.set(key, id);
        return id;
      };

      this.transaction(() => {
        let ei = 0;
        for (const e of edges) {
          ei++;
          if (onProgress && (ei % 500 === 0 || ei === edges.length)) onProgress(ei, edges.length);
          let toFileId: number | null = null;
          let toSymId: number | null = null;
          let nextConf: string = e.confidence || 'extracted';
          const fromFid = Number(e.from_file_id);
          const rawTarget = e.kind === 'documents' ? e.to_fqn.replace(/^doc:/, '') : e.to_fqn;
          const hashIdx = e.kind === 'documents' || e.kind === 'calls' ? rawTarget.indexOf('#') : -1;
          const pathPart = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;

          const directFile = getFileId(pathPart);
          if (directFile !== null) {
            toFileId = directFile;
            if (hashIdx >= 0) {
              const anchor = rawTarget.slice(hashIdx + 1);
              const anchorId = getNameInFile(directFile, anchor);
              if (anchorId !== null) {
                toSymId = anchorId;
                if (e.kind === 'calls') nextConf = 'fqn';
              }
            }
          } else if (rawTarget.startsWith('api:')) {
            const apiHit = resolveApiRoute(rawTarget, routeSymbols);
            if (apiHit) {
              toFileId = apiHit.fileId;
              toSymId = apiHit.id;
              nextConf = 'api_route';
            }
          } else {
            const srcLang = fileLangById.get(fromFid) ?? '';
            const restrictLang = isSameLangEdgeKind(e.kind) && !isCrossLangSeamTarget(rawTarget);
            const srcFam = restrictLang ? langFamily(srcLang) : '';
            let fqnHits = getFqnHits(rawTarget);
            if (fqnHits.length === 0 && e.kind === 'imports' && rawTarget.includes('.')) {
              const lastDot = rawTarget.lastIndexOf('.');
              const jvmFqn = `${rawTarget.slice(0, lastDot)}::${rawTarget.slice(lastDot + 1)}`;
              fqnHits = getFqnHits(jvmFqn);
            }
            const compatFqn =
              restrictLang && srcFam ? fqnHits.filter((h) => langFamily(h.lang) === srcFam) : fqnHits;
            if (compatFqn.length > 0) {
              toFileId = compatFqn[0]!.file_id;
              toSymId = compatFqn[0]!.id;
              nextConf = rawTarget.startsWith('ipc:') ? 'ipc_seam' : 'fqn';
            } else {
              const factoryCall = e.kind === 'calls' ? extractFactoryReturnCall(rawTarget) : null;
              let resolvedQual = false;
              if (factoryCall) {
                const fHits = getNameHits(factoryCall.factoryFn);
                const compatF = restrictLang && srcFam ? fHits.filter((h) => langFamily(h.lang) === srcFam) : fHits;
                const retType = resolveFactoryReturnType(fromFid, srcLang, compatF, importScope, dirByFileId);
                if (retType) {
                  const retQual = `${retType}::${factoryCall.method}`;
                  const sHits = getSuffixHits(retQual);
                  const compatSuffix = restrictLang && srcFam ? sHits.filter((h) => langFamily(h.lang) === srcFam) : sHits;
                  const picked = pickScopedCandidate(fromFid, srcLang, compatSuffix, importScope, dirByFileId, 'return_type');
                  if (picked) {
                    toFileId = picked.hit.fileId;
                    toSymId = picked.hit.id;
                    nextConf = 'return_type';
                    resolvedQual = true;
                  } else if (compatSuffix.length > 0) {
                    toFileId = compatSuffix[0]!.fileId;
                    toSymId = compatSuffix[0]!.id;
                    nextConf = 'return_type';
                    resolvedQual = true;
                  }
                }
              }
              const qual = !resolvedQual && e.kind === 'calls' && !isCrossLangSeamTarget(rawTarget)
                ? factoryCall
                  ? (factoryCall.recv ? `${factoryCall.recv}::${factoryCall.method}` : null)
                  : extractQualifierSuffix(rawTarget)
                : null;
              if (qual) {
                const sHits = getSuffixHits(qual);
                const compatSuffix = restrictLang && srcFam ? sHits.filter((h) => langFamily(h.lang) === srcFam) : sHits;
                const picked = pickScopedCandidate(fromFid, srcLang, compatSuffix, importScope, dirByFileId, 'receiver_type');
                if (picked) {
                  toFileId = picked.hit.fileId;
                  toSymId = picked.hit.id;
                  nextConf = 'receiver_type';
                  resolvedQual = true;
                } else if (compatSuffix.length > 0) {
                  toFileId = compatSuffix[0]!.fileId;
                  toSymId = compatSuffix[0]!.id;
                  nextConf = 'receiver_type';
                  resolvedQual = true;
                } else {
                  const methodPart = qual.slice(qual.indexOf('::') + 2);
                  const mHits = getNameHits(methodPart);
                  const compatM = restrictLang && srcFam ? mHits.filter((h) => langFamily(h.lang) === srcFam) : mHits;
                  const stemPicked = pickReceiverStemCandidate(fromFid, fileLayerById.get(fromFid) ?? '', srcLang, qual, compatM, importScope, dirByFileId, normBaseByFileId);
                  if (stemPicked) {
                    toFileId = stemPicked.hit.fileId;
                    toSymId = stemPicked.hit.id;
                    nextConf = 'receiver_type';
                    resolvedQual = true;
                  }
                }
              }
              if (!resolvedQual) {
                const bareLookup = factoryCall ? factoryCall.method : pathPart;
                const nameHits = getNameHits(bareLookup);
                const compatName =
                  restrictLang && srcFam ? nameHits.filter((h) => langFamily(h.lang) === srcFam) : nameHits;
                const picked = pickScopedCandidate(fromFid, srcLang, compatName, importScope, dirByFileId, 'unique_name');
                if (picked) {
                  toFileId = picked.hit.fileId;
                  toSymId = picked.hit.id;
                  nextConf = picked.conf;
                }
              }
            }
          }

          if (toFileId !== e.to_file_id || toSymId !== e.to_symbol_id || nextConf !== e.confidence) {
            updStmt.run(toFileId, toSymId, nextConf, Number(e.id));
          }
        }
      });
      applyBarrelReexports();
      return;
    }

    const fileRows = this.db.prepare('SELECT id, rel_path, lang, layer FROM files').all() as Array<{
      id: number;
      rel_path: string;
      lang: string;
      layer: string;
    }>;
    const fileIdByPath = new Map<string, number>();
    const fileLangById = new Map<number, string>();
    const fileFamById = new Map<number, string>();
    const fileLayerById = new Map<number, string>();
    const dirByFileId = new Map<number, string>();
    const normBaseByFileId = new Map<number, string>();
    for (const r of fileRows) {
      const id = Number(r.id);
      fileIdByPath.set(r.rel_path, id);
      fileLangById.set(id, r.lang);
      fileFamById.set(id, langFamily(r.lang));
      fileLayerById.set(id, r.layer);
      dirByFileId.set(id, path.posix.dirname(r.rel_path));
      normBaseByFileId.set(id, path.posix.basename(r.rel_path, path.posix.extname(r.rel_path)).toLowerCase().replace(/_/g, ''));
    }

    const symRows = this.db
      .prepare('SELECT s.id, s.file_id, s.fqn, s.name, s.return_type, f.lang, f.layer FROM symbols s JOIN files f ON f.id = s.file_id')
      .all() as Array<{
      id: number;
      file_id: number;
      fqn: string;
      name: string;
      return_type: string | null;
      lang: string;
      layer: string;
    }>;
    type ColdSymEntry = { id: number; fileId: number; returnType: string | null; lang: string; fam: string; layer: string; normCls: string };
    const symByFqn = new Map<string, ColdSymEntry[]>();
    const symByName = new Map<string, ColdSymEntry[]>();
    const symBySuffix = new Map<string, ColdSymEntry[]>();
    for (const r of symRows) {
      const entry: ColdSymEntry = {
        id: Number(r.id),
        fileId: Number(r.file_id),
        returnType: r.return_type ?? null,
        lang: r.lang,
        fam: langFamily(r.lang),
        layer: r.layer,
        normCls: extractNormClass(r.fqn),
      };
      let fqnList = symByFqn.get(r.fqn);
      if (!fqnList) { fqnList = []; symByFqn.set(r.fqn, fqnList); }
      fqnList.push(entry);
      let list = symByName.get(r.name);
      if (!list) { list = []; symByName.set(r.name, list); }
      list.push(entry);
      const qual = extractQualifierSuffix(r.fqn);
      if (qual) {
        let sList = symBySuffix.get(qual);
        if (!sList) { sList = []; symBySuffix.set(qual, sList); }
        sList.push(entry);
      }
    }

    const edges = this.db
      .prepare('SELECT id, from_file_id, to_fqn, kind, to_file_id, to_symbol_id, confidence FROM edges')
      .all() as Array<{
      id: number;
      from_file_id: number;
      to_fqn: string;
      kind: string;
      to_file_id: number | null;
      to_symbol_id: number | null;
      confidence: string;
    }>;

    // Pass 2a: resolve direct file / import edges first so importScope is complete for Pass 2b.
    const importScope = new Map<number, Set<number>>();
    for (const e of edges) {
      if (e.kind !== 'imports') continue;
      const directFile = fileIdByPath.get(e.to_fqn);
      if (directFile !== undefined) {
        const fromFid = Number(e.from_file_id);
        let set = importScope.get(fromFid);
        if (!set) {
          set = new Set();
          importScope.set(fromFid, set);
        }
        set.add(directFile);
      }
    }

    const dropEdgeToIdx = edges.length >= 2000;
    if (dropEdgeToIdx) {
      this.db.exec('DROP INDEX IF EXISTS idx_edges_to_kind;');
    }
    try {
    this.transaction(() => {
      let ei = 0;
      for (const e of edges) {
        ei++;
        if (onProgress && (ei % 500 === 0 || ei === edges.length)) onProgress(ei, edges.length);
        if (e.kind === 'queries_entity' || e.kind === 'mutates_entity') continue;
        let toFileId: number | null = null;
        let toSymId: number | null = null;
        let nextConf: string = e.confidence || 'extracted';
        const fromFid = Number(e.from_file_id);

        const rawTarget = e.kind === 'documents' ? e.to_fqn.replace(/^doc:/, '') : e.to_fqn;
        const hashIdx = e.kind === 'documents' || e.kind === 'calls' ? rawTarget.indexOf('#') : -1;
        const pathPart = hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget;

        const directFile = fileIdByPath.get(pathPart);
        if (directFile !== undefined) {
          toFileId = directFile;
          if (hashIdx >= 0) {
            const anchor = rawTarget.slice(hashIdx + 1);
            const symHit = symByName.get(anchor)?.find((s) => s.fileId === directFile);
            if (symHit) {
              toSymId = symHit.id;
              if (e.kind === 'calls') nextConf = 'fqn';
            }
          }
        } else if (rawTarget.startsWith('api:')) {
          const apiHit = resolveApiRoute(rawTarget, routeSymbols);
          if (apiHit) {
            toFileId = apiHit.fileId;
            toSymId = apiHit.id;
            nextConf = 'api_route';
          }
        } else {
          const srcLang = fileLangById.get(fromFid) ?? '';
          const restrictLang = isSameLangEdgeKind(e.kind) && !isCrossLangSeamTarget(rawTarget);
          const srcFam = restrictLang ? (fileFamById.get(fromFid) ?? '') : '';
          const fqnHits = symByFqn.get(rawTarget) ?? [];
          const compatFqn = filterByFam(fqnHits, srcFam);
          if (compatFqn.length > 0) {
            toFileId = compatFqn[0]!.fileId;
            toSymId = compatFqn[0]!.id;
            nextConf = rawTarget.startsWith('ipc:') ? 'ipc_seam' : 'fqn';
          } else {
            const factoryCall = e.kind === 'calls' ? extractFactoryReturnCall(rawTarget) : null;
            let resolvedQual = false;
            if (factoryCall) {
              const fHits = symByName.get(factoryCall.factoryFn) ?? [];
              const compatF = filterByFam(fHits, srcFam);
              const retType = resolveFactoryReturnType(fromFid, srcLang, compatF, importScope, dirByFileId);
              if (retType) {
                const retQual = `${retType}::${factoryCall.method}`;
                const sHits = symBySuffix.get(retQual) ?? [];
                const compatSuffix = filterByFam(sHits, srcFam);
                const picked = pickScopedCandidate(fromFid, srcLang, compatSuffix, importScope, dirByFileId, 'return_type');
                if (picked) {
                  toFileId = picked.hit.fileId;
                  toSymId = picked.hit.id;
                  nextConf = 'return_type';
                  resolvedQual = true;
                } else if (compatSuffix.length > 0) {
                  toFileId = compatSuffix[0]!.fileId;
                  toSymId = compatSuffix[0]!.id;
                  nextConf = 'return_type';
                  resolvedQual = true;
                }
              }
            }
            const qual = !resolvedQual && e.kind === 'calls' && !isCrossLangSeamTarget(rawTarget)
              ? factoryCall
                ? (factoryCall.recv ? `${factoryCall.recv}::${factoryCall.method}` : null)
                : extractQualifierSuffix(rawTarget)
              : null;
            if (qual) {
              const sHits = symBySuffix.get(qual) ?? [];
              const compatSuffix = filterByFam(sHits, srcFam);
              const picked = pickScopedCandidate(fromFid, srcLang, compatSuffix, importScope, dirByFileId, 'receiver_type');
              if (picked) {
                toFileId = picked.hit.fileId;
                toSymId = picked.hit.id;
                nextConf = 'receiver_type';
                resolvedQual = true;
              } else if (compatSuffix.length > 0) {
                toFileId = compatSuffix[0]!.fileId;
                toSymId = compatSuffix[0]!.id;
                nextConf = 'receiver_type';
                resolvedQual = true;
              } else {
                const methodPart = qual.slice(qual.indexOf('::') + 2);
                const mHits = symByName.get(methodPart) ?? [];
                const compatM = filterByFam(mHits, srcFam);
                const stemPicked = pickReceiverStemCandidate(fromFid, fileLayerById.get(fromFid) ?? '', srcLang, qual, compatM, importScope, dirByFileId, normBaseByFileId);
                if (stemPicked) {
                  toFileId = stemPicked.hit.fileId;
                  toSymId = stemPicked.hit.id;
                  nextConf = 'receiver_type';
                  resolvedQual = true;
                }
              }
            }
            if (!resolvedQual) {
              const bareLookup = factoryCall ? factoryCall.method : pathPart;
              const nameHits = symByName.get(bareLookup) ?? [];
              const compatName = filterByFam(nameHits, srcFam);
              const picked = pickScopedCandidate(fromFid, srcLang, compatName, importScope, dirByFileId, 'unique_name');
              if (picked) {
                toFileId = picked.hit.fileId;
                toSymId = picked.hit.id;
                nextConf = picked.conf;
              }
            }
          }
        }

        if (toFileId !== e.to_file_id || toSymId !== e.to_symbol_id || nextConf !== e.confidence) {
          updStmt.run(toFileId, toSymId, nextConf, Number(e.id));
        }
      }
    });
    } finally {
      if (dropEdgeToIdx) {
        this.db.exec('CREATE INDEX IF NOT EXISTS idx_edges_to_kind ON edges(to_file_id, kind);');
      }
    }
    applyBarrelReexports();
  }

  close(): void {
    this.stmtCache.clear();
    if (this.db.isOpen) {
      // Flush + truncate the WAL so a clean close never strands a huge WAL.
      // Best-effort: a readOnly connection can't checkpoint (throws -> ignored).
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* readOnly / busy */ }
      this.db.close();
    }
  }

  /** Flush + truncate the WAL (TRUNCATE) so the -wal file stays small. Best-effort. */
  checkpoint(): void {
    if (this.db.isOpen) {
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* readOnly / busy */ }
    }
  }

  /** Rebuild the DB file (VACUUM) to clear bloat/fragmentation stranded by an
   *  interrupted run, so a following rebuild's upsert doesn't crawl. Best-effort. */
  vacuum(): void {
    if (this.db.isOpen) {
      try { this.db.exec('VACUUM;'); } catch { /* locked / busy */ }
    }
  }
}

const storeCache = new Map<string, BesraStore>();

export function openRepoStore(
  repoRoot: string,
  opts?: { readOnly?: boolean; env?: NodeJS.ProcessEnv; dbPath?: string },
): BesraStore {
  const dbPath = opts?.dbPath ?? getRepoDbPath(repoRoot, opts?.env);
  const key = `${dbPath}::${opts?.readOnly ? 'ro' : 'rw'}`;
  const existing = storeCache.get(key);
  if (existing && existing.db.isOpen) return existing;
  const store = new BesraStore(repoRoot, dbPath, { readOnly: opts?.readOnly });
  storeCache.set(key, store);
  return store;
}

export function closeStore(repoRoot: string, env?: NodeJS.ProcessEnv): void {
  const dbPath = getRepoDbPath(repoRoot, env);
  for (const [key, store] of storeCache.entries()) {
    if (key.startsWith(`${dbPath}::`)) {
      store.close();
      storeCache.delete(key);
    }
  }
}

export function closeAllStores(): void {
  for (const store of storeCache.values()) {
    store.close();
  }
  storeCache.clear();
}
