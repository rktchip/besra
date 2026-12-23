import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runChecks, type CheckCommandSpec, type RunChecksInput } from '../adapters/agy-fast.js';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { detectChangedFilesWithBasis, runArchCheck, type DiffBasis } from '../checks/engine.js';
import { enforceByteBudget, TOOL_HARD_MAX_BYTES } from '../core/budget.js';
import type { BesraProfile } from '../core/config.js';
import { normalizeRepoRoot } from '../core/paths.js';
import { ensureRepoSynced } from '../core/sync.js';
import { extractRuntimeManifest } from '../extractors/manifest-extractor.js';
import { queryLinkedTests } from '../store/queries.js';
import { condenseCheckOutput } from './check-condenser.js';

export const DEFAULT_SOFT_TIMEOUT_SEC = 45;

export interface BesraCheckCommandSpec extends CheckCommandSpec {
  raw?: boolean;
}

export interface BesraRunChecksInput extends Partial<Omit<RunChecksInput, 'commands'>> {
  commands?: BesraCheckCommandSpec[];
  affectedTests?: boolean;
  basis?: DiffBasis;
  baseRef?: string;
  raw?: boolean;
  archCheck?: boolean | { scope?: 'changed' | 'all'; basis?: DiffBasis; baseRef?: string };
  profile?: BesraProfile;
}

function detectJsTestRunner(repoRoot: string, testScript: string | undefined): 'vitest' | 'jest' | 'node' {
  const s = (testScript ?? '').toLowerCase();
  if (s.includes('vitest')) return 'vitest';
  if (s.includes('jest')) return 'jest';
  const pkgPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const all = { ...pkg.dependencies, ...pkg.devDependencies };
      if (all.vitest) return 'vitest';
      if (all.jest) return 'jest';
    } catch {
      // ignore invalid package.json
    }
  }
  return 'node';
}

function buildAffectedTestCommands(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
  basis?: DiffBasis,
  baseRef?: string,
): { commands: CheckCommandSpec[]; basis: string } {
  const detected = detectChangedFilesWithBasis(repoRoot, basis ?? 'working-tree', baseRef, !basis);
  const dirty = detected.files;
  if (dirty.length === 0) return { commands: [], basis: detected.basisLabel };
  const store = openRepoStore(repoRoot, { env });
  const rows = store.db
    .prepare(`SELECT id, rel_path FROM files WHERE rel_path IN (${dirty.map(() => '?').join(',')})`)
    .all(...dirty) as Array<{ id: number; rel_path: string }>;
  const fileIds = rows.map((r) => Number(r.id));
  const rawLinked = queryLinkedTests(store, fileIds, dirty, [], [], 6);
  const testFiles = rawLinked
    .map((l) => /^-\s+(\S+)/.exec(l)?.[1] ?? '')
    .filter((f) => f && !f.startsWith('Run:'));
  const unique = [...new Set(testFiles)];
  const manifest = extractRuntimeManifest(repoRoot);
  const cmds: CheckCommandSpec[] = [];
  const jsUnitTests = unique.filter(
    (f) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f) && !/(?:^|\/)e2e\/|\.e2e\./i.test(f),
  );
  const pyTests = unique.filter((f) => /(?:^|\/)test_[^/]+\.py$|_test\.py$/.test(f));
  const goTests = unique.filter((f) => /_test\.go$/.test(f));
  if (jsUnitTests.length > 0) {
    const quoted = jsUnitTests.map((f) => `"${f}"`).join(' ');
    const runner = detectJsTestRunner(repoRoot, manifest.scripts.test);
    if (runner === 'vitest') {
      cmds.push({ name: 'affected-vitest', command: `npx vitest run ${quoted}` });
    } else if (runner === 'jest') {
      cmds.push({ name: 'affected-jest', command: `npx jest ${quoted}` });
    } else if (jsUnitTests.some((f) => /\.[cm]?tsx?$/.test(f)) && manifest.scripts.test) {
      cmds.push({ name: 'affected-manifest-test', command: manifest.scripts.test });
    } else {
      cmds.push({ name: 'affected-node-tests', command: `node --no-warnings=ExperimentalWarning --test ${quoted}` });
    }
  }
  if (pyTests.length > 0) {
    cmds.push({ name: 'affected-pytest', command: `pytest ${pyTests.map((f) => `"${f}"`).join(' ')}` });
  }
  if (goTests.length > 0) {
    const pkgs = [...new Set(goTests.map((f) => `./${f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.'}`))];
    cmds.push({ name: 'affected-go-tests', command: `go test ${pkgs.join(' ')}` });
  }
  if (cmds.length === 0 && manifest.scripts.test) {
    cmds.push({ name: 'manifest-test', command: manifest.scripts.test });
  }
  return { commands: cmds, basis: detected.basisLabel };
}

