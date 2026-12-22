import * as fs from 'node:fs';
import * as path from 'node:path';
import { openRepoStore, type BesraStore } from '../adapters/sqlite-store.js';
import type { CheckFinding } from '../checks/rules-default.js';
import type { ExtractedEntityField } from '../extractors/protocol.js';
import { normalizeRepoRoot } from './paths.js';
import { ensureRepoSynced } from './sync.js';

export interface WorkspaceRepoEntry {
  name: string;
  root: string;
}

export interface WorkspaceConfig {
  configPath: string;
  workspaceRoot: string;
  repos: WorkspaceRepoEntry[];
}

export interface OpenWorkspaceRepo extends WorkspaceRepoEntry {
  store: BesraStore;
}

const AUTHORITATIVE_KINDS = new Set([
  'sql_table',
  'laravel_migration',
  'prisma_model',
  'drizzle_table',
  'pocketbase_collection',
]);

const wsCache = new Map<string, { mtimeMs: number; value: WorkspaceConfig | null }>();

function parseWsFile(cfgPath: string): WorkspaceConfig | null {
  try {
    const stat = fs.statSync(cfgPath);
    const cached = wsCache.get(cfgPath);
    if (cached && cached.mtimeMs === Math.trunc(stat.mtimeMs)) return cached.value;
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
      repos?: Array<{ name?: string; path?: string }>;
    };
    const base = path.dirname(cfgPath);
    const repos: WorkspaceRepoEntry[] = [];
    for (const r of raw.repos ?? []) {
      if (!r?.path || typeof r.path !== 'string') continue;
      const root = normalizeRepoRoot(path.resolve(base, r.path));
      if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) continue;
      repos.push({ name: (r.name?.trim() || path.basename(root)), root });
    }
    const val: WorkspaceConfig | null = repos.length > 0 ? { configPath: cfgPath, workspaceRoot: base, repos } : null;
    wsCache.set(cfgPath, { mtimeMs: Math.trunc(stat.mtimeMs), value: val });
    return val;
  } catch {
    return null;
  }
}

/**
 * Discovers `besra.workspace.json` in `repoRoot` or its immediate parent directory (if `repoRoot` is a member).
 * Returns null immediately on single-repo projects (zero overhead).
 */
export function loadWorkspaceConfig(repoRootRaw: string): WorkspaceConfig | null {
  const repoRoot = normalizeRepoRoot(repoRootRaw);
  const direct = path.join(repoRoot, 'besra.workspace.json');
  if (fs.existsSync(direct)) return parseWsFile(direct);
  const parentCfg = path.join(path.dirname(repoRoot), 'besra.workspace.json');
  if (fs.existsSync(parentCfg)) {
    const cfg = parseWsFile(parentCfg);
    if (cfg && cfg.repos.some((r) => r.root.toLowerCase() === repoRoot.toLowerCase())) return cfg;
  }
  return null;
}

export async function openWorkspaceStores(
  repoRootRaw: string,
  env?: NodeJS.ProcessEnv,
): Promise<{ config: WorkspaceConfig; repos: OpenWorkspaceRepo[] } | null> {
  const config = loadWorkspaceConfig(repoRootRaw);
  if (!config) return null;
  const repos: OpenWorkspaceRepo[] = [];
  for (const entry of config.repos) {
    const store = openRepoStore(entry.root, { env });
    await ensureRepoSynced(entry.root, { store, env });
    repos.push({ ...entry, store });
  }
  return { config, repos };
}

export function formatWorkspaceSummarySection(currentRoot: string, repos: readonly OpenWorkspaceRepo[]): string {
  const normCur = normalizeRepoRoot(currentRoot).toLowerCase();
  const lines = repos.map((r) => {
    const mark = r.root.toLowerCase() === normCur ? '*' : '';
    return `- [${r.name}${mark}] ${r.store.getFileCount()} files`;
  });
  return `## Workspace\n${lines.join('\n')}`;
}

