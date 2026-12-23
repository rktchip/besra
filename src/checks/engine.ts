import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { openRepoStore, type BesraStore } from '../adapters/sqlite-store.js';
import { loadBesraConfig, type BesraProfile } from '../core/config.js';
import { normalizeRepoRoot } from '../core/paths.js';
import { ensureRepoSynced, syncTouchedFiles } from '../core/sync.js';
import { openWorkspaceStores, runWorkspaceSchemaDrift } from '../core/workspace.js';
import { detectActiveProviders } from '../extractors/entities/registry.js';
import { runDefaultChecks, type CheckFinding } from './rules-default.js';
import { runOptionalChecks } from './rules-optional.js';

export type DiffBasis = 'working-tree' | 'staged' | 'vs-ref' | 'vs-merge-base';

export interface ArchCheckOptions {
  scope?: 'changed' | 'all';
  basis?: DiffBasis;
  baseRef?: string;
  profile?: BesraProfile;
  changedFiles?: readonly string[];
  env?: NodeJS.ProcessEnv;
  fastKernel?: boolean;
}

export interface ArchCheckReport {
  ok: boolean;
  scope: 'changed' | 'all';
  activeProviders: string[];
  findings: CheckFinding[];
  deltaLine: string;
  formatted: string;
}

export function detectGitChangedFiles(repoRoot: string): string[] {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return [];
  try {
    const raw = execFileSync('git', ['-C', repoRoot, 'status', '--porcelain=v1', '-z'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const out: string[] = [];
    const tokens = raw.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const code = entry.slice(0, 2);
      const filePart = entry.slice(3).replaceAll('\\', '/');
      if (filePart) out.push(filePart);
      if (code.includes('R') || code.includes('C')) i++;
    }
    return out;
  } catch {
    return [];
  }
}

function resolveDefaultBaseRef(repoRoot: string): string | null {
  for (const cand of ['origin/main', 'main', 'origin/master', 'master']) {
    try {
      execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', cand], {
        timeout: 800,
        windowsHide: true,
        stdio: 'ignore',
      });
      return cand;
    } catch {
      // try next candidate
    }
  }
  return null;
}

