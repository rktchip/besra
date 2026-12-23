-- Besra metadata-only graph schema (node:sqlite WAL + FTS5)
-- NEVER add raw source code columns. storeSource is permanently OFF.

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rel_path TEXT NOT NULL UNIQUE,
  lang TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  byte_size INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  loc INTEGER NOT NULL,
  layer TEXT NOT NULL,
  parse_error TEXT
);

CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  fqn TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  signature TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  is_exported INTEGER NOT NULL DEFAULT 1,
  body_hash TEXT,
  norm_ast_hash TEXT,
  loc INTEGER NOT NULL DEFAULT 1,
  params_json TEXT,
  shingles_json TEXT,
  lsh_bands TEXT,
  const_value TEXT
);

CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  from_symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  to_file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
  to_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  to_fqn TEXT NOT NULL,
  kind TEXT NOT NULL,
  confidence TEXT NOT NULL DEFAULT 'extracted',
  line INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  norm_name TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  fields_json TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS entity_relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_entity TEXT NOT NULL,
  from_norm TEXT NOT NULL,
  from_field TEXT NOT NULL,
  to_entity TEXT NOT NULL,
  to_norm TEXT NOT NULL,
  to_field TEXT NOT NULL,
  cardinality TEXT NOT NULL,
  source_file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  line INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS loop_io_sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  line INTEGER NOT NULL,
  io_kind TEXT NOT NULL,
  snippet TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS doc_sections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  heading TEXT NOT NULL,
  slug TEXT NOT NULL,
  level INTEGER NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'accepted',
  is_decision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS call_sites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  callee_name TEXT NOT NULL,
  callee_file_path TEXT NOT NULL,
  positional_count INTEGER NOT NULL DEFAULT 0,
  keyword_names_json TEXT NOT NULL DEFAULT '[]',
  has_star_args INTEGER NOT NULL DEFAULT 0,
  has_double_star INTEGER NOT NULL DEFAULT 0,
  line INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS hygiene_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  line INTEGER NOT NULL,
  snippet TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reexports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  export_name TEXT NOT NULL,
  target_file_path TEXT NOT NULL,
  orig_name TEXT NOT NULL,
  is_star INTEGER NOT NULL DEFAULT 0,
  line INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS communities (
  file_id INTEGER PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  cluster_id INTEGER NOT NULL,
  label TEXT NOT NULL,
  degree INTEGER NOT NULL DEFAULT 0,
  bridge_score REAL NOT NULL DEFAULT 0
);

CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
  symbol_id UNINDEXED,
  file_id UNINDEXED,
  rel_path UNINDEXED,
  name,
  fqn,
  signature,
  entity_fields
);

CREATE VIRTUAL TABLE IF NOT EXISTS doc_sections_fts USING fts5(
  section_id UNINDEXED,
  file_id UNINDEXED,
  rel_path UNINDEXED,
  heading,
  summary
);

CREATE TABLE IF NOT EXISTS test_runs (
  test_path TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  command TEXT NOT NULL,
  tree_stamp TEXT,
  ran_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS intent_fts USING fts5(
  file_id UNINDEXED,
  rel_path,
  kind UNINDEXED,
  title,
  body_tokens,
  tokenize='porter unicode61'
);

CREATE INDEX IF NOT EXISTS idx_files_rel_path ON files(rel_path);
CREATE INDEX IF NOT EXISTS idx_files_layer ON files(layer);
CREATE INDEX IF NOT EXISTS idx_symbols_file_id ON symbols(file_id);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_fqn ON symbols(fqn);
CREATE INDEX IF NOT EXISTS idx_symbols_norm_ast ON symbols(norm_ast_hash);
CREATE INDEX IF NOT EXISTS idx_edges_from_file ON edges(from_file_id);
CREATE INDEX IF NOT EXISTS idx_edges_to_file ON edges(to_file_id);
CREATE INDEX IF NOT EXISTS idx_edges_to_fqn ON edges(to_fqn);
CREATE INDEX IF NOT EXISTS idx_edges_kind ON edges(kind);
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
