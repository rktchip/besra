import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runChecks, type CheckCommandSpec, type RunChecksInput } from '../adapters/agy-fast.js';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { computeRepoTreeStamp, detectChangedFilesWithBasis, runArchCheck, type DiffBasis } from '../checks/engine.js';
import { enforceByteBudget, READ_SLICES_SAFE_DEFAULT_BYTES, TOOL_HARD_MAX_BYTES, utf8Bytes } from '../core/budget.js';
import { resolveAllowNativeBinary, type BesraProfile } from '../core/config.js';
import { normalizeRepoRoot } from '../core/paths.js';
import { ensureRepoSynced } from '../core/sync.js';
import { detectSubprojects, extractRuntimeManifest } from '../extractors/manifest-extractor.js';
import { queryLinkedTests } from '../store/queries.js';
import { condenseCheckOutput } from './check-condenser.js';

export const DEFAULT_SOFT_TIMEOUT_SEC = 45;

export interface BesraCheckCommandSpec extends Omit<CheckCommandSpec, 'command'> {
  command?: string;
  cmd?: string;
  run?: string;
  shell?: string;
  raw?: boolean;
}

export interface BesraRunChecksInput extends Partial<Omit<RunChecksInput, 'commands'>> {
  commands?: Array<string | BesraCheckCommandSpec>;
  affectedTests?: boolean;
  compile?: boolean;
  basis?: DiffBasis;
  baseRef?: string;
  raw?: boolean;
  archCheck?: boolean | { scope?: 'changed' | 'all'; basis?: DiffBasis; baseRef?: string };
  profile?: BesraProfile;
  touchedFiles?: string[];
}

