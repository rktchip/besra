import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ALLOWED_ENV_EXAMPLE_NAMES, type SupportedLang } from '../core/paths.js';
import {
  countLines,
  normalizeEntityName,
  sha1Hex,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedFileRecord,
  type ExtractedSymbol,
} from './protocol.js';

export interface SubprojectInfo {
  rootRel: string; // '.' for repo root, or posix rel dir e.g. 'frontend', 'crates/weaver-core', 'src-tauri'
  kind: 'ts' | 'node' | 'python' | 'rust' | 'go';
  compileCmd?: string;
  testRunner?: 'vitest' | 'jest' | 'node' | 'pytest' | 'cargo' | 'go';
  testCmd?: string;
  hasNodeModules?: boolean;
}

const SUBPROJECT_SKIP_DIRS = new Set([
  '.git', '.besra', '.tectum', '.next', '.nuxt', '.venv', 'venv', 'node_modules',
  'target', 'dist', 'build', 'out', 'vendor', '_vendor', 'third_party',
  'tests', 'test', '__pycache__', 'fixtures', 'examples', 'docs', 'backups',
  'evaluation', 'benchmarks', 'test-results', 'playwright-report', 'screenshots',
]);

export function detectSubprojects(repoRoot: string): SubprojectInfo[] {
  const out: SubprojectInfo[] = [];
  const seen = new Set<string>();

  const inspectDir = (absDir: string, rootRel: string): void => {
    const key = rootRel.toLowerCase();
    if (seen.has(key)) return;
    const has = (f: string): boolean => fs.existsSync(path.join(absDir, f));
    const prefixPrefix = rootRel === '.' ? '' : `--prefix "${rootRel}" `;

    if (has('package.json') || has('tsconfig.json')) {
      const hasTs = has('tsconfig.json');
      const hasNm = has('node_modules') || (rootRel !== '.' && fs.existsSync(path.join(repoRoot, 'node_modules')));
      let testRunner: SubprojectInfo['testRunner'];
      let testCmd: string | undefined;
      if (has('package.json')) {
        try {
          const pkg = JSON.parse(fs.readFileSync(path.join(absDir, 'package.json'), 'utf8')) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
            scripts?: Record<string, string>;
          };
          const all = { ...pkg.dependencies, ...pkg.devDependencies };
          const ts = (pkg.scripts?.test ?? '').toLowerCase();
          if (all.vitest || ts.includes('vitest')) {
            testRunner = 'vitest';
            testCmd = rootRel === '.' ? 'npx vitest run' : `npx ${prefixPrefix}vitest run`;
          } else if (all.jest || ts.includes('jest')) {
            testRunner = 'jest';
            testCmd = rootRel === '.' ? 'npx jest' : `npx ${prefixPrefix}jest`;
          } else if (pkg.scripts?.test) {
            testRunner = 'node';
            testCmd = rootRel === '.' ? pkg.scripts.test : `npm --prefix "${rootRel}" test`;
          }
        } catch {
          // ignore malformed package.json
        }
      }
      seen.add(key);
      out.push({
        rootRel,
        kind: hasTs ? 'ts' : 'node',
        compileCmd: hasTs && hasNm ? (rootRel === '.' ? 'npx --no-install tsc --noEmit' : `npx ${prefixPrefix}tsc --noEmit`) : undefined,
        testRunner,
        testCmd,
        hasNodeModules: hasNm,
      });
      return;
    }

    if (has('Cargo.toml')) {
      seen.add(key);
      const manifestFlag = rootRel === '.' ? '' : ` --manifest-path "${rootRel}/Cargo.toml"`;
      out.push({
        rootRel,
        kind: 'rust',
        compileCmd: `cargo check${manifestFlag}`,
        testRunner: 'cargo',
        testCmd: `cargo test${manifestFlag}`,
      });
      return;
    }

    if (has('pyproject.toml') || has('pytest.ini')) {
      seen.add(key);
      out.push({
        rootRel,
        kind: 'python',
        testRunner: 'pytest',
      });
      return;
    }

    if (has('go.mod')) {
      seen.add(key);
      out.push({
        rootRel,
        kind: 'go',
        compileCmd: rootRel === '.' ? 'go build ./...' : `go -C "${rootRel}" build ./...`,
        testRunner: 'go',
        testCmd: rootRel === '.' ? 'go test ./...' : `go -C "${rootRel}" test ./...`,
      });
    }
  };

  inspectDir(repoRoot, '.');
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > 2 || out.length >= 16) return;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || SUBPROJECT_SKIP_DIRS.has(ent.name) || /^(?:target|build|cmake-build|dist|out)[-_]/i.test(ent.name)) continue;
      const subAbs = path.join(dir, ent.name);
      const subRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const before = out.length;
      inspectDir(subAbs, subRel);
      if (out.length === before && depth < 2) {
        walk(subAbs, subRel, depth + 1);
      }
    }
  };
  walk(repoRoot, '', 1);
  return out;
}

