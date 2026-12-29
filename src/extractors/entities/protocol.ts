import type { BesraStore, StoredFileStat } from '../../adapters/sqlite-store.js';
import type { ExtractedFileRecord } from '../protocol.js';
import type { TsSourceHook } from '../ts-extractor.js';

export interface ProviderCheckFinding {
  rule: string;
  severity: 'error' | 'warn';
  file: string;
  line: number;
  message: string;
  fix?: string;
}

export interface ProviderCheckContext {
  repoRoot: string;
  store: BesraStore;
  allFiles: readonly string[];
  changedFiles: ReadonlySet<string> | null;
}

export interface SchemaDiffEntry {
  kind: 'collection_added' | 'collection_removed' | 'field_added' | 'field_removed' | 'field_changed' | 'rule_changed';
  target: string;
  detail: string;
}

export interface SchemaDiffResult {
  provider: string;
  localSource: string;
  remoteSource: string;
  entries: SchemaDiffEntry[];
}

export interface SchemaDiffOptions {
  remoteUrl?: string;
  remoteFile?: string;
  token?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Universal pluggable entity provider protocol.
 * Providers auto-activate ONLY when their project files exist in the target repo.
 */
export interface EntityProvider {
  readonly id: string;
  readonly label: string;
  detect(repoRoot: string, relFiles: readonly string[]): boolean;
  /** Optional whole-repo synthetic extraction (e.g. PocketBase pb_data/data.db, pb_schema.json, pb_hooks). */
  extractRepo?(repoRoot: string, storedStats: ReadonlyMap<string, StoredFileStat>): Promise<ExtractedFileRecord[]>;
  /** Optional TypeScript AST hook (e.g. Drizzle pgTable/mysqlTable/sqliteTable). */
  tsHook?: TsSourceHook;
  /** Optional provider-specific deterministic checks (auto-gated behind detect()). */
  runChecks?(ctx: ProviderCheckContext): Promise<ProviderCheckFinding[]> | ProviderCheckFinding[];
  /** Optional opt-in CLI schema diff hook (NEVER called during MCP turns). */
  diffSchema?(repoRoot: string, opts: SchemaDiffOptions): Promise<SchemaDiffResult>;
}