function normalizeCommandSpecs(raw: readonly unknown[]): BesraCheckCommandSpec[] {
  const out: BesraCheckCommandSpec[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (typeof entry === 'string') {
      const cmd = entry.trim();
      if (cmd) out.push({ name: `cmd-${i + 1}`, command: cmd });
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const rawCmd = obj.command ?? obj.cmd ?? obj.run ?? obj.shell;
    if (typeof rawCmd !== 'string' || !rawCmd.trim()) continue;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : `cmd-${i + 1}`;
    const spec: BesraCheckCommandSpec = { name, command: rawCmd.trim() };
    if (typeof obj.cwd === 'string' && obj.cwd.trim()) spec.cwd = obj.cwd.trim();
    if (typeof obj.timeoutSec === 'number' && Number.isFinite(obj.timeoutSec)) spec.timeoutSec = obj.timeoutSec;
    if (typeof obj.raw === 'boolean') spec.raw = obj.raw;
    out.push(spec);
  }
  return out;
}

export interface DetectedCheckProvider {
  id: string;
  kind: 'compile' | 'test';
  command: string;
}

let cachedGlobalPytest: string | null | undefined;

function probeGlobalPytest(): string | null {
  if (cachedGlobalPytest !== undefined) return cachedGlobalPytest;
  for (const [cmd, args, label] of [
    ['pytest', ['--version'], 'pytest'],
    ['python', ['-m', 'pytest', '--version'], 'python -m pytest'],
    ['python3', ['-m', 'pytest', '--version'], 'python3 -m pytest'],
  ] as const) {
    try {
      execFileSync(cmd, args, { stdio: 'ignore', timeout: 3000 });
      cachedGlobalPytest = label;
      return cachedGlobalPytest;
    } catch {
      // try next candidate
    }
  }
  cachedGlobalPytest = null;
  return null;
}

function findPytestBin(repoRoot: string): string | null {
  const candidates =
    process.platform === 'win32'
      ? ['.venv/Scripts/pytest.exe', 'venv/Scripts/pytest.exe', '.venv/Scripts/pytest.cmd']
      : ['.venv/bin/pytest', 'venv/bin/pytest'];
  for (const rel of candidates) {
    if (fs.existsSync(path.join(repoRoot, rel))) return rel;
  }
  return probeGlobalPytest();
}

function findCppBuildDir(repoRoot: string): string | null {
  for (const dir of ['build', 'out/build', 'cmake-build-release', 'cmake-build-debug']) {
    const abs = path.join(repoRoot, dir);
    if (!fs.existsSync(abs)) continue;
    if (
      fs.existsSync(path.join(abs, 'CMakeCache.txt')) ||
      fs.existsSync(path.join(abs, 'build.ninja')) ||
      fs.existsSync(path.join(abs, 'CTestTestfile.cmake'))
    ) {
      return dir;
    }
  }
  return null;
}

function detectPythonPathPrefix(repoRoot: string): string {
  const exists = (rel: string): boolean => fs.existsSync(path.join(repoRoot, rel));
  const entries: string[] = [];
  if (exists('lib')) {
    entries.push('lib');
    if (exists('test')) entries.push('test');
  } else if (exists('src') && (exists('pyproject.toml') || exists('setup.py') || exists('pytest.ini'))) {
    entries.push('src');
  } else if (exists('tests/runtests.py')) {
    entries.push('.');
  }
  if (entries.length === 0) return '';
  if (process.platform === 'win32') {
    return `set PYTHONPATH=${entries.join(';')}${entries.length > 0 ? '&& ' : ''}`;
  }
  return `PYTHONPATH="${entries.join(':')}" `;
}

export function detectProjectCheckProviders(repoRoot: string): DetectedCheckProvider[] {
  const providers: DetectedCheckProvider[] = [];
  const exists = (rel: string): boolean => fs.existsSync(path.join(repoRoot, rel));

  // C / C++ / CUDA (Windows, Linux, macOS)
  const buildDir = findCppBuildDir(repoRoot);
  if (buildDir) {
    if (exists(path.join(buildDir, 'CMakeCache.txt'))) {
      providers.push({ id: 'cmake', kind: 'compile', command: `cmake --build ${buildDir} --parallel` });
    } else if (exists(path.join(buildDir, 'build.ninja'))) {
      providers.push({ id: 'ninja', kind: 'compile', command: `ninja -C ${buildDir}` });
    }
    if (exists(path.join(buildDir, 'CTestTestfile.cmake'))) {
      providers.push({ id: 'ctest', kind: 'test', command: `ctest --test-dir ${buildDir} --output-on-failure` });
    }
  } else if (process.platform === 'win32') {
    try {
      const sln = fs.readdirSync(repoRoot).find((f) => f.endsWith('.sln'));
      if (sln) providers.push({ id: 'msbuild', kind: 'compile', command: `msbuild "${sln}" /m /nologo` });
    } catch {
      // ignore unreadable root
    }
  } else if (exists('Makefile') && exists('src')) {
    providers.push({ id: 'make', kind: 'compile', command: 'make -j4' });
  }

  // Python (Django runtests.py + Windows .venv/Scripts + POSIX .venv/bin)
  if (exists('tests/runtests.py')) {
    const pyPrefix = detectPythonPathPrefix(repoRoot);
    providers.push({ id: 'django-runtests', kind: 'test', command: `${pyPrefix}python tests/runtests.py --parallel=1` });
  }
  if (exists('pytest.ini') || exists('pyproject.toml') || exists('tests') || exists('test')) {
    const pyBin = findPytestBin(repoRoot);
    const hasPyDir = (dir: string): boolean => {
      if (!exists(dir)) return false;
      try {
        return fs.readdirSync(path.join(repoRoot, dir)).some((f) => f.endsWith('.py'));
      } catch {
        return false;
      }
    };
    const hasPy = exists('pytest.ini') || exists('pyproject.toml') || hasPyDir('tests') || hasPyDir('test');
    if (hasPy && pyBin) {
      providers.push({ id: 'pytest', kind: 'test', command: `${detectPythonPathPrefix(repoRoot)}${pyBin}` });
    }
  }

  // TypeScript / Node
  if (exists('tsconfig.json')) {
    providers.push({ id: 'tsc', kind: 'compile', command: 'npx --no-install tsc --noEmit' });
  }
  // Go / Rust
  if (exists('go.mod')) {
    providers.push({ id: 'go', kind: 'compile', command: 'go build ./...' });
  }
  if (exists('Cargo.toml')) {
    providers.push({ id: 'cargo', kind: 'compile', command: 'cargo check' });
  } else if (exists('src-tauri/Cargo.toml')) {
    providers.push({ id: 'cargo', kind: 'compile', command: 'cargo check --manifest-path "src-tauri/Cargo.toml"' });
  }

  return providers;
}

function detectJsTestRunner(
  repoRoot: string,
  testScript: string | undefined,
  jsUnitTests: readonly string[] = [],
): { runner: 'vitest' | 'jest' | 'node' | 'none'; subDir?: string } {
  const s = (testScript ?? '').toLowerCase();
  if (s.includes('vitest')) return { runner: 'vitest' };
  if (s.includes('jest')) return { runner: 'jest' };
  const checkPkg = (pkgPath: string): 'vitest' | 'jest' | null => {
    if (!fs.existsSync(pkgPath)) return null;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        scripts?: Record<string, string>;
      };
      const all = { ...pkg.dependencies, ...pkg.devDependencies };
      if (all.vitest || (pkg.scripts?.test ?? '').toLowerCase().includes('vitest')) return 'vitest';
      if (all.jest || (pkg.scripts?.test ?? '').toLowerCase().includes('jest')) return 'jest';
    } catch {
      // ignore invalid package.json
    }
    return null;
  };
  const rootHit = checkPkg(path.join(repoRoot, 'package.json'));
  if (rootHit) return { runner: rootHit };
  // Check sub-project package.json (e.g. frontend/package.json in monorepos like OpenHands).
  const firstDirs = [...new Set(jsUnitTests.map((f) => f.split('/')[0]).filter((d): d is string => Boolean(d && !d.includes('.'))))];
  for (const dir of firstDirs) {
    const subHit = checkPkg(path.join(repoRoot, dir, 'package.json'));
    if (subHit) return { runner: subHit, subDir: dir };
  }
  // Never pass raw .ts/.tsx files to `node --test` (fails on TS/JSX/ESM syntax).
  if (jsUnitTests.some((f) => /\.[cm]?tsx?$/.test(f))) {
    return { runner: 'none' };
  }
  return { runner: 'node' };
}