export interface RuntimeManifest {
  frameworks: string[];
  scripts: Record<string, string>;
  envExampleKeys: string[];
  envExampleFile: string | null;
  envExampleByDir: Array<{ dirPrefix: string; file: string; keys: string[] }>;
  conventions: string[];
  deploySignals: string[];
  mixedDeploy: boolean;
}

const MAJOR_MINOR_RE = /(\d+)\.(\d+)/;
const TOP_DEP_NAMES = new Set([
  'typescript', 'react', 'next', 'vue', 'svelte', 'express', 'fastify', 'hono', 'zod',
  'electron', 'astro', 'remix', 'nuxt', '@sveltejs/kit', 'solid-js', '@angular/core',
  '@nestjs/core', '@trpc/server', 'graphql',
  'prisma', 'drizzle-orm', 'pocketbase', 'tailwindcss', 'vite', 'vitest', 'jest',
  'laravel/framework', 'symfony/framework-bundle', 'guzzlehttp/guzzle',
  'fastapi', 'django', 'flask', 'sqlalchemy', 'pydantic', 'httpx', 'requests', 'pytest',
  'tauri', 'axum', 'actix-web', 'tokio', 'sqlx', 'serde', 'reqwest',
  'rusqlite', 'clap', 'windows', 'tracing', 'eframe', 'iced',
  'gin-gonic/gin', 'echo', 'gorm.io/gorm',
]);

function normalizeMajorMinor(raw: string): string {
  const m = MAJOR_MINOR_RE.exec(raw);
  return m ? `${m[1]}.${m[2]}` : raw.replace(/^[\^~>=<*]+/, '').trim();
}

function collectManifestDirs(repoRoot: string): string[] {
  const dirs = [repoRoot];
  const seen = new Set<string>([path.resolve(repoRoot).toLowerCase()]);
  const addDir = (d: string): void => {
    const key = path.resolve(d).toLowerCase();
    if (seen.has(key) || dirs.length >= 16) return;
    try {
      if (!fs.statSync(d).isDirectory()) return;
    } catch {
      return;
    }
    seen.add(key);
    dirs.push(d);
  };
  const expandMemberPattern = (pat: string): void => {
    const clean = pat.trim().replaceAll('\\', '/').replace(/\/+$/, '');
    if (!clean) return;
    if (clean.endsWith('/*')) {
      const parent = path.join(repoRoot, clean.slice(0, -2));
      try {
        for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
          if (ent.isDirectory() && !ent.name.startsWith('.')) addDir(path.join(parent, ent.name));
        }
      } catch {
        // ignore missing workspace dir
      }
    } else if (!clean.includes('*')) {
      addDir(path.join(repoRoot, clean));
    }
  };
  // Include workspace members declared in root Cargo.toml or package.json.
  try {
    const rootCargo = path.join(repoRoot, 'Cargo.toml');
    if (fs.existsSync(rootCargo)) {
      const raw = fs.readFileSync(rootCargo, 'utf8');
      const wsBlock = /\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/m.exec(raw);
      if (wsBlock?.[1]) {
        for (const m of wsBlock[1].matchAll(/["']([^"']+)["']/g)) {
          if (m[1]) expandMemberPattern(m[1]);
        }
      }
    }
  } catch {
    // ignore
  }
  try {
    const rootPkg = path.join(repoRoot, 'package.json');
    if (fs.existsSync(rootPkg)) {
      const pkg = JSON.parse(fs.readFileSync(rootPkg, 'utf8')) as {
        workspaces?: string[] | { packages?: string[] };
      };
      const list = Array.isArray(pkg.workspaces) ? pkg.workspaces : pkg.workspaces?.packages ?? [];
      for (const pat of list) {
        if (typeof pat === 'string') expandMemberPattern(pat);
      }
    }
  } catch {
    // ignore
  }
  try {
    for (const ent of fs.readdirSync(repoRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.') || ['node_modules', 'vendor', 'dist', 'build', 'pb_data'].includes(ent.name)) {
        continue;
      }
      addDir(path.join(repoRoot, ent.name));
    }
  } catch {
    // ignore
  }
  return dirs.slice(0, 16);
}