export function queryWorkspaceEntityHints(
  currentRoot: string,
  targetNorm: string,
  repos: readonly OpenWorkspaceRepo[],
): string[] {
  const normCur = normalizeRepoRoot(currentRoot).toLowerCase();
  const lines: string[] = [];
  for (const r of repos) {
    if (r.root.toLowerCase() === normCur) continue;
    const rows = r.store.db
      .prepare(
        `SELECT e.name, e.source_kind, f.rel_path, e.start_line
         FROM entities e JOIN files f ON f.id = e.file_id
         WHERE e.norm_name = ? ORDER BY f.rel_path LIMIT 4`,
      )
      .all(targetNorm) as Array<{ name: string; source_kind: string; rel_path: string; start_line: number }>;
    for (const row of rows) {
      lines.push(`- [${r.name}] ${row.name} (${row.source_kind}) ${row.rel_path}:${row.start_line}`);
    }
    const edgeRows = r.store.db
      .prepare(
        `SELECT DISTINCT f.rel_path, e.kind FROM edges e JOIN files f ON f.id = e.from_file_id
         WHERE e.kind IN ('queries_entity','mutates_entity') AND lower(e.to_fqn) = ? LIMIT 4`,
      )
      .all(targetNorm) as Array<{ rel_path: string; kind: string }>;
    for (const er of edgeRows) {
      lines.push(`- [${r.name}] ${er.rel_path} [${er.kind}]`);
    }
  }
  return lines.slice(0, 8);
}

/**
 * Federated cross-repo schema_drift: compares authoritative schemas in any sibling repo
 * against consumer DTOs/models/Room/AI contracts in all sibling repos.
 */
export function runWorkspaceSchemaDrift(
  currentRoot: string,
  repos: readonly OpenWorkspaceRepo[],
  changedFiles: ReadonlySet<string> | null,
): CheckFinding[] {
  const normCur = normalizeRepoRoot(currentRoot).toLowerCase();
  type Row = { repoName: string; repoRoot: string; name: string; norm_name: string; source_kind: string; rel_path: string; start_line: number; fields_json: string };
  const byNorm = new Map<string, Row[]>();
  const touchedNorms = new Set<string>();

  for (const r of repos) {
    const isCur = r.root.toLowerCase() === normCur;
    const rows = r.store.db
      .prepare(
        `SELECT e.name, e.norm_name, e.source_kind, f.rel_path, e.start_line, e.fields_json
         FROM entities e JOIN files f ON f.id = e.file_id`,
      )
      .all() as Array<{ name: string; norm_name: string; source_kind: string; rel_path: string; start_line: number; fields_json: string }>;
    for (const row of rows) {
      if (isCur && changedFiles && changedFiles.has(row.rel_path)) {
        touchedNorms.add(row.norm_name);
      }
      const list = byNorm.get(row.norm_name) ?? [];
      list.push({ repoName: r.name, repoRoot: r.root, ...row });
      byNorm.set(row.norm_name, list);
    }
  }

  const findings: CheckFinding[] = [];
  for (const [normName, group] of byNorm) {
    if (changedFiles && !touchedNorms.has(normName)) continue;
    const auths = group.filter((g) => AUTHORITATIVE_KINDS.has(g.source_kind));
    if (auths.length === 0) continue;
    const authFields = new Set<string>();
    for (const a of auths) {
      try {
        for (const f of JSON.parse(a.fields_json) as ExtractedEntityField[]) {
          authFields.add(f.name.toLowerCase());
        }
      } catch {
        // ignore
      }
    }
    const authRef = `[${auths[0]!.repoName}] ${auths[0]!.rel_path}:${auths[0]!.start_line}`;
    const authRepoSet = new Set(auths.map((a) => a.repoName));
    for (const c of group) {
      if (AUTHORITATIVE_KINDS.has(c.source_kind)) continue;
      // Only emit cross-repo findings here (same-repo drift is already handled by rules-default.ts).
      if (authRepoSet.has(c.repoName)) continue;
      let fields: ExtractedEntityField[] = [];
      try {
        fields = JSON.parse(c.fields_json) as ExtractedEntityField[];
      } catch {
        continue;
      }
      for (const f of fields) {
        const lower = f.name.toLowerCase();
        if (lower === `${normName}_id` && authFields.has('id')) continue;
        if (authFields.has(lower)) continue;
        findings.push({
          rule: 'schema_drift',
          severity: 'error',
          file: `[${c.repoName}] ${c.rel_path}`,
          line: c.start_line,
          message: `Cross-repo field "${f.name}" on "${c.name}" (${c.source_kind}) is missing from schema "${normName}".`,
          fix: `Sync with ${authRef}`,
        });
      }
    }
  }
  return findings;
}