function isCargoPackageManifest(absToml: string): boolean {
  try {
    return /^\s*\[package\]/m.test(fs.readFileSync(absToml, 'utf8'));
  } catch {
    return false;
  }
}

export function resolveTouchedCargoManifests(
  repoRoot: string,
  dirty: readonly string[],
): Array<{ dirRel: string; slug: string; command: string }> {
  const rustDirty = dirty
    .map((f) => f.replaceAll('\\', '/').replace(/^\.\//, ''))
    .filter((f) => (f.endsWith('.rs') || /(?:^|\/)Cargo\.toml$/.test(f)) && !/(?:^|\/)target\//.test(f));
  if (rustDirty.length === 0) return [];

  const seenDirs = new Set<string>();
  const normRoot = path.resolve(repoRoot);
  for (const rel of rustDirty) {
    const absFile = path.resolve(normRoot, rel);
    let cur = rel.endsWith('Cargo.toml') ? path.dirname(absFile) : path.dirname(absFile);
    while (cur.startsWith(normRoot)) {
      const candidate = path.join(cur, 'Cargo.toml');
      if (fs.existsSync(candidate) && isCargoPackageManifest(candidate)) {
        const dirRel = path.relative(normRoot, cur).replaceAll('\\', '/') || '.';
        seenDirs.add(dirRel);
        break;
      }
      if (cur === normRoot) break;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }

  const out: Array<{ dirRel: string; slug: string; command: string }> = [];
  for (const dirRel of [...seenDirs].slice(0, 6)) {
    const absDir = dirRel === '.' ? normRoot : path.join(normRoot, dirRel);
    const hasLib = fs.existsSync(path.join(absDir, 'src', 'lib.rs'));
    const hasMain = fs.existsSync(path.join(absDir, 'src', 'main.rs'));
    const targetFlag = hasLib && !hasMain ? ' --lib' : hasMain && !hasLib ? ' --bins' : '';
    const manifestFlag = dirRel === '.' ? '' : ` --manifest-path "${dirRel}/Cargo.toml"`;
    const slug = dirRel === '.' ? 'root' : dirRel.replaceAll('/', '-');
    out.push({ dirRel, slug, command: `cargo test${manifestFlag}${targetFlag}` });
  }
  if (out.length === 0 && fs.existsSync(path.join(normRoot, 'Cargo.toml'))) {
    return [{ dirRel: '.', slug: 'workspace', command: 'cargo test --workspace' }];
  }
  return out;
}

export function buildAffectedTestCommands(
  repoRoot: string,
  env?: NodeJS.ProcessEnv,
  basis?: DiffBasis,
  baseRef?: string,
  includeCompile = false,
  includeTests = true,
  touchedFiles?: readonly string[],
): { commands: CheckCommandSpec[]; basis: string; linkedTestPaths: string[]; providerIds: string[]; skippedNotes: string[]; pyDirty: string[] } {
  const detected = detectChangedFilesWithBasis(repoRoot, basis ?? 'working-tree', baseRef, !basis);
  const extraDirty = (touchedFiles ?? []).map((f) => f.replaceAll('\\', '/').replace(/^\.\//, '')).filter(Boolean);
  if (
    extraDirty.length > 0 &&
    extraDirty.every((f) => /\.(?:[cm]?js)$/i.test(f)) &&
    !fs.existsSync(path.join(repoRoot, 'package.json')) &&
    extraDirty.every((f) => {
      const seg = f.includes('/') ? f.slice(0, f.indexOf('/')) : '';
      return !seg || !fs.existsSync(path.join(repoRoot, seg, 'package.json'));
    })
  ) {
    const jsCheckFiles = extraDirty.filter((f) => fs.existsSync(path.join(repoRoot, f))).slice(0, 8);
    if (jsCheckFiles.length > 0) {
      return {
        commands: jsCheckFiles.map((f, i) => ({
          name: jsCheckFiles.length === 1 ? 'affected-node-check' : `affected-node-check-${i + 1}`,
          command: `node --check "${f}"`,
        })),
        basis: detected.basisLabel,
        linkedTestPaths: [],
        providerIds: ['node-check'],
        skippedNotes: [],
        pyDirty: [],
      };
    }
  }
  const dirty = [...new Set([...detected.files, ...extraDirty])];
  const pyDirty = dirty.filter((f) => f.endsWith('.py') && fs.existsSync(path.join(repoRoot, f)));
  const projectProviders = detectProjectCheckProviders(repoRoot);
  const providerIds: string[] = [];
  const skippedNotes: string[] = [];
  if (dirty.length === 0 && !includeCompile) {
    return { commands: [], basis: detected.basisLabel, linkedTestPaths: [], providerIds, skippedNotes, pyDirty };
  }

  const store = openRepoStore(repoRoot, { env });
  const rows =
    dirty.length > 0
      ? (store.db
          .prepare(`SELECT id, rel_path FROM files WHERE rel_path IN (${dirty.map(() => '?').join(',')})`)
          .all(...dirty) as Array<{ id: number; rel_path: string }>)
      : [];
  const fileIds = rows.map((r) => Number(r.id));
  const rawLinked = includeTests && dirty.length > 0 ? queryLinkedTests(store, fileIds, dirty, [], [], 6) : [];
  const testFiles = rawLinked
    .map((l) => /^-\s+(\S+)/.exec(l)?.[1] ?? '')
    .filter((f) => f && !f.startsWith('Run:'));
  const unique = [...new Set(testFiles)];
  const manifest = extractRuntimeManifest(repoRoot);
  const cmds: CheckCommandSpec[] = [];

  if (includeCompile) {
    const subprojects = detectSubprojects(repoRoot);
    const touchedSubRoots = new Set<string>();
    for (const d of dirty) {
      const clean = d.replaceAll('\\', '/');
      let best: string | null = null;
      for (const sp of subprojects) {
        if (sp.rootRel === '.') continue;
        if (clean.startsWith(`${sp.rootRel}/`) && (!best || sp.rootRel.length > best.length)) {
          best = sp.rootRel;
        }
      }
      if (best) touchedSubRoots.add(best);
    }
    const addedCmds = new Set<string>();
    // Prefer compile commands of touched sub-projects in monorepos (e.g., frontend/, src-tauri/).
    for (const sp of subprojects) {
      if (sp.rootRel !== '.' && touchedSubRoots.has(sp.rootRel) && sp.compileCmd && !addedCmds.has(sp.compileCmd)) {
        if (sp.compileCmd.includes('tsc') && !fs.existsSync(path.join(repoRoot, sp.rootRel, 'node_modules', 'typescript'))) {
          skippedNotes.push(`skipped ${sp.rootRel}:tsc (node_modules/typescript unavailable)`);
          continue;
        }
        addedCmds.add(sp.compileCmd);
        cmds.push({ name: `compile-${sp.rootRel.replaceAll('/', '-')}-${sp.kind}`, command: sp.compileCmd });
        providerIds.push(`${sp.rootRel}:${sp.kind}`);
      }
    }
    for (const p of projectProviders.filter((x) => x.kind === 'compile').slice(0, 2)) {
      if (p.id === 'tsc' && !fs.existsSync(path.join(repoRoot, 'node_modules', 'typescript'))) {
        skippedNotes.push('skipped tsc (node_modules/typescript unavailable)');
        continue;
      }
      if (!addedCmds.has(p.command)) {
        addedCmds.add(p.command);
        cmds.push({ name: `compile-${p.id}`, command: p.command });
        providerIds.push(p.id);
      }
    }
    if (!includeTests && cmds.length === 0 && pyDirty.length > 0) {
      providerIds.push('py_compile');
      cmds.push({ name: 'compile-py-compile', command: `python -m py_compile ${pyDirty.slice(0, 12).map((f) => `"${f}"`).join(' ')}` });
    }
  }

  if (includeTests) {
    const jsUnitTests = unique.filter(
      (f) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(f) && !/(?:^|\/)e2e\/|\.e2e\./i.test(f),
    );
    const hasDirtyExample = dirty.some((f) => /(?:^|\/)(?:examples|benchmarks|docs)\//i.test(f));
    const pyTests = unique.filter(
      (f) =>
        /(?:^|\/)test_[^/]+\.py$|_test\.py$/.test(f) &&
        (hasDirtyExample || !/(?:^|\/)(?:examples|benchmarks|docs)\//i.test(f)),
    );
    const cppTests = unique.filter((f) => /(?:test_|_test\.|_test\b).*\.(?:cpp|cc|cxx|cu)$/i.test(f));
    const goTests = unique.filter((f) => /_test\.go$/.test(f));

    if (jsUnitTests.length > 0) {
      const det = detectJsTestRunner(repoRoot, manifest.scripts.test, jsUnitTests);
      const hasSubNodeModules = det.subDir ? fs.existsSync(path.join(repoRoot, det.subDir, 'node_modules')) : fs.existsSync(path.join(repoRoot, 'node_modules'));
      if (det.runner === 'vitest' && hasSubNodeModules) {
        providerIds.push('vitest');
        const scoped = det.subDir
          ? jsUnitTests.filter((f) => f.startsWith(`${det.subDir}/`)).map((f) => `"${f.slice(det.subDir!.length + 1)}"`).join(' ')
          : jsUnitTests.map((f) => `"${f}"`).join(' ');
        const cmd = det.subDir ? `npx --prefix "${det.subDir}" vitest run ${scoped}` : `npx vitest run ${scoped}`;
        cmds.push({ name: 'affected-vitest', command: cmd });
      } else if (det.runner === 'jest' && hasSubNodeModules) {
        providerIds.push('jest');
        const quoted = jsUnitTests.map((f) => `"${f}"`).join(' ');
        cmds.push({ name: 'affected-jest', command: `npx jest ${quoted}` });
      } else if (det.runner === 'node') {
        providerIds.push('node');
        const quoted = jsUnitTests.map((f) => `"${f}"`).join(' ');
        cmds.push({ name: 'affected-node-tests', command: `node --no-warnings=ExperimentalWarning --test ${quoted}` });
      } else if (manifest.scripts.test && hasSubNodeModules) {
        providerIds.push('manifest-test');
        cmds.push({ name: 'affected-manifest-test', command: manifest.scripts.test });
      } else {
        skippedNotes.push(`skipped ${jsUnitTests.length} JS/TS test(s) (runner/node_modules unavailable)`);
      }
    }
    const isDjangoRepo = fs.existsSync(path.join(repoRoot, 'tests', 'runtests.py'));
    if (isDjangoRepo && pyDirty.length > 0) {
      const labels = new Set<string>();
      for (const f of pyTests) {
        const m = /^tests\/([^/]+)\//.exec(f);
        if (m?.[1]) labels.add(m[1]);
      }
      for (const f of pyDirty) {
        const parts = f.split('/');
        if (parts[0] === 'tests' && parts[1] && !parts[1].endsWith('.py')) {
          labels.add(parts[1]);
        } else if (parts[0] === 'django') {
          for (const seg of parts.slice(1, -1)) {
            if (fs.existsSync(path.join(repoRoot, 'tests', seg))) labels.add(seg);
          }
        }
      }
      if (labels.size > 0) {
        providerIds.push('django-runtests');
        const pyPrefix = detectPythonPathPrefix(repoRoot);
        cmds.push({
          name: 'affected-django-tests',
          command: `${pyPrefix}python tests/runtests.py --parallel=1 ${[...labels].slice(0, 6).join(' ')}`,
        });
      }
    } else if (pyTests.length > 0) {
      const pyBin = findPytestBin(repoRoot);
      const pyPrefix = detectPythonPathPrefix(repoRoot);
      if (pyBin) {
        providerIds.push('pytest');
        cmds.push({ name: 'affected-pytest', command: `${pyPrefix}${pyBin} ${pyTests.map((f) => `"${f}"`).join(' ')}` });
      } else if (pyDirty.length > 0) {
        providerIds.push('py_compile');
        cmds.push({ name: 'affected-py-compile', command: `python -m py_compile ${pyDirty.slice(0, 12).map((f) => `"${f}"`).join(' ')}` });
        skippedNotes.push(`pytest unavailable; fell back to py_compile`);
      } else {
        skippedNotes.push(`pytest unavailable; skipped ${pyTests.length} python test(s)`);
      }
    }
    if (cppTests.length > 0) {
      const ctestProv = projectProviders.find((p) => p.id === 'ctest');
      if (ctestProv) {
        const regex = cppTests.map((f) => path.posix.basename(f, path.posix.extname(f))).join('|');
        providerIds.push('ctest');
        cmds.push({ name: 'affected-ctest', command: `${ctestProv.command} -R "${regex}"` });
      }
    }
    if (goTests.length > 0) {
      providerIds.push('go');
      const pkgs = [...new Set(goTests.map((f) => `./${f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.'}`))];
      cmds.push({ name: 'affected-go-tests', command: `go test ${pkgs.join(' ')}` });
    }
    const cargoTargets = resolveTouchedCargoManifests(repoRoot, dirty);
    if (cargoTargets.length > 0) {
      providerIds.push('cargo');
      const testedDirs = new Set<string>();
      for (const ct of cargoTargets) {
        testedDirs.add(ct.dirRel);
        cmds.push({ name: `affected-cargo-${ct.slug}`, command: ct.command });
      }
      if (includeCompile) {
        const rootCargo = path.join(repoRoot, 'Cargo.toml');
        const rootWorkspaceOnly = fs.existsSync(rootCargo) && !isCargoPackageManifest(rootCargo);
        for (let i = cmds.length - 1; i >= 0; i--) {
          const c = cmds[i]!;
          if (!c.name?.startsWith('compile-')) continue;
          const cmd = c.command.trim();
          if (cmd === 'cargo check' && (testedDirs.has('.') || rootWorkspaceOnly)) {
            cmds.splice(i, 1);
            continue;
          }
          const m = /^cargo check --manifest-path "([^"]+)\/Cargo\.toml"$/.exec(cmd);
          if (m?.[1] && testedDirs.has(m[1])) {
            cmds.splice(i, 1);
          }
        }
      }
    }
    if (cmds.length === 0 && manifest.scripts.test) {
      providerIds.push('manifest-test');
      cmds.push({ name: 'manifest-test', command: manifest.scripts.test });
    }
  }
  return { commands: cmds, basis: detected.basisLabel, linkedTestPaths: unique, providerIds: [...new Set(providerIds)], skippedNotes, pyDirty };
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

const PY_ENV_CACHE_KEY = 'py_env_unavail_v1';
const PY_ENV_CACHE_TTL_MS = 86_400_000;

function stripVendorTips(text: string): string {
  return text.replace(
    /\nTip:\s*(?:for 1 lightweight command|use run_command for 1 command|omit outputMode)[^\n]*/g,
    '',
  );
}

function computePyEnvFingerprint(repoRoot: string, cmdStr: string): string {
  const binMatch = /^("[^"]+"|\S+(?:\s+-m\s+pytest)?)/.exec(cmdStr.trim());
  const bin = binMatch?.[1] ?? findPytestBin(repoRoot) ?? 'pytest';
  const markers = ['.venv', 'venv', 'pyproject.toml', 'requirements.txt', 'setup.cfg', 'poetry.lock', 'uv.lock'];
  const parts = [`bin=${bin}`];
  for (const rel of markers) {
    const abs = path.join(repoRoot, rel);
    try {
      const st = fs.statSync(abs);
      parts.push(`${rel}:${Math.trunc(st.mtimeMs)}:${st.size}`);
    } catch {
      // missing marker
    }
  }
  return parts.join('|');
}

function areAllModulesExternal(cwd: string, mods: readonly string[]): boolean {
  return (
    mods.length > 0 &&
    mods.every((mod) =>
      [mod, `${mod}.py`, `src/${mod}`, `src/${mod}.py`, `lib/${mod}`, `lib/${mod}.py`].every(
        (rel) => !fs.existsSync(path.join(cwd, rel)),
      ),
    )
  );
}

export async function runChecksTool(
  input: BesraRunChecksInput,
  opts?: {
    defaultCwd?: string;
    env?: NodeJS.ProcessEnv;
    fastKernel?: boolean;
    profile?: BesraProfile;
    allowNativeBinary?: boolean;
  },
): Promise<{ text: string; isError: boolean }> {
  const cwd = normalizeRepoRoot(input.cwd ?? opts?.defaultCwd ?? process.cwd());
  const allowNativeBinary = resolveAllowNativeBinary(opts?.allowNativeBinary, opts?.env);
  const parts: string[] = [];
  let isError = false;

  const archObj = typeof input.archCheck === 'object' ? input.archCheck : undefined;
  const effBasis = input.basis ?? archObj?.basis;
  const effBaseRef = input.baseRef ?? archObj?.baseRef;
  const availableProviders = allowNativeBinary ? detectProjectCheckProviders(cwd) : [];

  let effectiveCommands: BesraCheckCommandSpec[] = Array.isArray(input.commands) ? normalizeCommandSpecs(input.commands) : [];
  if (Array.isArray(input.commands) && input.commands.length > 0 && effectiveCommands.length === 0) {
    return {
      text: 'run_checks: commands entries require a non-empty string (`command` or `cmd`).',
      isError: true,
    };
  }
  let trackedTestPaths: string[] = [];
  let pyDirtyFiles: string[] = [];

  if (!allowNativeBinary && (effectiveCommands.length > 0 || input.affectedTests || input.compile)) {
    parts.push('[compile/tests skipped: ALLOW_NATIVE_BINARY=false — static WASM arch_check only]');
    effectiveCommands = [];
  } else if (effectiveCommands.length === 0 && (input.affectedTests || input.compile)) {
    await ensureRepoSynced(cwd, { env: opts?.env, fastKernel: opts?.fastKernel });
    const built = buildAffectedTestCommands(
      cwd,
      opts?.env,
      effBasis,
      effBaseRef,
      Boolean(input.compile),
      Boolean(input.affectedTests),
      input.touchedFiles,
    );
    effectiveCommands = built.commands;
    trackedTestPaths = built.linkedTestPaths;
    pyDirtyFiles = built.pyDirty;
    const modeLabel = input.compile && input.affectedTests ? 'affectedTests+compile' : input.compile ? 'compile' : 'affectedTests';
    if (effectiveCommands.length === 0) {
      const provHint = availableProviders.length > 0 ? ` | detected: ${availableProviders.map((p) => p.id).join(',')}` : '';
      const skipHint = built.skippedNotes.length > 0 ? ` (${built.skippedNotes.join('; ')})` : '';
      parts.push(`[${modeLabel} basis=${built.basis}${provHint}]${skipHint || ' no linked tests detected; pass commands:[...].'}`);
    } else {
      const provPart = built.providerIds.length > 0 ? ` providers=${built.providerIds.join(',')}` : '';
      const skipHint = built.skippedNotes.length > 0 ? ` | ${built.skippedNotes.join('; ')}` : '';
      parts.push(`[${modeLabel} basis=${built.basis}${provPart}] running: ${effectiveCommands.map((c) => c.command).join('; ')}${skipHint}`);
    }
  } else if (allowNativeBinary && availableProviders.length > 0 && effectiveCommands.length === 0) {
    parts.push(
      `[check providers available: ${availableProviders.map((p) => `${p.id} (${p.kind})`).join(', ')} — pass compile:true or affectedTests:true to run]`,
    );
  }

  const hasCommands = effectiveCommands.length > 0;
  if (hasCommands) {
    const anyRaw = Boolean(input.raw) || effectiveCommands.some((c) => Boolean(c.raw));
    const effectiveTimeout =
      typeof input.timeoutSec === 'number' && Number.isFinite(input.timeoutSec) && input.timeoutSec > 0
        ? Math.trunc(input.timeoutSec)
        : effectiveCommands.length > 4
          ? Math.min(90, DEFAULT_SOFT_TIMEOUT_SEC + (effectiveCommands.length - 4) * 5)
          : DEFAULT_SOFT_TIMEOUT_SEC;
    const strippedCommands: CheckCommandSpec[] = effectiveCommands
      .filter((c): c is BesraCheckCommandSpec & { command: string } => typeof c.command === 'string' && c.command.length > 0)
      .map(({ raw: _raw, cmd: _cmd, run: _run, shell: _shell, command, ...rest }) => ({ ...rest, command }));
    const isPyAffectedOnly =
      Boolean(input.affectedTests) &&
      !anyRaw &&
      strippedCommands.length > 0 &&
      strippedCommands.every((c) => c.name === 'affected-pytest' || c.name === 'affected-django-tests') &&
      pyDirtyFiles.length > 0;
    let pyEnvFp: string | null = null;
    let hasFailure = false;
    let envFallbackUsed = false;
    let cleanText = '';
    let isTimeout = false;

    if (isPyAffectedOnly) {
      pyEnvFp = computePyEnvFingerprint(cwd, strippedCommands[0]!.command);
      try {
        const store = openRepoStore(cwd, { env: opts?.env });
        const rawCache = store.getMeta(PY_ENV_CACHE_KEY);
        if (rawCache) {
          const parsed = JSON.parse(rawCache) as { fp?: string; missingMods?: string[]; ts?: number };
          if (
            parsed.fp === pyEnvFp &&
            typeof parsed.ts === 'number' &&
            Date.now() - parsed.ts < PY_ENV_CACHE_TTL_MS &&
            Array.isArray(parsed.missingMods) &&
            areAllModulesExternal(cwd, parsed.missingMods)
          ) {
            const pySlice = pyDirtyFiles.slice(0, 12);
            const pcRes = await runChecks({
              cwd,
              commands: [{ name: 'fallback-py-compile', command: `python -m py_compile ${pySlice.map((f) => `"${f}"`).join(' ')}` }],
              timeoutSec: 20,
              outputMode: 'compact',
            });
            const pcFailed = pcRes.isError || /\[FAIL\b/i.test(pcRes.text);
            envFallbackUsed = true;
            if (!pcFailed) {
              hasFailure = false;
              parts.push(
                `[affectedTests env-unavailable: pytest skipped (cached missing external/OS dep: ${parsed.missingMods.join(', ')}); fallback py_compile PASS (${pySlice.length} .py file(s))]`,
              );
            } else {
              hasFailure = true;
              parts.push(stripVendorTips(pcRes.text));
            }
          }
        }
      } catch {
        // ignore cache read errors
      }
    }

    if (!envFallbackUsed) {
      const res = await runChecks({
        cwd,
        commands: strippedCommands,
        concurrency: input.concurrency,
        timeoutSec: effectiveTimeout,
        outputMode: input.outputMode ?? 'full',
        maxChars: input.maxChars,
        failFast: input.failFast,
      });
      cleanText = stripVendorTips(res.text);
      isTimeout = /\[TIMEOUT\b|timed out/i.test(cleanText);
      hasFailure = res.isError || isTimeout || /\b[1-9]\d*\s+failed\b|\[FAIL\b/i.test(cleanText);

      // Graceful py_compile fallback when pytest/runtests hits only external/OS ModuleNotFoundError (no assertion failures).
      const hasRealTestFailure = /(?:^FAILED\s+|===+\s*FAILURES\s*===+|\b[1-9]\d*\s+failed,\s|\b[1-9]\d*\s+failed\s+in\b)/im.test(cleanText);
      let sawExternalOnly = false;
      if (
        hasFailure &&
        Boolean(input.affectedTests) &&
        strippedCommands.length > 0 &&
        strippedCommands.every((c) => c.name === 'affected-pytest' || c.name === 'affected-django-tests') &&
        !hasRealTestFailure &&
        pyDirtyFiles.length > 0
      ) {
        const missingMods = [...new Set([...cleanText.matchAll(/ModuleNotFoundError:\s*No module named ['"]([^'"]+)['"]/g)].map((m) => (m[1] ?? '').split('.')[0]!).filter(Boolean))];
        if (areAllModulesExternal(cwd, missingMods)) {
          sawExternalOnly = true;
          const pySlice = pyDirtyFiles.slice(0, 12);
          const pcRes = await runChecks({
            cwd,
            commands: [{ name: 'fallback-py-compile', command: `python -m py_compile ${pySlice.map((f) => `"${f}"`).join(' ')}` }],
            timeoutSec: 20,
            outputMode: 'compact',
          });
          const pcFailed = pcRes.isError || /\[FAIL\b/i.test(pcRes.text);
          if (!pcFailed) {
            hasFailure = false;
            envFallbackUsed = true;
            if (isPyAffectedOnly && pyEnvFp) {
              try {
                const store = openRepoStore(cwd, { env: opts?.env });
                store.setMeta(PY_ENV_CACHE_KEY, JSON.stringify({ fp: pyEnvFp, missingMods, ts: Date.now() }));
              } catch {
                // ignore cache write errors
              }
            }
            parts.push(
              `[affectedTests env-unavailable: pytest skipped (missing external/OS dep: ${missingMods.join(', ')}); fallback py_compile PASS (${pySlice.length} .py file(s))]`,
            );
          } else {
            parts.push(stripVendorTips(pcRes.text));
          }
        }
      }
      if (isPyAffectedOnly && !sawExternalOnly) {
        try {
          const store = openRepoStore(cwd, { env: opts?.env });
          if (store.getMeta(PY_ENV_CACHE_KEY)) store.setMeta(PY_ENV_CACHE_KEY, '');
        } catch {
          // ignore cache clear errors
        }
      }
    }

    // Extract any explicit test file paths mentioned in custom commands so test_runs records them too.
    if (trackedTestPaths.length === 0) {
      for (const c of strippedCommands) {
        if (typeof c.command !== 'string') continue;
        const m = c.command.match(/(?:src|tests?)\/[^\s"']+\.(?:test|spec)\.[cm]?[jt]sx?|tests?\/[^\s"']+\.py|[^\s"']+_test\.(?:go|py|cpp)/gi);
        if (m) trackedTestPaths.push(...m.map((x) => x.replaceAll('\\', '/')));
      }
    }
    if (trackedTestPaths.length > 0 && !envFallbackUsed) {
      try {
        const store = openRepoStore(cwd, { env: opts?.env });
        const stamp = computeRepoTreeStamp(cwd);
        store.recordTestRuns(
          [...new Set(trackedTestPaths)],
          hasFailure ? 'FAIL' : 'PASS',
          strippedCommands.map((c) => c.command).join('; '),
          stamp,
        );
      } catch {
        // ignore telemetry write errors
      }
    }

    if (!envFallbackUsed) {
      if (hasFailure && !anyRaw) {
        const touched =
          input.touchedFiles && input.touchedFiles.length > 0
            ? input.touchedFiles
            : detectChangedFilesWithBasis(cwd, effBasis, effBaseRef).files;
        const condensed = condenseCheckOutput(cleanText, { touchedFiles: touched });
        const timeoutNote = isTimeout
          ? `\n[soft timeout ${effectiveTimeout}s reached — partial condensed output; narrow command or pass timeoutSec]`
          : '';
        const header =
          condensed.reductionPct > 0
            ? `${condensed.text}${timeoutNote}\n[condensed ${condensed.origBytes}B -> ${condensed.condensedBytes}B (-${condensed.reductionPct}%); pass raw: true for full output]`
            : `${condensed.text}${timeoutNote}`;
        parts.push(header);
      } else if (!anyRaw && !hasFailure) {
        const condensed = condenseCheckOutput(cleanText, { mode: 'pass' });
        if (condensed.text) {
          if (condensed.origBytes > 1_500 && condensed.reductionPct >= 25) {
            parts.push(
              `${condensed.text}\n[condensed ${condensed.origBytes}B -> ${condensed.condensedBytes}B (-${condensed.reductionPct}%); pass raw: true for full output]`,
            );
          } else {
            parts.push(condensed.text);
          }
        } else {
          parts.push(cleanText);
        }
      } else {
        parts.push(cleanText);
      }
    }
    if (hasFailure) isError = true;
  }

  const runArch = Boolean(input.archCheck) || !hasCommands;
  if (runArch) {
    const scope = typeof input.archCheck === 'object' && input.archCheck?.scope === 'all' ? 'all' : 'changed';
    const check = await runBasicArchCheck(
      cwd,
      scope,
      opts?.env,
      allowNativeBinary ? opts?.fastKernel : false,
      input.profile ?? opts?.profile,
      effBasis,
      effBaseRef,
    );
    parts.push(check.text);
    if (!check.ok && !hasCommands) {
      isError = false;
    }
  }

  const outputCap =
    Boolean(input.raw) || effectiveCommands.some((c) => Boolean(c.raw))
      ? TOOL_HARD_MAX_BYTES
      : READ_SLICES_SAFE_DEFAULT_BYTES;
  return {
    text: enforceByteBudget(parts.join('\n\n'), outputCap),
    isError,
  };
}