const manifestCache = new Map<string, { fingerprint: string; value: RuntimeManifest }>();

const DEPLOY_CONTAINER_COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'] as const;
const DEPLOY_PAAS_FILES = ['vercel.json', 'netlify.toml', 'fly.toml', 'render.yaml', 'railway.json', 'wrangler.toml'] as const;

function readGitLastDate(repoRoot: string, relFile: string): string | null {
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return null;
  try {
    const out = execFileSync('git', ['-C', repoRoot, 'log', '-n', '1', '--format=%cs', '--', relFile], {
      encoding: 'utf8',
      timeout: 500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

function computeManifestFingerprint(dirs: readonly string[]): string {
  const probeFiles = [
    'package.json',
    'composer.json',
    'pyproject.toml',
    'go.mod',
    'Cargo.toml',
    'CMakeLists.txt',
    'Dockerfile',
    ...DEPLOY_CONTAINER_COMPOSE_FILES,
    ...DEPLOY_PAAS_FILES,
    ...ALLOWED_ENV_EXAMPLE_NAMES,
  ];
  const parts: string[] = [];
  for (const dir of dirs) {
    for (const f of probeFiles) {
      const p = path.join(dir, f);
      try {
        const st = fs.statSync(p);
        parts.push(`${p}:${Math.trunc(st.mtimeMs)}:${st.size}`);
      } catch {
        // missing
      }
    }
  }
  return parts.join('|');
}

/**
 * Extracts runtime manifest metadata (frameworks + major.minor versions, runnable scripts,
 * and .env.example variable names ONLY). Strictly NEVER opens .env or .env.local.
 */
export function extractRuntimeManifest(repoRoot: string): RuntimeManifest {
  const dirs = collectManifestDirs(repoRoot);
  const fingerprint = computeManifestFingerprint(dirs);
  const cached = manifestCache.get(repoRoot);
  if (cached && cached.fingerprint === fingerprint) {
    return cached.value;
  }

  const frameworks: string[] = [];
  const seenFw = new Set<string>();
  const scripts: Record<string, string> = {};
  const envExampleKeys: string[] = [];
  let envExampleFile: string | null = null;
  const envExampleByDir: Array<{ dirPrefix: string; file: string; keys: string[] }> = [];
  const seenEnvFiles = new Set<string>();

  const pushFw = (name: string, ver: string): void => {
    if (seenFw.size >= 8) return;
    const key = name.toLowerCase();
    if (seenFw.has(key)) return;
    seenFw.add(key);
    const short = name.split('/').pop() ?? name;
    frameworks.push(ver ? `${short} ${normalizeMajorMinor(ver)}` : short);
  };

  for (const dir of dirs) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
          scripts?: Record<string, string>;
        };
        const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
        for (const [dep, ver] of Object.entries(allDeps)) {
          if (TOP_DEP_NAMES.has(dep.toLowerCase())) pushFw(dep, ver);
        }
        for (const s of ['test', 'typecheck', 'lint', 'build']) {
          if (!scripts[s] && typeof pkg.scripts?.[s] === 'string') {
            const raw = pkg.scripts[s]!;
            scripts[s] = raw.length > 36 ? (s === 'test' ? 'npm test' : `npm run ${s}`) : raw;
          }
        }
      } catch {
        // ignore invalid json
      }
    }

    const composerPath = path.join(dir, 'composer.json');
    if (fs.existsSync(composerPath)) {
      try {
        const comp = JSON.parse(fs.readFileSync(composerPath, 'utf8')) as {
          require?: Record<string, string>;
          scripts?: Record<string, string | string[]>;
        };
        for (const [dep, ver] of Object.entries(comp.require ?? {})) {
          if (dep === 'php' || TOP_DEP_NAMES.has(dep.toLowerCase())) pushFw(dep, ver);
        }
        for (const s of ['test', 'lint']) {
          const val = comp.scripts?.[s];
          if (!scripts[s] && typeof val === 'string') scripts[s] = val.slice(0, 60);
        }
      } catch {
        // ignore
      }
    }

    const pyPath = path.join(dir, 'pyproject.toml');
    if (fs.existsSync(pyPath)) {
      try {
        const raw = fs.readFileSync(pyPath, 'utf8');
        const reqPy = /requires-python\s*=\s*["']([^"']+)["']/.exec(raw);
        if (reqPy?.[1]) pushFw('python', reqPy[1]);
        for (const dep of ['fastapi', 'django', 'flask', 'sqlalchemy', 'pydantic', 'httpx', 'requests', 'pytest']) {
          const re = new RegExp(`["']${dep}(?:\\[[\\w,]+\\])?([>=<~^!\\d.]+)?["']`, 'i');
          const m = re.exec(raw);
          if (m) pushFw(dep, m[1] ?? '');
        }
      } catch {
        // ignore
      }
    }

    const goModPath = path.join(dir, 'go.mod');
    if (fs.existsSync(goModPath)) {
      try {
        const raw = fs.readFileSync(goModPath, 'utf8');
        const goVer = /^\s*go\s+(\d+\.\d+)/m.exec(raw);
        if (goVer?.[1]) pushFw('go', goVer[1]);
      } catch {
        // ignore
      }
    }

    const cargoPath = path.join(dir, 'Cargo.toml');
    if (fs.existsSync(cargoPath)) {
      try {
        const raw = fs.readFileSync(cargoPath, 'utf8');
        for (const dep of ['tauri', 'axum', 'actix-web', 'tokio', 'sqlx', 'serde', 'reqwest', 'rusqlite', 'clap', 'windows', 'tracing', 'eframe', 'iced']) {
          const m = new RegExp(`^\\s*${dep}\\s*=\\s*(?:["']([^"']+)["']|\\{[^}]*version\\s*=\\s*["']([^"']+)["'])`, 'm').exec(raw);
          if (m) pushFw(dep, m[1] ?? m[2] ?? '');
        }
      } catch {
        // ignore
      }
    }

    const cmakePath = path.join(dir, 'CMakeLists.txt');
    if (fs.existsSync(cmakePath)) {
      try {
        const raw = fs.readFileSync(cmakePath, 'utf8');
        const cxxStd = /CMAKE_CXX_STANDARD\s+(\d+)/.exec(raw);
        if (cxxStd?.[1]) pushFw('c++', cxxStd[1]);
        if (/enable_language\([^)]*\bCUDA\b|project\([^)]*\bCUDA\b|find_package\(\s*CUDAToolkit/i.test(raw)) {
          pushFw('cuda', '');
        }
        const cmakeVer = /cmake_minimum_required\([^)]*VERSION\s+(\d+\.\d+)/i.exec(raw);
        if (cmakeVer?.[1]) pushFw('cmake', cmakeVer[1]);
      } catch {
        // ignore
      }
    }

    if (fs.existsSync(path.join(dir, 'deno.json')) || fs.existsSync(path.join(dir, 'deno.jsonc'))) {
      pushFw('deno', '');
    }
    if (fs.existsSync(path.join(dir, 'bunfig.toml')) || fs.existsSync(path.join(dir, 'bun.lock')) || fs.existsSync(path.join(dir, 'bun.lockb'))) {
      pushFw('bun', '');
    }
    const gemPath = path.join(dir, 'Gemfile');
    if (fs.existsSync(gemPath)) {
      try {
        const raw = fs.readFileSync(gemPath, 'utf8');
        pushFw(/\bgem\s+['"]rails['"]/i.test(raw) ? 'rails' : 'ruby', '');
      } catch {
        pushFw('ruby', '');
      }
    }
    const mixPath = path.join(dir, 'mix.exs');
    if (fs.existsSync(mixPath)) {
      try {
        const raw = fs.readFileSync(mixPath, 'utf8');
        pushFw(/:phoenix\b/.test(raw) ? 'phoenix' : 'elixir', '');
      } catch {
        pushFw('elixir', '');
      }
    }
    if (fs.existsSync(path.join(dir, 'Package.swift'))) {
      pushFw('swift', '');
    }
    const pubspecPath = path.join(dir, 'pubspec.yaml');
    if (fs.existsSync(pubspecPath)) {
      try {
        const raw = fs.readFileSync(pubspecPath, 'utf8');
        pushFw(/^\s*flutter:/m.test(raw) ? 'flutter' : 'dart', '');
      } catch {
        pushFw('dart', '');
      }
    }
    if (fs.existsSync(path.join(dir, 'Chart.yaml'))) {
      pushFw('helm', '');
    }
    try {
      if (fs.readdirSync(dir).some((n) => n.endsWith('.csproj'))) {
        pushFw('dotnet', '');
      }
    } catch {
      // ignore
    }

    // ONLY read explicit allowlisted example files (NEVER .env or .env.local).
    const envScanDirs = [dir];
    if (dir !== repoRoot) {
      for (const sub of ['backend', 'server', 'api', 'web', 'frontend']) {
        const subDir = path.join(dir, sub);
        try {
          if (fs.statSync(subDir).isDirectory()) envScanDirs.push(subDir);
        } catch {
          // missing
        }
      }
    }
    for (const scanDir of envScanDirs) {
      for (const name of ALLOWED_ENV_EXAMPLE_NAMES) {
        const envPath = path.join(scanDir, name);
        if (!fs.existsSync(envPath)) continue;
        const rel = path.relative(repoRoot, envPath).replaceAll('\\', '/');
        if (seenEnvFiles.has(rel)) continue;
        seenEnvFiles.add(rel);
        try {
          const raw = fs.readFileSync(envPath, 'utf8');
          const keys: string[] = [];
          for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const m = /^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/.exec(trimmed);
            if (m?.[1] && !keys.includes(m[1])) {
              keys.push(m[1]);
            }
          }
          const dirRel = path.relative(repoRoot, scanDir).replaceAll('\\', '/');
          const dirPrefix = !dirRel || dirRel === '.' ? '' : `${dirRel}/`;
          envExampleByDir.push({ dirPrefix, file: rel, keys });
          if (envExampleKeys.length === 0) {
            envExampleFile = rel;
            envExampleKeys.push(...keys);
          }
          break;
        } catch {
          // ignore
        }
      }
    }
  }
  envExampleByDir.sort((a, b) => b.dirPrefix.length - a.dirPrefix.length);

  const conventions: string[] = [];
  const fwLower = frameworks.map((f) => f.toLowerCase());
  const pickConv = (label: string, names: readonly string[]): void => {
    const hit = names.find((n) => fwLower.some((f) => f.startsWith(`${n} `) || f === n));
    if (hit) conventions.push(`${label}=${hit}`);
  };
  pickConv('http', ['ky', 'axios', 'httpx', 'requests', 'reqwest', 'guzzlehttp']);
  pickConv('validation', ['zod', 'pydantic', 'serde']);
  pickConv('orm', ['prisma', 'drizzle-orm', 'sqlalchemy', 'django', 'sqlx', 'gorm.io']);
  pickConv('test', ['vitest', 'jest', 'pytest']);
  if (!conventions.some((c) => c.startsWith('test=')) && scripts.test?.includes('node --test')) {
    conventions.push('test=node:test');
  }
  if (fs.existsSync(path.join(repoRoot, 'pnpm-workspace.yaml'))) conventions.push('monorepo=pnpm');
  else if (fs.existsSync(path.join(repoRoot, 'turbo.json'))) conventions.push('monorepo=turbo');
  else if (fs.existsSync(path.join(repoRoot, 'nx.json'))) conventions.push('monorepo=nx');

  const deployItems: Array<{ label: string; file: string }> = [];
  let hasContainer = false;
  let hasPaas = false;
  for (const cf of DEPLOY_CONTAINER_COMPOSE_FILES) {
    const p = path.join(repoRoot, cf);
    if (!fs.existsSync(p)) continue;
    hasContainer = true;
    const svcs: string[] = [];
    try {
      const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
      let inServices = false;
      for (const ln of lines) {
        if (/^services:\s*$/.test(ln)) {
          inServices = true;
          continue;
        }
        if (inServices) {
          if (/^[A-Za-z0-9_-]+:/.test(ln)) break;
          const m = /^  ([A-Za-z0-9_.-]+):\s*$/.exec(ln);
          if (m?.[1] && svcs.length < 6) svcs.push(m[1]);
        }
      }
    } catch {
      // ignore
    }
    deployItems.push({ label: svcs.length > 0 ? `docker-compose (${svcs.join(', ')})` : 'docker-compose', file: cf });
    break;
  }
  if (fs.existsSync(path.join(repoRoot, 'Dockerfile'))) {
    hasContainer = true;
    deployItems.push({ label: 'Dockerfile', file: 'Dockerfile' });
  }
  for (const pf of DEPLOY_PAAS_FILES) {
    if (fs.existsSync(path.join(repoRoot, pf))) {
      hasPaas = true;
      deployItems.push({ label: pf, file: pf });
    }
  }
  const mixedDeploy = hasContainer && hasPaas;
  const deploySignals = deployItems.map((item) => {
    if (!mixedDeploy) return item.label;
    const dt = readGitLastDate(repoRoot, item.file);
    return dt ? `${item.label} [${dt}]` : item.label;
  });

  const result: RuntimeManifest = { frameworks, scripts, envExampleKeys, envExampleFile, envExampleByDir, conventions, deploySignals, mixedDeploy };
  manifestCache.set(repoRoot, { fingerprint, value: result });
  return result;
}

export function formatRuntimeManifestLines(m: RuntimeManifest): string[] {
  const lines: string[] = [];
  if (m.frameworks.length > 0) {
    lines.push(`- Versions: ${m.frameworks.slice(0, 8).join(', ')}`);
  }
  const scriptEntries = Object.entries(m.scripts);
  if (scriptEntries.length > 0) {
    lines.push(`- Commands: ${scriptEntries.map(([k, v]) => `${k}=\`${v}\``).join(' | ')}`);
  }
  if (m.envExampleKeys.length > 0) {
    const shown = m.envExampleKeys.slice(0, 8).join(', ');
    const extra = m.envExampleKeys.length > 8 ? ` (+${m.envExampleKeys.length - 8})` : '';
    lines.push(`- Env keys (${m.envExampleFile ?? '.env.example'}, ${m.envExampleKeys.length}): ${shown}${extra}`);
  }
  if (m.conventions.length > 0) {
    lines.push(`- Conventions: ${m.conventions.join(', ')}`);
  }
  if (m.deploySignals.length > 0) {
    lines.push(
      `- Deploy: ${m.deploySignals.join(', ')}${m.mixedDeploy ? ' (mixed deploy configs — check batch_search(git) to confirm active target)' : ''}`,
    );
  }
  return lines;
}

export function formatSessionManifestLine(m: RuntimeManifest): string | null {
  const parts: string[] = [];
  if (m.frameworks.length > 0) parts.push(`deps: ${m.frameworks.slice(0, 4).join(', ')}`);
  if (m.scripts.test) parts.push(`test: ${m.scripts.test}`);
  else if (m.scripts.typecheck) parts.push(`typecheck: ${m.scripts.typecheck}`);
  if (m.mixedDeploy && m.deploySignals.length > 0) {
    parts.push(`deploy: mixed (${m.deploySignals.join(', ')}; check batch_search(git))`);
  }
  return parts.length > 0 ? parts.join(' | ') : null;
}

export function extractOpenApiFile(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang = 'openapi',
): ExtractedFileRecord {
  const symbols: ExtractedSymbol[] = [];
  const entities: ExtractedEntity[] = [];
  let parseError: string | null = null;

  if (relPath.toLowerCase().endsWith('.json')) {
    try {
      const spec = JSON.parse(source) as {
        paths?: Record<string, Record<string, { operationId?: string; summary?: string }>>;
        components?: { schemas?: Record<string, { required?: string[]; properties?: Record<string, { type?: string }> }> };
        definitions?: Record<string, { required?: string[]; properties?: Record<string, { type?: string }> }>;
      };
      for (const [routePath, methods] of Object.entries(spec.paths ?? {})) {
        for (const [method, op] of Object.entries(methods ?? {})) {
          if (!/^(?:get|post|put|patch|delete|head|options)$/i.test(method)) continue;
          const name = op?.operationId ?? `${method.toUpperCase()} ${routePath}`;
          symbols.push({
            fqn: `${relPath}#${method.toUpperCase()} ${routePath}`,
            name,
            kind: 'route',
            signature: `${method.toUpperCase()} ${routePath}`.slice(0, 120),
            startLine: 1,
            endLine: 1,
            isExported: true,
            loc: 1,
          });
        }
      }
      const schemas = { ...(spec.components?.schemas ?? {}), ...(spec.definitions ?? {}) };
      for (const [name, schema] of Object.entries(schemas)) {
        const reqSet = new Set(schema?.required ?? []);
        const fields: ExtractedEntityField[] = Object.entries(schema?.properties ?? {}).map(([fname, fdef]) => ({
          name: fname,
          type: fdef?.type ?? 'any',
          required: reqSet.has(fname),
        }));
        entities.push({
          name,
          normName: normalizeEntityName(name),
          sourceKind: 'api_dto',
          startLine: 1,
          endLine: 1,
          fields,
        });
      }
    } catch {
      parseError = 'Invalid JSON in OpenAPI specification.';
    }
  } else {
    // Lightweight pure-JS YAML extractor for indented OpenAPI paths & component schemas.
    const lines = source.split(/\r?\n/);
    let section: 'none' | 'paths' | 'schemas' = 'none';
    let currentPath = '';
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (/^paths\s*:/.test(line)) {
        section = 'paths';
        continue;
      }
      if (/^schemas\s*:/.test(trimmed) || /^definitions\s*:/.test(line)) {
        section = 'schemas';
        continue;
      }
      if (/^[A-Za-z]/.test(line) && !/^components\s*:/.test(line)) {
        section = 'none';
        continue;
      }
      if (section === 'paths') {
        const pm = /^\s{2}(\/[^\s:]+)\s*:/.exec(line);
        if (pm?.[1]) {
          currentPath = pm[1];
          continue;
        }
        const mm = /^\s{4}(get|post|put|patch|delete)\s*:/i.exec(line);
        if (mm?.[1] && currentPath) {
          symbols.push({
            fqn: `${relPath}#${mm[1].toUpperCase()} ${currentPath}`,
            name: `${mm[1].toUpperCase()} ${currentPath}`,
            kind: 'route',
            signature: `${mm[1].toUpperCase()} ${currentPath}`,
            startLine: i + 1,
            endLine: i + 1,
            isExported: true,
            loc: 1,
          });
        }
      } else if (section === 'schemas') {
        const sm = /^\s{4}([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(line);
        if (sm?.[1]) {
          entities.push({
            name: sm[1],
            normName: normalizeEntityName(sm[1]),
            sourceKind: 'api_dto',
            startLine: i + 1,
            endLine: i + 1,
            fields: [],
          });
        }
      }
    }
  }

  return {
    relPath,
    lang,
    mtimeMs: stat.mtimeMs,
    byteSize: stat.byteSize,
    contentHash: sha1Hex(source),
    loc: countLines(source),
    layer: 'api',
    parseError,
    symbols,
    edges: [],
    entities,
    entityRelations: [],
    loopIoSites: [],
  };
}

