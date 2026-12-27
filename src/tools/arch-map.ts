import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { openRepoStore, type BesraStore } from '../adapters/sqlite-store.js';
import { runDefaultChecks } from '../checks/rules-default.js';
import { ARCH_MAP_DEFAULT_BYTES, ARCH_MAP_HARD_MAX_BYTES, enforceByteBudget } from '../core/budget.js';
import { normalizeRepoRoot } from '../core/paths.js';
import { ensureRepoSynced } from '../core/sync.js';
import {
  formatWorkspaceSummarySection,
  openWorkspaceStores,
  queryWorkspaceEntityHints,
  type OpenWorkspaceRepo,
} from '../core/workspace.js';
import { normalizeEntityName } from '../extractors/protocol.js';
import {
  queryArea,
  queryAuto,
  queryCompact,
  queryDocs,
  queryEntity,
  queryFileSkeleton,
  queryFlow,
  queryHandoff,
  queryImpact,
  queryPath,
  queryReuse,
} from '../store/queries.js';

export type ArchMapMode = 'auto' | 'compact' | 'area' | 'flow' | 'entity' | 'reuse' | 'docs' | 'path' | 'file' | 'impact' | 'handoff';

export interface ArchMapQuery {
  mode?: ArchMapMode;
  target?: string;
  paths?: string[];
  maxBytes?: number;
}

export interface ArchMapInput extends ArchMapQuery {
  cwd?: string;
  queries?: ArchMapQuery[];
}

const VALID_MODES: readonly ArchMapMode[] = ['auto', 'compact', 'area', 'flow', 'entity', 'reuse', 'docs', 'path', 'file', 'impact', 'handoff'];

function normalizeFilePaths(target: string, paths?: string[]): string[] {
  const raw = Array.isArray(paths) && paths.length > 0
    ? paths
    : target.includes(',')
      ? target.split(',')
      : target
        ? [target]
        : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}

function renderSingleView(
  store: BesraStore,
  repoRoot: string,
  mode: ArchMapMode,
  target: string,
  maxBytes: number,
  wsRepos?: readonly OpenWorkspaceRepo[],
  paths?: string[],
): { text: string; isError: boolean } {
  if (!VALID_MODES.includes(mode)) {
    return {
      text: `Invalid arch_map mode "${String(mode)}". Expected one of: ${VALID_MODES.join(', ')}.`,
      isError: true,
    };
  }
  const filePaths = mode === 'file' ? normalizeFilePaths(target, paths) : [];
  if (mode === 'file' && filePaths.length === 0) {
    return {
      text: 'arch_map mode="file" requires "target" or non-empty "paths".',
      isError: true,
    };
  }
  if ((mode === 'flow' || mode === 'entity' || mode === 'reuse' || mode === 'path' || mode === 'impact') && !target) {
    return {
      text: `arch_map mode="${mode}" requires a non-empty "target".`,
      isError: true,
    };
  }

  let card: string;
  switch (mode) {
    case 'auto':
      card = queryAuto(store, repoRoot, target, maxBytes);
      break;
    case 'compact':
      card = queryCompact(store, repoRoot, maxBytes);
      break;
    case 'area':
      card = queryArea(store, target, maxBytes);
      break;
    case 'flow':
      card = queryFlow(store, target, maxBytes);
      break;
    case 'entity':
      card = queryEntity(store, target, maxBytes, repoRoot);
      break;
    case 'reuse':
      card = queryReuse(store, target, maxBytes);
      break;
    case 'docs':
      card = queryDocs(store, target, maxBytes);
      break;
    case 'path':
      card = queryPath(store, target, maxBytes);
      break;
    case 'file':
      if (filePaths.length === 1) {
        card = queryFileSkeleton(store, filePaths[0]!, maxBytes, { repoRoot });
      } else {
        const perFileCap = Math.max(320, Math.floor((maxBytes - (filePaths.length - 1) * 7) / filePaths.length));
        card = filePaths.map((p) => queryFileSkeleton(store, p, perFileCap, { compact: true, repoRoot })).join('\n\n---\n\n');
      }
      break;
    case 'impact':
      card = queryImpact(store, repoRoot, target, maxBytes);
      break;
    case 'handoff': {
      let extraFindings: string[] = [];
      if (fs.existsSync(path.join(repoRoot, '.git'))) {
        try {
          const raw = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain'], {
            encoding: 'utf8',
            timeout: 1000,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          const dirty = new Set(
            raw
              .split(/\r?\n/)
              .filter((l) => l.length >= 4)
              .map((l) => l.slice(3).trim().replaceAll('\\', '/'))
              .filter(Boolean),
          );
          if (dirty.size > 0) {
            extraFindings = runDefaultChecks(store, dirty)
              .slice(0, 5)
              .map((f) => `- [${f.rule}:${f.severity}] ${f.file}:${f.line} ${f.message}`);
          }
        } catch {
          extraFindings = [];
        }
      }
      card = queryHandoff(store, repoRoot, maxBytes, extraFindings);
      break;
    }
  }

  if (wsRepos && wsRepos.length > 1) {
    if (mode === 'compact') {
      const wsSec = formatWorkspaceSummarySection(repoRoot, wsRepos);
      if (card.length + wsSec.length + 2 <= maxBytes) card = `${card}\n\n${wsSec}`;
    } else if (mode === 'entity' || mode === 'impact' || (mode === 'auto' && target && !target.includes('->')) || (mode === 'path' && target.includes('->'))) {
      const lookup = mode === 'path' ? (target.split('->').pop()?.trim() ?? target) : target;
      const hints = queryWorkspaceEntityHints(repoRoot, normalizeEntityName(lookup), wsRepos);
      if (hints.length > 0) {
        const wsSec = `## Cross-Repo\n${hints.join('\n')}`;
        if (Buffer.byteLength(card, 'utf8') + Buffer.byteLength(wsSec, 'utf8') + 2 <= maxBytes) {
          card = `${card}\n\n${wsSec}`;
        }
      }
    }
  }

  return { text: enforceByteBudget(card, maxBytes), isError: false };
}