export function detectChangedFilesWithBasis(
  repoRoot: string,
  basis: DiffBasis = 'working-tree',
  baseRef?: string,
  allowBranchFallback = false,
): { files: string[]; basisLabel: string } {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    return { files: [], basisLabel: basis };
  }
  const runDiff = (args: string[]): string[] => {
    try {
      const raw = execFileSync('git', ['-C', repoRoot, ...args], {
        encoding: 'utf8',
        timeout: 1500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return raw
        .split(/\r?\n/)
        .map((s) => s.trim().replaceAll('\\', '/'))
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  if (basis === 'staged') {
    return { files: runDiff(['diff', '--cached', '--name-only']), basisLabel: 'staged' };
  }

  if (basis === 'vs-ref') {
    const ref = baseRef?.trim() || resolveDefaultBaseRef(repoRoot) || 'HEAD~1';
    const range = ref.includes('..') ? ref : `${ref}..HEAD`;
    const merged = [...new Set([...runDiff(['diff', '--name-only', range]), ...detectGitChangedFiles(repoRoot)])];
    return { files: merged, basisLabel: `vs-ref (${range})` };
  }

  if (basis === 'vs-merge-base') {
    const ref = baseRef?.trim() || resolveDefaultBaseRef(repoRoot);
    let mb: string | null = null;
    if (ref) {
      try {
        mb = execFileSync('git', ['-C', repoRoot, 'merge-base', 'HEAD', ref], {
          encoding: 'utf8',
          timeout: 1200,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        mb = null;
      }
    }
    const label = mb ? `vs-merge-base (${ref})` : 'vs-ref (HEAD~1..HEAD)';
    const diffFiles = mb ? runDiff(['diff', '--name-only', `${mb}..HEAD`]) : runDiff(['diff', '--name-only', 'HEAD~1..HEAD']);
    const merged = [...new Set([...diffFiles, ...detectGitChangedFiles(repoRoot)])];
    return { files: merged, basisLabel: label };
  }

  const working = detectGitChangedFiles(repoRoot);
  if (working.length > 0 || !allowBranchFallback) {
    return { files: working, basisLabel: 'working-tree' };
  }
  return detectChangedFilesWithBasis(repoRoot, 'vs-merge-base', baseRef, false);
}

const MAX_STAMP_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Computes a deterministic tree-SHA stamp combining `git write-tree` (staged index)
 * and dirty working-tree file mtimes/sizes. Stored inside Besra's external SQLite DB
 * so repo edit tools cannot forge or delete it.
 */
export function computeRepoTreeStamp(repoRoot: string): string | null {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return null;
  try {
    const tree = execFileSync('git', ['-C', repoRoot, 'write-tree'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const dirty = detectGitChangedFiles(repoRoot).sort();
    const parts = [tree];
    for (const rel of dirty) {
      const abs = path.join(repoRoot, rel);
      try {
        const st = fs.statSync(abs);
        parts.push(`${rel}:${Math.trunc(st.mtimeMs)}:${st.size}`);
      } catch {
        parts.push(`${rel}:deleted`);
      }
    }
    return crypto.createHash('sha1').update(parts.join('|')).digest('hex');
  } catch {
    return null;
  }
}

export function hasValidTreeStamp(store: BesraStore, repoRoot: string): boolean {
  const cur = computeRepoTreeStamp(repoRoot);
  if (!cur) return false;
  const raw = store.getMeta('verified_tree_stamp');
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { sha?: string; at?: number };
    if (parsed.sha !== cur || typeof parsed.at !== 'number') return false;
    return Date.now() - parsed.at <= MAX_STAMP_AGE_MS;
  } catch {
    return false;
  }
}

export function formatDeltaLine(findings: readonly CheckFinding[]): string {
  if (findings.length === 0) return 'clean';
  const counts = new Map<string, number>();
  for (const f of findings) {
    counts.set(f.rule, (counts.get(f.rule) ?? 0) + 1);
  }
  return [...counts.entries()].map(([rule, cnt]) => `${cnt} ${rule}`).join(', ');
}

export async function runArchCheck(
  rawRepoRoot: string,
  opts: ArchCheckOptions = {},
): Promise<ArchCheckReport> {
  const repoRoot = normalizeRepoRoot(rawRepoRoot);
  const cfg = loadBesraConfig(repoRoot);
  const effectiveCfg = opts.profile ? { ...cfg, profile: opts.profile } : cfg;
  const scope: 'changed' | 'all' = opts.scope === 'all' ? 'all' : 'changed';
  const store = openRepoStore(repoRoot, { env: opts.env });

  await ensureRepoSynced(repoRoot, { store, env: opts.env, fastKernel: opts.fastKernel });

  let changedSet: ReadonlySet<string> | null = null;
  let scopeBasis = 'working-tree';
  if (scope === 'changed') {
    let list: string[];
    if (opts.changedFiles) {
      list = opts.changedFiles.map((p) => p.replaceAll('\\', '/'));
    } else {
      const detected = detectChangedFilesWithBasis(repoRoot, opts.basis ?? 'working-tree', opts.baseRef, false);
      list = detected.files;
      scopeBasis = detected.basisLabel;
    }
    if (list.length === 0) {
      return {
        ok: true,
        scope,
        activeProviders: [],
        findings: [],
        deltaLine: 'clean',
        formatted: `[arch_check scope=changed (${scopeBasis})] 0 changed files — clean.`,
      };
    }
    // Always force WASM extraction on changed files during arch_check so optional fast-kernel never drops signals.
    await syncTouchedFiles(repoRoot, list, { store, env: opts.env });
    changedSet = new Set(list);
  }

  const allFiles = (
    store.db.prepare('SELECT rel_path FROM files ORDER BY rel_path').all() as Array<{ rel_path: string }>
  ).map((r) => r.rel_path);

  const activeProviders = detectActiveProviders(repoRoot, allFiles);
  const findings: CheckFinding[] = [...runDefaultChecks(store, changedSet)];

  // Auto-gated provider checks (e.g., PocketBase rules ONLY when PocketBase is detected).
  for (const provider of activeProviders) {
    if (!provider.runChecks) continue;
    const provFindings = await provider.runChecks({
      repoRoot,
      store,
      allFiles,
      changedFiles: changedSet,
    });
    findings.push(...provFindings);
  }

  const optFindings = runOptionalChecks(store, effectiveCfg, changedSet, findings.length);
  findings.push(...optFindings);

  // Federated cross-repo schema_drift (zero overhead when no besra.workspace.json exists).
  const ws = await openWorkspaceStores(repoRoot, opts.env);
  if (ws && ws.repos.length > 1) {
    findings.push(...runWorkspaceSchemaDrift(repoRoot, ws.repos, changedSet));
  }

  const deltaLine = formatDeltaLine(findings);
  const providerIds = activeProviders.map((p) => p.id);
  const hasErrors = findings.some((f) => f.severity === 'error');
  if (!hasErrors) {
    const sha = computeRepoTreeStamp(repoRoot);
    if (sha) {
      store.setMeta('verified_tree_stamp', JSON.stringify({ sha, at: Date.now() }));
    }
  }

  const scopeDesc = scope === 'changed' ? scopeBasis : 'full-repo';
  if (findings.length === 0) {
    return {
      ok: true,
      scope,
      activeProviders: providerIds,
      findings,
      deltaLine,
      formatted: `[arch_check scope=${scope} (${scopeDesc}) providers=${providerIds.join(',') || 'none'}] 0 findings — clean.`,
    };
  }

  const lines = findings.slice(0, 30).map((f) => {
    const fix = f.fix ? ` | FIX: ${f.fix}` : '';
    return `- [${f.rule}:${f.severity}] ${f.file}:${f.line} ${f.message}${fix}`;
  });
  if (findings.length > 30) {
    lines.push(`- ... +${findings.length - 30} more finding(s)`);
  }

  return {
    ok: false,
    scope,
    activeProviders: providerIds,
    findings,
    deltaLine,
    formatted: `[arch_check scope=${scope} (${scopeDesc}) providers=${providerIds.join(',') || 'none'}] ${findings.length} finding(s):\n${lines.join('\n')}`,
  };
}