export function extractGraphQlFile(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang = 'graphql',
): ExtractedFileRecord {
  const symbols: ExtractedSymbol[] = [];
  const entities: ExtractedEntity[] = [];
  const lines = source.split(/\r?\n/);

  let i = 0;
  while (i < lines.length) {
    const m = /^\s*(type|input)\s+([A-Za-z_][A-Za-z0-9_]*)[^{]*\{/.exec(lines[i]!);
    if (!m) {
      i++;
      continue;
    }
    const kindWord = m[1]!;
    const name = m[2]!;
    const startLine = i + 1;
    const fields: ExtractedEntityField[] = [];
    let j = i + 1;
    while (j < lines.length && !lines[j]!.includes('}')) {
      const fm = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*:\s*([^#\s]+)/.exec(lines[j]!);
      if (fm?.[1] && fm[2]) {
        const ftype = fm[2].trim();
        fields.push({ name: fm[1], type: ftype, required: ftype.endsWith('!') });
        if (name === 'Query' || name === 'Mutation') {
          symbols.push({
            fqn: `${relPath}#${name}.${fm[1]}`,
            name: `${name}.${fm[1]}`,
            kind: 'route',
            signature: `${name}.${fm[1]}: ${ftype}`,
            startLine: j + 1,
            endLine: j + 1,
            isExported: true,
            loc: 1,
          });
        }
      }
      j++;
    }
    if (name !== 'Query' && name !== 'Mutation') {
      entities.push({
        name,
        normName: normalizeEntityName(name),
        sourceKind: 'api_dto',
        startLine,
        endLine: j + 1,
        fields,
        meta: { graphqlKind: kindWord },
      });
    }
    i = j + 1;
  }

  return {
    relPath,
    lang,
    mtimeMs: stat.mtimeMs,
    byteSize: stat.byteSize,
    contentHash: sha1Hex(source),
    loc: countLines(source),
    layer: 'api',
    parseError: null,
    symbols,
    edges: [],
    entities,
    entityRelations: [],
    loopIoSites: [],
  };
}
