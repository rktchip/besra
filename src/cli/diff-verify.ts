import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { detectGitChangedFiles, hasValidTreeStamp, runArchCheck } from '../checks/engine.js';
import { packCardSections } from '../core/budget.js';
import { queryCoChangedFiles } from '../core/cochange.js';
import { normalizeRepoRoot } from '../core/paths.js';
import { ensureRepoSynced, extractOneFileFromSource } from '../core/sync.js';
import { queryLinkedTests } from '../store/queries.js';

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
 * High-signal cross-layer contract & blast-radius diff review.
 */
export async function runDiffVerify(
  repoRootRaw: string,
  opts: { base?: string; strict?: boolean; maxBytes?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<DiffVerifyResult> {
  const repoRoot = normalizeRepoRoot(repoRootRaw);
  const baseRef = opts.base ?? 'HEAD';
  const maxBytes = opts.maxBytes ?? 6144;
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
  const changedFileIds: number[] = [];
  const changedEntityNorms: string[] = [];
  const changedSymNames: string[] = [];

  for (const rel of changed.slice(0, 25)) {
    const oldSrc = readGitBaseSource(repoRoot, baseRef, rel);
    const oldRec = oldSrc !== null ? await extractOneFileFromSource(repoRoot, rel, oldSrc) : null;
    const fRow = store.db.prepare('SELECT id FROM files WHERE rel_path = ?').get(rel) as { id: number } | undefined;
    if (fRow) changedFileIds.push(Number(fRow.id));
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
      else if (oldExp.get(name) !== sig) {
        changedSignatures.push(`~ ${rel}: ${oldExp.get(name)} -> ${sig}`);
        changedSymNames.push(name);
      }
    }
    for (const [name, sig] of oldExp) {
      if (!newExp.has(name)) {
        removedExports.push(`- ${rel}: ${sig}`);
        changedSymNames.push(name);
      }
    }

    if (oldRec && fRow) {
      const newEnts = store.db
        .prepare('SELECT norm_name, fields_json FROM entities WHERE file_id = ?')
        .all(Number(fRow.id)) as Array<{ norm_name: string; fields_json: string }>;
      const oldEntMap = new Map(oldRec.entities.map((e) => [e.normName, e.fields.map((f) => f.name)]));
      for (const ne of newEnts) {
        if (!changedEntityNorms.includes(ne.norm_name)) changedEntityNorms.push(ne.norm_name);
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

  // Reverse 1-2 hop blast radius across imports, calls, API/IPC seams, and git co-changes.
  const impactedLines: string[] = [];
  const changedSet = new Set(changed);
  const visitedIds = new Set<number>(changedFileIds);
  const hop1Ids: number[] = [];
  if (changedFileIds.length > 0) {
    const ph = changedFileIds.map(() => '?').join(',');
    const hop1 = store.db
      .prepare(
        `SELECT DISTINCT sf.id, sf.rel_path, e.kind, e.confidence
         FROM edges e JOIN files sf ON sf.id = e.from_file_id
         WHERE e.to_file_id IN (${ph}) AND e.kind IN ('imports','calls','injects_di')
         ORDER BY sf.rel_path LIMIT 12`,
      )
      .all(...changedFileIds) as Array<{ id: number; rel_path: string; kind: string; confidence: string }>;
    for (const r of hop1) {
      if (changedSet.has(r.rel_path) || visitedIds.has(Number(r.id))) continue;
      visitedIds.add(Number(r.id));
      hop1Ids.push(Number(r.id));
      impactedLines.push(`- [hop1:${r.kind}/${r.confidence}] ${r.rel_path}`);
    }
    if (hop1Ids.length > 0 && impactedLines.length < 14) {
      const h2Ph = hop1Ids.map(() => '?').join(',');
      const hop2 = store.db
        .prepare(
          `SELECT DISTINCT sf.id, sf.rel_path, e.kind
           FROM edges e JOIN files sf ON sf.id = e.from_file_id
           WHERE e.to_file_id IN (${h2Ph}) AND e.kind IN ('imports','calls')
           ORDER BY sf.rel_path LIMIT 8`,
        )
        .all(...hop1Ids) as Array<{ id: number; rel_path: string; kind: string }>;
      for (const r of hop2) {
        if (changedSet.has(r.rel_path) || visitedIds.has(Number(r.id))) continue;
        visitedIds.add(Number(r.id));
        impactedLines.push(`- [hop2:${r.kind}] ${r.rel_path}`);
        if (impactedLines.length >= 14) break;
      }
    }
  }
  const seenCo = new Set<string>(changed);
  for (const rel of changed.slice(0, 6)) {
    for (const cc of queryCoChangedFiles(store, repoRoot, rel, 3)) {
      if (seenCo.has(cc.relPath)) continue;
      seenCo.add(cc.relPath);
      if (!impactedLines.some((l) => l.includes(cc.relPath))) {
        impactedLines.push(`- [co-change:${cc.count}x] ${cc.relPath}`);
      }
      if (impactedLines.length >= 16) break;
    }
  }

  // Linked / potentially stale docs referencing changed files.
  const staleDocs: string[] = [];
  if (changedFileIds.length > 0) {
    const ph = changedFileIds.map(() => '?').join(',');
    const dRows = store.db
      .prepare(
        `SELECT DISTINCT f.rel_path, e.line FROM edges e JOIN files f ON f.id = e.from_file_id
         WHERE e.kind = 'documents' AND e.to_file_id IN (${ph}) ORDER BY f.rel_path LIMIT 6`,
      )
      .all(...changedFileIds) as Array<{ rel_path: string; line: number }>;
    for (const dr of dRows) {
      if (!changedSet.has(dr.rel_path)) staleDocs.push(`- ${dr.rel_path}:${dr.line}`);
    }
  }

  // Exact minimal recommended test suite.
  const testLines = queryLinkedTests(
    store,
    [...changedFileIds, ...hop1Ids],
    changed,
    changedSymNames,
    changedEntityNorms,
    6,
  );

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
      { heading: 'Check Findings', priority: 1, minLines: Math.min(findingLines.length, 5), lines: findingLines },
      { heading: 'Impacted Dependents (Blast Radius)', priority: 2, minLines: Math.min(impactedLines.length, 4), lines: impactedLines },
      { heading: 'Recommended Test Run', priority: 2, minLines: Math.min(testLines.length, 3), lines: testLines },
      { heading: 'Stale / Linked Docs', priority: 2, minLines: 0, lines: staleDocs },
      { heading: 'Added Exports', priority: 3, minLines: 0, lines: addedExports.slice(0, 8) },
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
