import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { openRepoStore } from '../../adapters/sqlite-store.js';
import { normalizeRepoRoot } from '../../core/paths.js';
import { normalizeEntityName, type ExtractedEntityField } from '../protocol.js';
import type { EntityProvider, SchemaDiffEntry, SchemaDiffResult } from './protocol.js';

interface PgTableDump {
  [tableName: string]: string[];
}

function loadRemotePgTables(opts: { remoteUrl?: string; remoteFile?: string }): { source: string; tables: PgTableDump } {
  if (opts.remoteFile) {
    const raw = JSON.parse(fs.readFileSync(opts.remoteFile, 'utf8')) as PgTableDump | Array<{ table_name: string; column_name: string }>;
    const tables: PgTableDump = {};
    if (Array.isArray(raw)) {
      for (const r of raw) {
        if (!r?.table_name || !r?.column_name) continue;
        (tables[r.table_name] ??= []).push(r.column_name);
      }
    } else if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (Array.isArray(v)) tables[k] = v.filter((x): x is string => typeof x === 'string');
      }
    }
    return { source: opts.remoteFile, tables };
  }
  const url = opts.remoteUrl?.trim();
  if (!url) {
    throw new Error('Postgres schema diff requires --remote-file <dump.json> or --remote-url <postgres-url>.');
  }
  const sql = "SELECT table_name || '|' || column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position;";
  const raw = execFileSync('psql', [url, '-Atc', sql], {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tables: PgTableDump = {};
  for (const line of raw.split(/\r?\n/)) {
    const [tbl, col] = line.trim().split('|');
    if (tbl && col) (tables[tbl] ??= []).push(col);
  }
  return { source: 'postgres(psql)', tables };
}

/**
 * Opt-in CLI-only Postgres schema diff provider (`besra schema diff --provider postgres`).
 * Zero native `pg` dep, never runs in MCP, and never reads `.env`.
 */
export const postgresDiffProvider: EntityProvider = {
  id: 'postgres',
  label: 'PostgreSQL (opt-in CLI schema diff)',
  detect: () => false,
  async diffSchema(repoRootRaw, opts): Promise<SchemaDiffResult> {
    const repoRoot = normalizeRepoRoot(repoRootRaw);
    const remote = loadRemotePgTables(opts);
    const store = openRepoStore(repoRoot, { env: opts.env });
    const { ensureRepoSynced } = await import('../../core/sync.js');
    await ensureRepoSynced(repoRoot, { store, env: opts.env });

    const localRows = store.db
      .prepare(
        `SELECT name, norm_name, fields_json FROM entities
         WHERE source_kind IN ('sql_table','prisma_model','drizzle_table','laravel_migration')`,
      )
      .all() as Array<{ name: string; norm_name: string; fields_json: string }>;

    const localByNorm = new Map<string, { name: string; fields: Set<string> }>();
    for (const r of localRows) {
      let cols: string[] = [];
      try { cols = (JSON.parse(r.fields_json) as ExtractedEntityField[]).map((f) => f.name.toLowerCase()); } catch { cols = []; }
      localByNorm.set(r.norm_name, { name: r.name, fields: new Set(cols) });
    }

    const remoteByNorm = new Map<string, { name: string; fields: Set<string> }>();
    for (const [tbl, cols] of Object.entries(remote.tables)) {
      remoteByNorm.set(normalizeEntityName(tbl), { name: tbl, fields: new Set(cols.map((c) => c.toLowerCase())) });
    }

    const entries: SchemaDiffEntry[] = [];
    for (const [norm, loc] of localByNorm) {
      const rem = remoteByNorm.get(norm);
      if (!rem) {
        entries.push({ kind: 'collection_removed', target: loc.name, detail: `Table "${loc.name}" missing on remote Postgres.` });
        continue;
      }
      for (const col of loc.fields) {
        if (!rem.fields.has(col)) {
          entries.push({ kind: 'field_removed', target: `${loc.name}.${col}`, detail: `Column "${col}" missing on remote "${rem.name}".` });
        }
      }
    }
    for (const [norm, rem] of remoteByNorm) {
      if (!localByNorm.has(norm)) {
        entries.push({ kind: 'collection_added', target: rem.name, detail: `Remote table "${rem.name}" missing in local schema.` });
      }
    }

    return { provider: 'postgres', localSource: 'local-graph', remoteSource: remote.source, entries };
  },
};
