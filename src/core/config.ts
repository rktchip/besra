import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  APPLY_EDITS_MAX_BYTES,
  ARCH_MAP_DEFAULT_BYTES,
  ARCH_MAP_HARD_MAX_BYTES,
  TOOL_HARD_MAX_BYTES,
} from './budget.js';
import { getBesraDataDir, normalizeRepoRoot } from './paths.js';

export type BesraProfile = 'solo' | 'strict';

export interface BesraConfig {
  ignore: string[];
  maxCardBytes: number;
  hardMaxCardBytes: number;
  maxToolBytes: number;
  applyEditsMaxBytes: number;
  profile: BesraProfile;
  optionalRules: string[];
  fastKernel: boolean;
  layerRules?: Record<string, string[]>;
  ratchetMaxFindings?: number;
}

export const DEFAULT_BESRA_CONFIG: BesraConfig = {
  ignore: [],
  maxCardBytes: ARCH_MAP_DEFAULT_BYTES,
  hardMaxCardBytes: ARCH_MAP_HARD_MAX_BYTES,
  maxToolBytes: TOOL_HARD_MAX_BYTES,
  applyEditsMaxBytes: APPLY_EDITS_MAX_BYTES,
  profile: 'solo',
  optionalRules: [],
  fastKernel: false,
};

export function loadBesraConfig(repoRoot: string): BesraConfig {
  const root = normalizeRepoRoot(repoRoot);
  const cfgPath = path.join(root, '.besra.json');
  if (!fs.existsSync(cfgPath)) {
    return { ...DEFAULT_BESRA_CONFIG, ignore: [], optionalRules: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<BesraConfig>;
    return {
      ignore: Array.isArray(raw.ignore) ? raw.ignore.filter((v): v is string => typeof v === 'string') : [],
      maxCardBytes:
        typeof raw.maxCardBytes === 'number' && raw.maxCardBytes > 256
          ? Math.min(raw.maxCardBytes, ARCH_MAP_HARD_MAX_BYTES)
          : ARCH_MAP_DEFAULT_BYTES,
      hardMaxCardBytes:
        typeof raw.hardMaxCardBytes === 'number' && raw.hardMaxCardBytes > 256
          ? Math.min(raw.hardMaxCardBytes, ARCH_MAP_HARD_MAX_BYTES)
          : ARCH_MAP_HARD_MAX_BYTES,
      maxToolBytes:
        typeof raw.maxToolBytes === 'number' && raw.maxToolBytes > 512
          ? Math.min(raw.maxToolBytes, TOOL_HARD_MAX_BYTES)
          : TOOL_HARD_MAX_BYTES,
      applyEditsMaxBytes:
        typeof raw.applyEditsMaxBytes === 'number' && raw.applyEditsMaxBytes > 512
          ? Math.min(raw.applyEditsMaxBytes, APPLY_EDITS_MAX_BYTES)
          : APPLY_EDITS_MAX_BYTES,
      profile: raw.profile === 'strict' ? 'strict' : 'solo',
      optionalRules: Array.isArray(raw.optionalRules)
        ? raw.optionalRules.filter((v): v is string => typeof v === 'string')
        : [],
      fastKernel: Boolean(raw.fastKernel),
      layerRules:
        raw.layerRules && typeof raw.layerRules === 'object' && !Array.isArray(raw.layerRules)
          ? raw.layerRules
          : undefined,
      ratchetMaxFindings:
        typeof raw.ratchetMaxFindings === 'number' && Number.isFinite(raw.ratchetMaxFindings)
          ? Math.max(0, Math.trunc(raw.ratchetMaxFindings))
          : undefined,
    };
  } catch {
    return { ...DEFAULT_BESRA_CONFIG, ignore: [], optionalRules: [] };
  }
}

export function detectRepoStacks(repoRoot: string, relFiles: readonly string[]): string[] {
  const root = normalizeRepoRoot(repoRoot);
  const stacks = new Set<string>();
  const hasFile = (name: string): boolean => fs.existsSync(path.join(root, name));

  if (relFiles.some((f) => f.endsWith('.ts') || f.endsWith('.tsx')) || hasFile('tsconfig.json')) {
    stacks.add('typescript');
  }
  if (relFiles.some((f) => f.endsWith('.js') || f.endsWith('.jsx') || f.endsWith('.mjs'))) {
    stacks.add('javascript');
  }
  if (relFiles.some((f) => f.endsWith('.php')) || relFiles.some((f) => f.endsWith('composer.json')) || hasFile('composer.json')) {
    stacks.add('php');
  }
  if (relFiles.some((f) => f.endsWith('.kt') || f.endsWith('.java')) || hasFile('settings.gradle.kts') || hasFile('settings.gradle')) {
    stacks.add('android');
  }
  if (relFiles.some((f) => f.endsWith('.sql'))) {
    stacks.add('sql');
  }
  if (relFiles.some((f) => f.endsWith('.prisma'))) {
    stacks.add('prisma');
  }
  if (
    relFiles.some((f) => f.endsWith('.py') || f.endsWith('.pyi')) ||
    hasFile('pyproject.toml') ||
    hasFile('setup.cfg') ||
    hasFile('setup.py')
  ) {
    stacks.add('python');
  }
  if (relFiles.some((f) => f.endsWith('.go')) || hasFile('go.mod')) {
    stacks.add('go');
  }
  if (relFiles.some((f) => f.endsWith('.rs')) || hasFile('Cargo.toml')) {
    stacks.add('rust');
  }
  if (
    relFiles.some((f) => f.endsWith('.cs')) ||
    hasFile('Directory.Build.props') ||
    relFiles.some((f) => f.endsWith('.csproj'))
  ) {
    stacks.add('csharp');
  }
  if (
    relFiles.some((f) => /\.(?:c|h|cpp|hpp|cc|cxx|cu|cuh)$/i.test(f)) ||
    hasFile('CMakeLists.txt') ||
    hasFile('compile_commands.json')
  ) {
    stacks.add('cpp');
  }
  if (relFiles.some((f) => /(^|\/)ai(\/|$)|tool/i.test(f))) {
    stacks.add('ai');
  }
  return [...stacks].sort();
}

export function resolveAllowNativeBinary(
  explicitFlag?: boolean,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (typeof explicitFlag === 'boolean') return explicitFlag;
  const raw = env.ALLOW_NATIVE_BINARY?.trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  return true;
}

export function loadGlobalUserConfig(
  env: NodeJS.ProcessEnv = process.env,
): { clients?: string[]; fastKernel?: boolean } {
  try {
    const cfgPath = path.join(getBesraDataDir(env), 'config.json');
    if (!fs.existsSync(cfgPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
      clients?: unknown;
      fastKernel?: unknown;
    };
    return {
      clients: Array.isArray(parsed?.clients)
        ? parsed.clients.filter((c): c is string => typeof c === 'string')
        : undefined,
      fastKernel: typeof parsed?.fastKernel === 'boolean' ? parsed.fastKernel : undefined,
    };
  } catch {
    return {};
  }
}

export function resolveEffectiveFastKernel(
  explicitFlag: boolean | undefined,
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!resolveAllowNativeBinary(undefined, env)) return false;
  if (typeof explicitFlag === 'boolean') return explicitFlag;
  const cfgPath = path.join(normalizeRepoRoot(repoRoot), '.besra.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { fastKernel?: unknown };
      if (typeof raw?.fastKernel === 'boolean') return raw.fastKernel;
    } catch {
      // ignore malformed repo config
    }
  }
  return Boolean(loadGlobalUserConfig(env).fastKernel);
}
