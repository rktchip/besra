import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { detectGitChangedFiles, hasValidTreeStamp, runArchCheck } from '../checks/engine.js';
import { packCardSections } from '../core/budget.js';
import { normalizeRepoRoot } from '../core/paths.js';
import { ensureRepoSynced, extractOneFileFromSource } from '../core/sync.js';

export interface DiffVerifyResult {
  ok: boolean;
  text: string;
  changedFiles: string[];
  addedExports: string[];
  removedExports: string[];
  changedSignatures: string[];
  hasErrors: boolean;
}

function readGitBaseSource(repoRoot: string, baseRef: string, relPath: string): string | null {
  try {
    return execFileSync('git', ['-C', repoRoot, 'show', `${baseRef}:${relPath}`], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

function listChangedVsBase(repoRoot: string, baseRef: string | undefined): string[] {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return [];
  if (!baseRef) return detectGitChangedFiles(repoRoot);
  try {
    const out = execFileSync('git', ['-C', repoRoot, 'diff', '--name-only', baseRef], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const dirty = detectGitChangedFiles(repoRoot);
    return [...new Set([...out.split(/\r?\n/).map((s) => s.trim().replaceAll('\\', '/')).filter(Boolean), ...dirty])];
  } catch {
    return detectGitChangedFiles(repoRoot);
  }
}

/**
 * 1-second deterministic pre-commit behavioral diff (Graphify PR diff + Tectum git-guard parity).
 */
export async function runDiffVerify(
  repoRootRaw: string,
  opts: { base?: string; strict?: boolean; maxBytes?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<DiffVerifyResult> {
  const repoRoot = normalizeRepoRoot(repoRootRaw);
  const baseRef = opts.base ?? 'HEAD';
  const maxBytes = opts.maxBytes ?? 2560;
  const changed = listChangedVsBase(repoRoot, opts.base);
  if (changed.length === 0) {
    return {
      ok: true,
      text: '# Besra Diff Verify\nNo changed files.',
      changedFiles: [],
      addedExports: [],
      removedExports: [],
      changedSignatures: [],
      hasErrors: false,
    };
  }

  const store = openRepoStore(repoRoot, { env: opts.env });
  await ensureRepoSynced(repoRoot, { store, env: opts.env });

  const addedExports: string[] = [];
  const removedExports: string[] = [];
  const changedSignatures: string[] = [];
  const schemaDeltas: string[] = [];

  for (const rel of changed.slice(0, 25)) {
    const oldSrc = readGitBaseSource(repoRoot, baseRef, rel);
    const oldRec = oldSrc !== null ? await extractOneFileFromSource(repoRoot, rel, oldSrc) : null;
    const fRow = store.db.prepare('SELECT id FROM files WHERE rel_path = ?').get(rel) as { id: number } | undefined;
    const newSyms = fRow
      ? (store.db
          .prepare('SELECT name, signature, is_exported FROM symbols WHERE file_id = ?')
          .all(Number(fRow.id)) as Array<{ name: string; signature: string; is_exported: number }>)
      : [];
    const oldExp = new Map<string, string>();
    for (const s of oldRec?.symbols ?? []) {
      if (s.isExported) oldExp.set(s.name, s.signature);
    }
    const newExp = new Map<string, string>();
    for (const s of newSyms) {
      if (s.is_exported) newExp.set(s.name, s.signature);
    }
    for (const [name, sig] of newExp) {
      if (!oldExp.has(name)) addedExports.push(`+ ${rel}: ${sig}`);
      else if (oldExp.get(name) !== sig) changedSignatures.push(`~ ${rel}: ${oldExp.get(name)} -> ${sig}`);
    }
    for (const [name, sig] of oldExp) {
      if (!newExp.has(name)) removedExports.push(`- ${rel}: ${sig}`);
    }

    if (oldRec && fRow) {
      const newEnts = store.db
        .prepare('SELECT norm_name, fields_json FROM entities WHERE file_id = ?')
        .all(Number(fRow.id)) as Array<{ norm_name: string; fields_json: string }>;
      const oldEntMap = new Map(oldRec.entities.map((e) => [e.normName, e.fields.map((f) => f.name)]));
      for (const ne of newEnts) {
        const oldFields = oldEntMap.get(ne.norm_name);
        if (!oldFields) continue;
        let curFields: string[] = [];
        try {
          curFields = (JSON.parse(ne.fields_json) as Array<{ name: string }>).map((f) => f.name);
        } catch {
          curFields = [];
        }
        const added = curFields.filter((f) => !oldFields.includes(f));
        const removed = oldFields.filter((f) => !curFields.includes(f));
        if (added.length > 0 || removed.length > 0) {
          schemaDeltas.push(`- ${ne.norm_name}: ${added.map((f) => `+${f}`).concat(removed.map((f) => `-${f}`)).join(', ')}`);
        }
      }
    }
  }

  if (opts.strict && !opts.base && hasValidTreeStamp(store, repoRoot)) {
    return {
      ok: true,
      text: `# Besra Diff Verify (${changed.length} files | [stamp: verified])`,
      changedFiles: changed,
      addedExports: [],
      removedExports: [],
      changedSignatures: [],
      hasErrors: false,
    };
  }

  const check = await runArchCheck(repoRoot, { scope: 'changed', changedFiles: changed, env: opts.env });
  const hasErrors = check.findings.some((f) => f.severity === 'error');
  const findingLines = check.findings
    .slice(0, 8)
    .map((f) => `- [${f.rule}:${f.severity}] ${f.file}:${f.line} ${f.message}`);

  const text = packCardSections(
    `# Besra Diff Verify (${changed.length} files vs ${baseRef} | ${check.deltaLine})`,
    [
      { heading: 'Removed Exports', priority: 1, minLines: Math.min(removedExports.length, 4), lines: removedExports.slice(0, 8) },
      { heading: 'Changed Signatures', priority: 1, minLines: Math.min(changedSignatures.length, 4), lines: changedSignatures.slice(0, 8) },
      { heading: 'Schema Deltas', priority: 1, minLines: Math.min(schemaDeltas.length, 3), lines: schemaDeltas.slice(0, 6) },
      { heading: 'Added Exports', priority: 2, minLines: 0, lines: addedExports.slice(0, 8) },
      { heading: 'Check Findings', priority: 1, minLines: Math.min(findingLines.length, 5), lines: findingLines },
    ],
    maxBytes,
  );

  return {
    ok: opts.strict ? !hasErrors : check.ok,
    text,
    changedFiles: changed,
    addedExports,
    removedExports,
    changedSignatures,
    hasErrors,
  };
}