export async function runBasicArchCheck(
  repoRoot: string,
  scope: 'changed' | 'all',
  env?: NodeJS.ProcessEnv,
  fastKernel?: boolean,
  profile?: BesraProfile,
  basis?: DiffBasis,
  baseRef?: string,
): Promise<{ ok: boolean; text: string; findingCount: number }> {
  const report = await runArchCheck(repoRoot, { scope, basis, baseRef, env, fastKernel, profile });
  return {
    ok: report.ok,
    text: report.formatted,
    findingCount: report.findings.length,
  };
}

export async function runChecksTool(
  input: BesraRunChecksInput,
  opts?: { defaultCwd?: string; env?: NodeJS.ProcessEnv; fastKernel?: boolean; profile?: BesraProfile },
): Promise<{ text: string; isError: boolean }> {
  const cwd = normalizeRepoRoot(input.cwd ?? opts?.defaultCwd ?? process.cwd());
  const parts: string[] = [];
  let isError = false;

  const archObj = typeof input.archCheck === 'object' ? input.archCheck : undefined;
  const effBasis = input.basis ?? archObj?.basis;
  const effBaseRef = input.baseRef ?? archObj?.baseRef;

  let effectiveCommands: BesraCheckCommandSpec[] = Array.isArray(input.commands) ? [...input.commands] : [];
  if (effectiveCommands.length === 0 && input.affectedTests) {
    await ensureRepoSynced(cwd, { env: opts?.env, fastKernel: opts?.fastKernel });
    const built = buildAffectedTestCommands(cwd, opts?.env, effBasis, effBaseRef);
    effectiveCommands = built.commands;
    if (effectiveCommands.length === 0) {
      parts.push(`[affectedTests basis=${built.basis}] no linked tests detected; pass commands:[...].`);
    } else {
      parts.push(`[affectedTests basis=${built.basis}] running: ${effectiveCommands.map((c) => c.command).join('; ')}`);
    }
  }

  const hasCommands = effectiveCommands.length > 0;
  if (hasCommands) {
    const anyRaw =
      Boolean(input.raw) ||
      effectiveCommands.some((c) => Boolean(c.raw));
    const effectiveTimeout =
      typeof input.timeoutSec === 'number' && Number.isFinite(input.timeoutSec) && input.timeoutSec > 0
        ? Math.trunc(input.timeoutSec)
        : effectiveCommands.length > 4
          ? Math.min(90, DEFAULT_SOFT_TIMEOUT_SEC + (effectiveCommands.length - 4) * 5)
          : DEFAULT_SOFT_TIMEOUT_SEC;
    const strippedCommands: CheckCommandSpec[] = effectiveCommands.map(({ raw: _raw, ...rest }) => rest);
    const res = await runChecks({
      cwd,
      commands: strippedCommands,
      concurrency: input.concurrency,
      timeoutSec: effectiveTimeout,
      outputMode: input.outputMode ?? (anyRaw ? 'full' : 'compact'),
      maxChars: input.maxChars,
      failFast: input.failFast,
    });
    const cleanText = res.text.replace(/\nTip: for 1 lightweight command, prefer run_command[^\n]*/g, '');
    const isTimeout = /\[TIMEOUT\b|timed out/i.test(cleanText);
    const hasFailure =
      res.isError ||
      isTimeout ||
      /\b[1-9]\d*\s+failed\b|\[FAIL\b/i.test(cleanText);
    if (hasFailure && !anyRaw) {
      const condensed = condenseCheckOutput(cleanText);
      const timeoutNote = isTimeout
        ? `\n[soft timeout ${effectiveTimeout}s reached — partial condensed output; narrow command or pass timeoutSec]`
        : '';
      const header =
        condensed.reductionPct > 0
          ? `${condensed.text}${timeoutNote}\n[condensed ${condensed.origBytes}B -> ${condensed.condensedBytes}B (-${condensed.reductionPct}%); pass raw: true for full output]`
          : `${condensed.text}${timeoutNote}`;
      parts.push(header);
    } else {
      parts.push(cleanText);
    }
    if (hasFailure) isError = true;
  }

  const runArch = Boolean(input.archCheck) || !hasCommands;
  if (runArch) {
    const scope =
      typeof input.archCheck === 'object' && input.archCheck?.scope === 'all' ? 'all' : 'changed';
    const check = await runBasicArchCheck(cwd, scope, opts?.env, opts?.fastKernel, input.profile ?? opts?.profile, effBasis, effBaseRef);
    parts.push(check.text);
    if (!check.ok && !hasCommands) {
      isError = false;
    }
  }

  return {
    text: enforceByteBudget(parts.join('\n\n'), TOOL_HARD_MAX_BYTES),
    isError,
  };
}