function resolveBatchKey(
  store: BesraStore,
  mode: ArchMapMode,
  target: string,
  paths?: string[],
): string {
  if (mode === 'file') {
    return `file:${normalizeFilePaths(target, paths).map((p) => p.toLowerCase()).join(',')}`;
  }
  if ((mode === 'auto' || mode === 'entity') && target && !target.includes('->')) {
    const lower = target.toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '');
    const fRow = store.db
      .prepare(
        `SELECT rel_path FROM files
         WHERE lower(rel_path) = ? OR lower(rel_path) LIKE ?
         ORDER BY (lower(rel_path) = ?) DESC LIMIT 1`,
      )
      .get(lower, `%/${lower}`, lower) as { rel_path: string } | undefined;
    if (fRow) return `file:${fRow.rel_path.toLowerCase()}`;
    const stem = normalizeEntityName(target);
    const hasEnt = store.db
      .prepare('SELECT 1 FROM entities WHERE norm_name = ? OR lower(name) = lower(?) LIMIT 1')
      .get(stem, target);
    if (hasEnt) return `entity:${stem}`;
  }
  return `${mode}:${target.toLowerCase()}`;
}

export async function runArchMapTool(
  input: ArchMapInput,
  opts?: { defaultCwd?: string; env?: NodeJS.ProcessEnv; fastKernel?: boolean },
): Promise<{ text: string; isError: boolean }> {
  const repoRoot = normalizeRepoRoot(input.cwd ?? opts?.defaultCwd ?? process.cwd());
  const store = openRepoStore(repoRoot, { env: opts?.env });

  // Batch mode: 1-4 views in 1 turn sharing the 4.5 KB hard cap with a single sync.
  if (Array.isArray(input.queries) && input.queries.length > 0) {
    const hasTopTarget = typeof input.target === 'string' && input.target.trim().length > 0;
    const hasTopPaths = Array.isArray(input.paths) && input.paths.length > 0;
    if (hasTopTarget || hasTopPaths || input.mode !== undefined) {
      return {
        text: 'Conflicting arch_map params: pass either top-level mode/target/paths OR queries[], not both. Example: {"queries":[{"mode":"file","target":"src/app.ts"},{"mode":"impact","target":"src/app.ts"}]}',
        isError: true,
      };
    }
    const totalCap = Math.min(
      typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 512
        ? Math.trunc(input.maxBytes)
        : ARCH_MAP_HARD_MAX_BYTES,
      ARCH_MAP_HARD_MAX_BYTES,
    );
    await ensureRepoSynced(repoRoot, { store, env: opts?.env, fastKernel: opts?.fastKernel });
    // Deduplicate resolved targets BEFORE dividing the byte budget so e.g.
    // [{mode:"auto",target:"deals"},{mode:"auto",target:"Deal"}] renders once at full fidelity.
    const seenKeys = new Set<string>();
    const uniqueBatch: Array<{ m: ArchMapMode; t: string; paths?: string[]; maxBytes?: number }> = [];
    for (const q of input.queries.slice(0, 4)) {
      const t = (q.target ?? '').trim();
      const hasPaths = Array.isArray(q.paths) && q.paths.length > 0;
      const m: ArchMapMode = q.mode ?? (hasPaths ? 'file' : t ? 'auto' : 'compact');
      const key = resolveBatchKey(store, m, t, q.paths);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      uniqueBatch.push({ m, t, paths: q.paths, maxBytes: q.maxBytes });
    }
    const sepBytes = Math.max(0, uniqueBatch.length - 1) * 7;
    const avail = Math.max(512, totalCap - sepBytes);
    // When an auto/entity card is paired with lighter companion view(s) (e.g. docs/path/compact),
    // give the primary card up to ARCH_MAP_DEFAULT_BYTES while guaranteeing companions >= 1 KB.
    const budgets: number[] = (() => {
      if (uniqueBatch.length === 1) {
        return [Math.min(avail, ARCH_MAP_DEFAULT_BYTES)];
      }
      const primaryIdx = uniqueBatch.findIndex((b) => b.m === 'entity' || b.m === 'auto');
      const companionCount = uniqueBatch.length - 1;
      if (primaryIdx >= 0 && uniqueBatch.every((b, idx) => idx === primaryIdx || (b.m === 'docs' || b.m === 'path' || b.m === 'compact'))) {
        const primaryCap = Math.min(ARCH_MAP_DEFAULT_BYTES, avail - companionCount * 1024);
        const restEach = Math.max(512, Math.floor((avail - primaryCap) / companionCount));
        return uniqueBatch.map((_, idx) => (idx === primaryIdx ? primaryCap : restEach));
      }
      const even = Math.max(512, Math.floor(avail / uniqueBatch.length));
      return uniqueBatch.map(() => even);
    })();
    const chunks: string[] = [];
    const seenText = new Set<string>();
    let anyError = false;
    for (let i = 0; i < uniqueBatch.length; i++) {
      const q = uniqueBatch[i]!;
      const viewCap = budgets[i]!;
      const cap =
        typeof q.maxBytes === 'number' && q.maxBytes > 256
          ? Math.min(Math.trunc(q.maxBytes), viewCap)
          : viewCap;
      const r = renderSingleView(store, repoRoot, q.m, q.t, cap, undefined, q.paths);
      if (r.isError) anyError = true;
      if (seenText.has(r.text)) continue;
      seenText.add(r.text);
      chunks.push(r.text);
    }
    return {
      text: enforceByteBudget(chunks.join('\n\n---\n\n'), totalCap),
      isError: anyError && chunks.length === 1,
    };
  }

  const target = (input.target ?? '').trim();
  const hasPaths = Array.isArray(input.paths) && input.paths.length > 0;
  const mode: ArchMapMode = input.mode ?? (hasPaths ? 'file' : target ? 'auto' : 'compact');
  const filePaths = mode === 'file' ? normalizeFilePaths(target, input.paths) : [];
  const multiFileCap = filePaths.length >= 4 ? 6144 : ARCH_MAP_HARD_MAX_BYTES;
  const defaultForMode =
    mode === 'path'
      ? 1536
      : mode === 'file' && filePaths.length > 1
        ? multiFileCap
        : mode === 'file' || mode === 'impact' || mode === 'handoff'
          ? 2560
          : ARCH_MAP_DEFAULT_BYTES;
  const rawMax =
    typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 256
      ? Math.trunc(input.maxBytes)
      : defaultForMode;
  const hardMax = mode === 'file' && filePaths.length >= 4 ? 6144 : ARCH_MAP_HARD_MAX_BYTES;
  const maxBytes = Math.min(rawMax, hardMax);

  if (!VALID_MODES.includes(mode)) {
    return renderSingleView(store, repoRoot, mode, target, maxBytes, undefined, input.paths);
  }
  if (mode === 'file' && filePaths.length === 0) {
    return renderSingleView(store, repoRoot, mode, target, maxBytes, undefined, input.paths);
  }
  if ((mode === 'flow' || mode === 'entity' || mode === 'reuse' || mode === 'path' || mode === 'impact') && !target) {
    return renderSingleView(store, repoRoot, mode, target, maxBytes, undefined, input.paths);
  }

  await ensureRepoSynced(repoRoot, { store, env: opts?.env, fastKernel: opts?.fastKernel });
  const ws = await openWorkspaceStores(repoRoot, opts?.env);
  return renderSingleView(store, repoRoot, mode, target, maxBytes, ws?.repos, input.paths);
}
