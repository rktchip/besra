import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { closeStore, openRepoStore } from '../adapters/sqlite-store.js';
import {
  detectRepoStacks,
  loadGlobalUserConfig,
  resolveAllowNativeBinary,
  resolveEffectiveFastKernel,
  type BesraProfile,
} from '../core/config.js';
import { getBesraDataDir, normalizeRepoRoot, walkRepoSourceFiles } from '../core/paths.js';
import { ensureRepoSynced, type SyncProgressEvent } from '../core/sync.js';
import { detectActiveProviders } from '../extractors/entities/registry.js';
import { BESRA_VERSION, loadAgentsTemplate } from '../mcp/server.js';

export type BesraClient =
  | 'auto'
  | 'all'
  | 'antigravity'
  | 'claude'
  | 'cursor'
  | 'codex'
  | 'windsurf'
  | 'cline'
  | 'roo'
  | 'copilot'
  | 'gemini-cli'
  | 'opencode'
  | 'aider'
  | 'zed'
  | 'continue'
  | 'amazonq'
  | 'junie'
  | 'hermes'
  | 'local';
export type ConcreteBesraClient = Exclude<BesraClient, 'auto' | 'all'>;
export type BesraInitMode = 'mcp' | 'cli';

const LOCAL_LLM_TEMPLATE = `# Besra Local LLM Rules
1. Call \`arch_map({ mode: "compact" })\` to orient, \`mode: "file"\` for a file skeleton, or \`mode: "auto"\` for a symbol/entity.
2. Call \`read_slices({ symbols: ["name"] })\` instead of reading whole files.
3. Edit with \`apply_edits\` using exact \`target\` and \`replacement\` hunks; verify with \`run_checks\`.
4. Never read \`.env\` or \`.env.local\`.
`;

const CLI_MODE_TEMPLATE = `# Besra CLI Rules (0 MCP schema tokens)

1. Orient: \`besra map compact\`, \`besra map entity <name>\`, \`besra map path "A -> B"\`, \`besra map file <path>\`, \`besra map docs\`.
2. Verify: \`besra check --scope changed\` (use \`--profile strict\` for layers/broken_call/multi-writer checks).
3. Undo: \`besra undo <id>\` | Schema diff: \`besra schema diff\`.
4. Never read \`.env\` or \`.env.local\`; use \`.env.example\` keys from \`besra map compact\`.
`;

export interface InitFileAction {
  client: ConcreteBesraClient;
  path: string;
  action: 'created' | 'updated' | 'kept';
}

export interface InitResult {
  repoRoot: string;
  stacks: string[];
  providers: string[];
  clients: ConcreteBesraClient[];
  mode: BesraInitMode;
  profile: BesraProfile;
  files: InitFileAction[];
  agentsAction: 'created' | 'overwritten' | 'kept';
  indexedFiles: number;
  reparsed: number;
  deleted: number;
  strategy: string;
  engine: string;
  fastKernel: boolean;
  symbols: number;
  edges: number;
  entities: number;
  indexMs: number;
}

const FENCE_START = '<!-- besra:start -->';
const FENCE_END = '<!-- besra:end -->';
const TOML_START = '# besra:start';
const TOML_END = '# besra:end';

const CORE_CLIENTS: readonly ConcreteBesraClient[] = ['antigravity', 'claude', 'cursor', 'codex'];

interface ClientSpec {
  rulePath: string;
  rulePrefix?: string;
  mcpScope?: 'repo' | 'home';
  mcpPath?: string;
  mcpFormat?: 'json' | 'toml' | 'yaml' | 'vscode' | 'opencode';
  detectHome?: string[];
  detectRepo?: string[];
  defaultMode?: BesraInitMode;
}

export const CLIENT_SPECS: Readonly<Record<ConcreteBesraClient, ClientSpec>> = {
  antigravity: { rulePath: 'AGENTS.md', mcpScope: 'home', mcpPath: '.gemini/config/plugins/besra/mcp_config.json', mcpFormat: 'json', detectHome: ['.gemini'] },
  claude: { rulePath: 'CLAUDE.md', mcpScope: 'home', mcpPath: '.claude/skills/besra/.mcp.json', mcpFormat: 'json', detectHome: ['.claude'], detectRepo: ['CLAUDE.md', '.claude'] },
  cursor: { rulePath: '.cursor/rules/besra.mdc', rulePrefix: '---\ndescription: Besra architecture and editing rules\nalwaysApply: true\n---\n\n', mcpScope: 'home', mcpPath: '.cursor/plugins/local/besra/mcp.json', mcpFormat: 'json', detectHome: ['.cursor'], detectRepo: ['.cursor'] },
  codex: { rulePath: 'AGENTS.md', mcpScope: 'home', mcpPath: '.codex/config.toml', mcpFormat: 'toml', detectHome: ['.codex'], detectRepo: ['.codex'] },
  windsurf: { rulePath: '.windsurf/rules/besra.md', mcpScope: 'repo', mcpPath: '.windsurf/mcp.json', mcpFormat: 'json', detectRepo: ['.windsurf'] },
  cline: { rulePath: '.clinerules', mcpScope: 'repo', mcpPath: '.cline/mcp.json', mcpFormat: 'json', detectRepo: ['.clinerules', '.cline'] },
  roo: { rulePath: '.roo/rules/besra.md', mcpScope: 'repo', mcpPath: '.roo/mcp.json', mcpFormat: 'json', detectRepo: ['.roo'] },
  copilot: { rulePath: '.github/copilot-instructions.md', mcpScope: 'repo', mcpPath: '.vscode/mcp.json', mcpFormat: 'vscode', detectRepo: ['.github/copilot-instructions.md'] },
  'gemini-cli': { rulePath: 'GEMINI.md', mcpScope: 'home', mcpPath: '.gemini/extensions/besra/gemini-extension.json', mcpFormat: 'json', detectRepo: ['GEMINI.md'] },
  opencode: { rulePath: 'AGENTS.md', mcpScope: 'repo', mcpPath: 'opencode.json', mcpFormat: 'opencode', detectRepo: ['opencode.json'] },
  aider: { rulePath: 'CONVENTIONS.md', defaultMode: 'cli', detectRepo: ['.aider.conf.yml'] },
  zed: { rulePath: '.rules', mcpScope: 'repo', mcpPath: '.zed/settings.json', mcpFormat: 'json', detectRepo: ['.zed'] },
  continue: { rulePath: '.continue/rules/besra.md', mcpScope: 'repo', mcpPath: '.continue/config.json', mcpFormat: 'json', detectRepo: ['.continue'] },
  amazonq: { rulePath: '.amazonq/rules/besra.md', mcpScope: 'repo', mcpPath: '.amazonq/mcp.json', mcpFormat: 'json', detectRepo: ['.amazonq'] },
  junie: { rulePath: '.junie/guidelines.md', mcpScope: 'repo', mcpPath: '.junie/mcp.json', mcpFormat: 'json', detectRepo: ['.junie'] },
  hermes: { rulePath: 'AGENTS.md', mcpScope: 'home', mcpPath: '.hermes/config.yaml', mcpFormat: 'yaml', detectHome: ['.hermes'] },
  local: { rulePath: 'AGENTS.md', mcpScope: 'repo', mcpPath: '.besra/local-mcp.json', mcpFormat: 'json' },
};

export const ALL_CLIENT_NAMES: readonly BesraClient[] = ['auto', 'all', ...(Object.keys(CLIENT_SPECS) as ConcreteBesraClient[])];

export function mergeFencedRules(existing: string | null, body: string): string {
  const fenced = `${FENCE_START}\n${body.trim()}\n${FENCE_END}`;
  if (existing === null || existing.length === 0) {
    return `${fenced}\n`;
  }
  const startIdx = existing.indexOf(FENCE_START);
  const endIdx = existing.indexOf(FENCE_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + FENCE_END.length);
    return `${before}${fenced}${after}`;
  }
  const sep = existing.endsWith('\n') ? '\n' : '\n\n';
  return `${existing}${sep}${fenced}\n`;
}

function writeFencedMarkdown(
  filePath: string,
  body: string,
  client: ConcreteBesraClient,
  prefix = '',
): InitFileAction {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existed = fs.existsSync(filePath);
  const prev = existed ? fs.readFileSync(filePath, 'utf8') : null;
  let next: string;
  if (!existed && prefix) {
    next = `${prefix}${mergeFencedRules(null, body)}`;
  } else {
    next = mergeFencedRules(prev, body);
  }
  if (prev === next) {
    return { client, path: filePath, action: 'kept' };
  }
  fs.writeFileSync(filePath, next, 'utf8');
  return { client, path: filePath, action: existed ? 'updated' : 'created' };
}

function buildBesraMcpEntry(
  entryScript: string,
  opts?: { readOnly?: boolean; fastKernel?: boolean; localLlm?: boolean; allowNativeBinary?: boolean },
): { command: string; args: string[] } {
  const serverArgs = ['--no-warnings=ExperimentalWarning', entryScript, 'serve'];
  if (opts?.readOnly) serverArgs.push('--readonly');
  if (opts?.allowNativeBinary === false) {
    serverArgs.push('--no-native-binary');
  } else if (opts?.fastKernel) {
    serverArgs.push('--fast-kernel');
  }
  if (opts?.localLlm) serverArgs.push('--local-llm');
  return { command: 'node', args: serverArgs };
}

function writeMcpJson(
  cfgPath: string,
  entry: { command: string; args: string[] },
  client: ConcreteBesraClient,
  format: 'json' | 'vscode' | 'opencode' = 'json',
): InitFileAction {
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const existed = fs.existsSync(cfgPath);
  const prevRaw = existed ? fs.readFileSync(cfgPath, 'utf8') : null;
  let obj: Record<string, unknown> = {};
  if (prevRaw) {
    try {
      const parsed = JSON.parse(prevRaw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      obj = {};
    }
  }
  const key = format === 'vscode' ? 'servers' : format === 'opencode' ? 'mcp' : 'mcpServers';
  const existingServers =
    obj[key] && typeof obj[key] === 'object' && !Array.isArray(obj[key])
      ? (obj[key] as Record<string, unknown>)
      : {};
  const isReadOnly = entry.args.includes('--readonly');
  const existingBesra =
    existingServers.besra && typeof existingServers.besra === 'object' && !Array.isArray(existingServers.besra)
      ? (existingServers.besra as Record<string, unknown>)
      : null;
  const antigravityEntry = {
    ...entry,
    tools: {
      arch_map: { eager: true },
      batch_search: { eager: true },
      ...(isReadOnly ? {} : { apply_edits: { eager: true } }),
      run_checks: { eager: true },
    },
  };
  const nextBesra =
    format === 'opencode'
      ? {
          type: 'local',
          command: [entry.command, ...entry.args],
          ...(existingBesra?.enabled === false ? { enabled: false } : {}),
        }
      : client === 'antigravity'
        ? antigravityEntry
        : {
            ...entry,
            ...(existingBesra?.disabled === true ? { disabled: true } : {}),
          };
  obj[key] = {
    ...existingServers,
    besra: nextBesra,
  };
  const next = `${JSON.stringify(obj, null, 2)}\n`;
  if (prevRaw === next) {
    return { client, path: cfgPath, action: 'kept' };
  }
  fs.writeFileSync(cfgPath, next, 'utf8');
  return { client, path: cfgPath, action: existed ? 'updated' : 'created' };
}

function writeFileIfChanged(
  filePath: string,
  next: string,
  client: ConcreteBesraClient,
): InitFileAction {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existed = fs.existsSync(filePath);
  const prev = existed ? fs.readFileSync(filePath, 'utf8') : null;
  if (prev === next) {
    return { client, path: filePath, action: 'kept' };
  }
  fs.writeFileSync(filePath, next, 'utf8');
  return { client, path: filePath, action: existed ? 'updated' : 'created' };
}

function removeLegacyJsonServer(
  filePath: string,
  key: string,
  client: ConcreteBesraClient,
  actions: InitFileAction[],
): void {
  if (!fs.existsSync(filePath)) return;
  try {
    const obj = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const bag = obj?.[key];
    if (bag && typeof bag === 'object' && !Array.isArray(bag) && 'besra' in (bag as Record<string, unknown>)) {
      delete (bag as Record<string, unknown>).besra;
      fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
      actions.push({ client, path: filePath, action: 'updated' });
    }
  } catch {
    // ignore malformed legacy config
  }
}

function resolveLogoSourcePath(): string | null {
  const candidates = [
    path.resolve(import.meta.dirname, '..', '..', 'assets', 'logo.png'),
    path.resolve(import.meta.dirname, '..', '..', '..', 'assets', 'logo.png'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function copyBinaryIfChanged(
  srcPath: string,
  dstPath: string,
  client: ConcreteBesraClient,
): InitFileAction {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const next = fs.readFileSync(srcPath);
  const existed = fs.existsSync(dstPath);
  if (existed) {
    try {
      const prev = fs.readFileSync(dstPath);
      if (prev.equals(next)) return { client, path: dstPath, action: 'kept' };
    } catch {
      // overwrite unreadable file
    }
  }
  fs.writeFileSync(dstPath, next);
  return { client, path: dstPath, action: existed ? 'updated' : 'created' };
}

function basePluginManifest(opts?: { displayName?: string; logo?: string; icon?: string }): Record<string, unknown> {
  return {
    name: 'besra',
    ...(opts?.displayName ? { displayName: opts.displayName } : {}),
    version: BESRA_VERSION,
    description: 'Local-first MCP architecture, batched search, atomic editing, and anti-drift engine.',
    ...(opts?.logo ? { logo: opts.logo } : {}),
    ...(opts?.icon ? { icon: opts.icon } : {}),
    author: { name: 'rktchip', url: 'https://github.com/rktchip' },
    homepage: 'https://github.com/rktchip/besra',
    repository: 'https://github.com/rktchip/besra',
    license: 'MIT',
  };
}

function writeAntigravityPlugin(
  homeDir: string,
  entryScript: string,
  entry: { command: string; args: string[] },
  rulesBody: string,
): InitFileAction[] {
  const actions: InitFileAction[] = [];
  const cfgRoot = path.join(homeDir, '.gemini', 'config');
  const pluginDir = path.join(cfgRoot, 'plugins', 'besra');
  const isReadOnly = entry.args.includes('--readonly');
  const entryPosix = entryScript.replaceAll('\\', '/');
  const logoSrc = resolveLogoSourcePath();

  actions.push(
    writeFileIfChanged(
      path.join(pluginDir, 'plugin.json'),
      `${JSON.stringify(basePluginManifest({ displayName: 'Besra', ...(logoSrc ? { logo: 'assets/logo.png' } : {}) }), null, 2)}\n`,
      'antigravity',
    ),
  );
  if (logoSrc) {
    actions.push(copyBinaryIfChanged(logoSrc, path.join(pluginDir, 'assets', 'logo.png'), 'antigravity'));
  }

  const mcpCfg = {
    mcpServers: {
      besra: {
        ...entry,
        tools: {
          arch_map: { eager: true },
          batch_search: { eager: true },
          read_slices: { eager: true },
          ...(isReadOnly ? {} : { apply_edits: { eager: true } }),
          run_checks: { eager: true },
        },
      },
    },
  };
  actions.push(writeFileIfChanged(path.join(pluginDir, 'mcp_config.json'), `${JSON.stringify(mcpCfg, null, 2)}\n`, 'antigravity'));

  const hooksCfg = {
    'besra-session-start': {
      SessionStart: [
        {
          type: 'command',
          command: `node --no-warnings=ExperimentalWarning "${entryPosix}" session-start`,
          timeout: 5,
        },
      ],
    },
  };
  actions.push(writeFileIfChanged(path.join(pluginDir, 'hooks.json'), `${JSON.stringify(hooksCfg, null, 2)}\n`, 'antigravity'));

  actions.push(writeFileIfChanged(path.join(pluginDir, 'rules', 'AGENTS.md'), `${rulesBody.trim()}\n`, 'antigravity'));

  // Clean up legacy loose global mcp_config.json / hooks.json entries (migrated into the plugin).
  removeLegacyJsonServer(path.join(cfgRoot, 'mcp_config.json'), 'mcpServers', 'antigravity', actions);
  const legacyHooksPath = path.join(cfgRoot, 'hooks.json');
  if (fs.existsSync(legacyHooksPath)) {
    try {
      const legacyHooks = JSON.parse(fs.readFileSync(legacyHooksPath, 'utf8')) as Record<string, unknown>;
      if (legacyHooks && typeof legacyHooks === 'object' && !Array.isArray(legacyHooks) && 'besra-session-start' in legacyHooks) {
        delete legacyHooks['besra-session-start'];
        fs.writeFileSync(legacyHooksPath, `${JSON.stringify(legacyHooks, null, 2)}\n`, 'utf8');
        actions.push({ client: 'antigravity', path: legacyHooksPath, action: 'updated' });
      }
    } catch {
      // ignore malformed legacy hooks
    }
  }

  return actions;
}

function writeSimpleBundle(
  client: ConcreteBesraClient,
  pluginDir: string,
  filesToWrite: Array<[relPath: string, content: string]>,
  legacyMcpPath: string,
  logoSrc: string | null = null,
): InitFileAction[] {
  const actions: InitFileAction[] = [];
  for (const [rel, content] of filesToWrite) {
    actions.push(writeFileIfChanged(path.join(pluginDir, rel), content, client));
  }
  if (logoSrc) {
    actions.push(copyBinaryIfChanged(logoSrc, path.join(pluginDir, 'assets', 'logo.png'), client));
  }
  removeLegacyJsonServer(legacyMcpPath, 'mcpServers', client, actions);
  return actions;
}

function writeGeminiExtension(
  homeDir: string,
  entry: { command: string; args: string[] },
  rulesBody: string,
): InitFileAction[] {
  const manifest = {
    name: 'besra',
    version: BESRA_VERSION,
    description: 'Local-first MCP architecture, batched search, atomic editing, and anti-drift engine.',
    contextFileName: 'GEMINI.md',
    mcpServers: { besra: entry },
  };
  return writeSimpleBundle(
    'gemini-cli',
    path.join(homeDir, '.gemini', 'extensions', 'besra'),
    [
      ['gemini-extension.json', `${JSON.stringify(manifest, null, 2)}\n`],
      ['GEMINI.md', `${rulesBody.trim()}\n`],
    ],
    path.join(homeDir, '.gemini', 'settings.json'),
  );
}

function writeClaudePlugin(
  homeDir: string,
  entryScript: string,
  entry: { command: string; args: string[] },
  rulesBody: string,
): InitFileAction[] {
  const entryPosix = entryScript.replaceAll('\\', '/');
  const logoSrc = resolveLogoSourcePath();
  const hooksCfg = {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command: `node --no-warnings=ExperimentalWarning "${entryPosix}" session-start --format claude`,
            },
          ],
        },
      ],
    },
  };
  const skillMd = `---\nname: besra\ndescription: Local-first MCP architecture map, batched search, atomic multi-hunk edits, and anti-drift verification rules.\n---\n\n${rulesBody.trim()}\n`;
  return writeSimpleBundle(
    'claude',
    path.join(homeDir, '.claude', 'skills', 'besra'),
    [
      ['.claude-plugin/plugin.json', `${JSON.stringify(basePluginManifest(logoSrc ? { icon: 'assets/logo.png' } : undefined), null, 2)}\n`],
      ['.mcp.json', `${JSON.stringify({ mcpServers: { besra: entry } }, null, 2)}\n`],
      ['hooks/hooks.json', `${JSON.stringify(hooksCfg, null, 2)}\n`],
      ['skills/besra/SKILL.md', skillMd],
    ],
    path.join(homeDir, '.claude.json'),
    logoSrc,
  );
}

function writeCursorPlugin(
  homeDir: string,
  entry: { command: string; args: string[] },
  rulesBody: string,
): InitFileAction[] {
  const logoSrc = resolveLogoSourcePath();
  const ruleMd = `---\ndescription: Besra architecture and editing rules\nalwaysApply: true\n---\n\n${rulesBody.trim()}\n`;
  return writeSimpleBundle(
    'cursor',
    path.join(homeDir, '.cursor', 'plugins', 'local', 'besra'),
    [
      ['.cursor-plugin/plugin.json', `${JSON.stringify(basePluginManifest({ displayName: 'Besra', ...(logoSrc ? { logo: './assets/logo.png' } : {}) }), null, 2)}\n`],
      ['mcp.json', `${JSON.stringify({ mcpServers: { besra: entry } }, null, 2)}\n`],
      ['rules/besra.mdc', ruleMd],
    ],
    path.join(homeDir, '.cursor', 'mcp.json'),
    logoSrc,
  );
}

function tomlEscapeString(val: string): string {
  return JSON.stringify(val.replaceAll('\\', '/'));
}

function writeCodexToml(
  cfgPath: string,
  entry: { command: string; args: string[] },
): InitFileAction {
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const existed = fs.existsSync(cfgPath);
  const prev = existed ? fs.readFileSync(cfgPath, 'utf8') : '';
  const startIdx = prev.indexOf(TOML_START);
  const endIdx = prev.indexOf(TOML_END);
  const existingSlice = startIdx >= 0 && endIdx > startIdx ? prev.slice(startIdx, endIdx + TOML_END.length) : '';
  const keepDisabled = /^\s*enabled\s*=\s*false\s*$/m.test(existingSlice);
  const block = [
    TOML_START,
    '[mcp_servers.besra]',
    `command = ${tomlEscapeString(entry.command)}`,
    `args = [${entry.args.map(tomlEscapeString).join(', ')}]`,
    ...(keepDisabled ? ['enabled = false'] : []),
    TOML_END,
  ].join('\n');

  let next: string;
  if (startIdx >= 0 && endIdx > startIdx) {
    next = `${prev.slice(0, startIdx)}${block}${prev.slice(endIdx + TOML_END.length)}`;
  } else if (prev.length === 0) {
    next = `${block}\n`;
  } else {
    const sep = prev.endsWith('\n') ? '\n' : '\n\n';
    next = `${prev}${sep}${block}\n`;
  }
  if (prev === next) {
    return { client: 'codex', path: cfgPath, action: 'kept' };
  }
  fs.writeFileSync(cfgPath, next, 'utf8');
  return { client: 'codex', path: cfgPath, action: existed ? 'updated' : 'created' };
}

function writeHermesYaml(
  filePath: string,
  entry: { command: string; args: string[] },
): InitFileAction {
  const escArgs = entry.args.map((s) => JSON.stringify(s.replaceAll('\\', '/'))).join(', ');
  const existed = fs.existsSync(filePath);
  const prev = existed ? fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n') : '';
  // Indentation-tolerant markers: a comment-preserving rewrite may re-indent, and the
  // old exact 2-space indexOf missed that, falling through to the duplicate-append path.
  const siM = prev.match(/^[ \t]*# besra:start[ \t]*$/m);
  const eiM = prev.match(/^[ \t]*# besra:end[ \t]*$/m);
  const existingSlice =
    siM && eiM && siM.index !== undefined && eiM.index !== undefined && eiM.index > siM.index
      ? prev.slice(siM.index, eiM.index + eiM[0].length)
      : '';
  const keepDisabled = /^\s*enabled:\s*false\s*$/m.test(existingSlice);
  const block = `  # besra:start\n  besra:\n    command: ${JSON.stringify(entry.command)}\n    args: [${escArgs}]${keepDisabled ? '\n    enabled: false' : ''}\n  # besra:end`;
  let next: string;
  if (siM && eiM && siM.index !== undefined && eiM.index !== undefined && eiM.index > siM.index) {
    next = prev.slice(0, siM.index) + block + prev.slice(eiM.index + eiM[0].length);
  } else if (/^mcp_servers:\s*\{\s*\}$/m.test(prev)) {
    next = prev.replace(/^mcp_servers:\s*\{\s*\}$/m, `mcp_servers:\n${block}`);
  } else if (/^mcp_servers:/m.test(prev)) {
    // Merge into the existing map (markers lost or re-indented): insert under the
    // `mcp_servers:` line — never append a second key (duplicate-key drift).
    next = prev.replace(/^mcp_servers:[ \t]*$/m, `mcp_servers:\n${block}`);
  } else if (prev.length === 0) {
    next = `mcp_servers:\n${block}\n`;
  } else {
    next = prev + (prev.endsWith('\n') ? '\n' : '\n\n') + `mcp_servers:\n${block}\n`;
  }
  if (existed && prev === next) return { client: 'hermes', path: filePath, action: 'kept' };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  // Atomic replace: write a temp file, then rename. A killed/hung `besra init` can
  // never tear the target (it is only ever modified by the rename); if the target is
  // locked by a concurrent hermes write, fail loudly instead of writing through.
  const tmp = `${filePath}.${process.pid}.besra-tmp`;
  fs.writeFileSync(tmp, next, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw new Error(`cannot replace ${filePath} (locked by a concurrent writer?): ${(e as Error).message}`);
  }
  return { client: 'hermes', path: filePath, action: existed ? 'updated' : 'created' };
}

function writeHermesSkill(hermesConfigPath: string, rulesBody: string): InitFileAction {
  const skillPath = path.join(path.dirname(hermesConfigPath), 'skills', 'besra', 'SKILL.md');
  const content = [
    '---',
    'name: besra',
    'description: "Use Besra MCP tools (arch_map, batch_search, read_slices, apply_edits, run_checks) for codebase architecture, search, and edits."',
    `version: ${BESRA_VERSION}`,
    '---',
    '',
    rulesBody.trim(),
    '',
  ].join('\n');
  const existed = fs.existsSync(skillPath);
  if (existed) {
    try {
      if (fs.readFileSync(skillPath, 'utf8') === content) {
        return { client: 'hermes', path: skillPath, action: 'kept' };
      }
    } catch {
      // rewrite below
    }
  }
  fs.mkdirSync(path.dirname(skillPath), { recursive: true });
  fs.writeFileSync(skillPath, content, 'utf8');
  return { client: 'hermes', path: skillPath, action: existed ? 'updated' : 'created' };
}

function resolveHermesConfigPath(homeDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.HERMES_HOME?.trim();
  if (fromEnv) return path.join(fromEnv, 'config.yaml');
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    const localHermes = path.join(env.LOCALAPPDATA, 'hermes');
    if (fs.existsSync(localHermes)) return path.join(localHermes, 'config.yaml');
  }
  return path.join(homeDir, '.hermes', 'config.yaml');
}

function recordInitializedRepo(repoRoot: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const dataDir = getBesraDataDir(env);
    fs.mkdirSync(dataDir, { recursive: true });
    const cfgPath = path.join(dataDir, 'config.json');
    let obj: Record<string, unknown> = {};
    if (fs.existsSync(cfgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = {};
      }
    }
    const prev = Array.isArray(obj.repos)
      ? obj.repos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      : [];
    const norm = normalizeRepoRoot(repoRoot);
    const set = new Set(prev.map((r) => normalizeRepoRoot(r)));
    if (set.has(norm)) return;
    set.add(norm);
    obj.repos = [...set].sort();
    fs.writeFileSync(cfgPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  } catch {
    // non-fatal best effort
  }
}

export function syncGlobalAgentConfigs(
  entryScript: string,
  env: NodeJS.ProcessEnv = process.env,
): InitFileAction[] {
  const actions: InitFileAction[] = [];
  const homeDir = env.BESRA_HOME_OVERRIDE?.trim() || os.homedir();
  const cfgPath = path.join(getBesraDataDir(env), 'config.json');
  if (!fs.existsSync(cfgPath)) return actions;
  let chosen: ConcreteBesraClient[] = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { clients?: unknown };
    if (Array.isArray(parsed.clients)) {
      chosen = parsed.clients.filter((c): c is ConcreteBesraClient => typeof c === 'string' && c in CLIENT_SPECS);
    }
  } catch {
    return actions;
  }

  for (const client of new Set(chosen)) {
    const spec = CLIENT_SPECS[client];
    if (spec.mcpScope !== 'home' || !spec.mcpPath) continue;
    const legacyPaths: Partial<Record<ConcreteBesraClient, string>> = {
      antigravity: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
      'gemini-cli': path.join(homeDir, '.gemini', 'settings.json'),
      claude: path.join(homeDir, '.claude.json'),
      cursor: path.join(homeDir, '.cursor', 'mcp.json'),
    };
    const primaryCfg = client === 'hermes' ? resolveHermesConfigPath(homeDir, env) : path.join(homeDir, spec.mcpPath);
    const legacyCfg = legacyPaths[client];
    const targetCfg = fs.existsSync(primaryCfg) || !legacyCfg ? primaryCfg : legacyCfg;
    // Preserve existing user server flags (--readonly, --fast-kernel, --local-llm, --no-native-binary).
    let readOnly = false;
    let fastKernel = false;
    let localLlm = false;
    let allowNativeBinary = true;
    if (fs.existsSync(targetCfg)) {
      try {
        const raw = fs.readFileSync(targetCfg, 'utf8');
        readOnly = raw.includes('--readonly');
        allowNativeBinary = !raw.includes('--no-native-binary');
        fastKernel = allowNativeBinary && raw.includes('--fast-kernel');
        localLlm = raw.includes('--local-llm');
      } catch {
        // ignore
      }
    }
    const mcpEntry = buildBesraMcpEntry(entryScript, { readOnly, fastKernel, localLlm, allowNativeBinary });
    const bundleRules = localLlm ? LOCAL_LLM_TEMPLATE : loadAgentsTemplate();
    if (client === 'antigravity') {
      actions.push(...writeAntigravityPlugin(homeDir, entryScript, mcpEntry, bundleRules));
    } else if (client === 'gemini-cli') {
      actions.push(...writeGeminiExtension(homeDir, mcpEntry, bundleRules));
    } else if (client === 'claude') {
      actions.push(...writeClaudePlugin(homeDir, entryScript, mcpEntry, bundleRules));
    } else if (client === 'cursor') {
      actions.push(...writeCursorPlugin(homeDir, mcpEntry, bundleRules));
    } else if (spec.mcpFormat === 'toml') {
      actions.push(writeCodexToml(targetCfg, mcpEntry));
    } else if (spec.mcpFormat === 'yaml') {
      actions.push(writeHermesYaml(targetCfg, mcpEntry));
      actions.push(writeHermesSkill(targetCfg, bundleRules));
    } else {
      actions.push(writeMcpJson(targetCfg, mcpEntry, client, spec.mcpFormat ?? 'json'));
    }
  }
  return actions;
}

export function resolveTargetClients(
  rawClient: BesraClient | undefined,
  repoRoot: string,
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): ConcreteBesraClient[] {
  const mode = rawClient ?? 'auto';
  if (mode === 'all') return [...CORE_CLIENTS];
  if (mode !== 'auto') return [mode];

  // Respect explicit global client selection saved by the installer (dataDir/config.json).
  const globalClients = loadGlobalUserConfig(env).clients;
  if (Array.isArray(globalClients)) {
    const chosen = globalClients.filter((c): c is ConcreteBesraClient => c in CLIENT_SPECS);
    if (chosen.length > 0) return [...new Set(chosen)];
  }

  const detected: ConcreteBesraClient[] = [];
  for (const [id, spec] of Object.entries(CLIENT_SPECS) as Array<[ConcreteBesraClient, ClientSpec]>) {
    const homeHit = (spec.detectHome ?? []).some((p) => fs.existsSync(path.join(homeDir, p)));
    const repoHit = (spec.detectRepo ?? []).some((p) => fs.existsSync(path.join(repoRoot, p)));
    if (homeHit || repoHit) detected.push(id);
  }
  return detected.length > 0 ? detected : ['antigravity'];
}

export async function runBesraInit(
  rawRepoRoot: string,
  opts?: {
    force?: boolean;
    client?: BesraClient;
    mode?: BesraInitMode;
    profile?: BesraProfile;
    hooks?: boolean;
    hooksStrict?: boolean;
    gitHook?: boolean;
    localLlm?: boolean;
    readOnly?: boolean;
    fastKernel?: boolean;
    allowNativeBinary?: boolean;
    skipIndex?: boolean;
    env?: NodeJS.ProcessEnv;
    onProgress?: (event: SyncProgressEvent) => void;
  },
): Promise<InitResult> {
  const env = opts?.env ?? process.env;
  const repoRoot = normalizeRepoRoot(rawRepoRoot);
  const homeDir = env.BESRA_HOME_OVERRIDE?.trim() || os.homedir();
  const relFiles = walkRepoSourceFiles(repoRoot);
  const stacks = detectRepoStacks(repoRoot, relFiles);
  const providers = detectActiveProviders(repoRoot, relFiles).map((p) => p.id);
  const clients = resolveTargetClients(opts?.client, repoRoot, homeDir, env);
  const mode: BesraInitMode = opts?.mode === 'cli' ? 'cli' : 'mcp';
  const profile: BesraProfile = opts?.profile === 'strict' ? 'strict' : 'solo';
  const isLocalLlm = Boolean(opts?.localLlm) || opts?.client === 'local';
  const template = mode === 'cli' ? CLI_MODE_TEMPLATE : isLocalLlm ? LOCAL_LLM_TEMPLATE : loadAgentsTemplate();

  // Entry script path resolves cleanly from compiled dist/src/cli/init.js -> dist/bin/besra.js.
  const effectiveAllowNative = resolveAllowNativeBinary(opts?.allowNativeBinary, env);
  const effectiveFastKernel = effectiveAllowNative
    ? resolveEffectiveFastKernel(opts?.fastKernel, repoRoot, env)
    : false;
  const entryScript = path.resolve(import.meta.dirname, '..', '..', 'bin', 'besra.js');
  const mcpEntry = buildBesraMcpEntry(entryScript, {
    readOnly: opts?.readOnly,
    fastKernel: effectiveFastKernel,
    localLlm: isLocalLlm,
    allowNativeBinary: effectiveAllowNative,
  });

  const files: InitFileAction[] = [];
  // Persist explicit strict profile in .besra.json (leaves solo repos config-free).
  if (profile === 'strict') {
    const cfgPath = path.join(repoRoot, '.besra.json');
    let cfgObj: Record<string, unknown> = {};
    if (fs.existsSync(cfgPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          cfgObj = parsed as Record<string, unknown>;
        }
      } catch {
        cfgObj = {};
      }
    }
    cfgObj.profile = 'strict';
    fs.writeFileSync(cfgPath, `${JSON.stringify(cfgObj, null, 2)}\n`, 'utf8');
  }

  // Data-driven 16-client scaffold (never mutates .git/config).
  for (const client of clients) {
    const spec = CLIENT_SPECS[client];
    const clientMode = opts?.mode ?? spec.defaultMode ?? 'mcp';
    const clientTpl = clientMode === 'cli' ? CLI_MODE_TEMPLATE : client === 'local' || isLocalLlm ? LOCAL_LLM_TEMPLATE : template;
    if (clientMode === 'mcp') {
      if (client === 'antigravity') {
        files.push(...writeAntigravityPlugin(homeDir, entryScript, mcpEntry, clientTpl));
        continue;
      }
      if (client === 'gemini-cli') {
        files.push(...writeGeminiExtension(homeDir, mcpEntry, clientTpl));
        continue;
      }
      if (client === 'claude') {
        files.push(...writeClaudePlugin(homeDir, entryScript, mcpEntry, clientTpl));
        continue;
      }
      if (client === 'cursor') {
        files.push(...writeCursorPlugin(homeDir, mcpEntry, clientTpl));
        continue;
      }
      if (client === 'hermes') {
        const cfgPath = resolveHermesConfigPath(homeDir, env);
        files.push(writeHermesYaml(cfgPath, mcpEntry));
        files.push(writeHermesSkill(cfgPath, clientTpl));
        continue;
      }
    }
    files.push(writeFencedMarkdown(path.join(repoRoot, spec.rulePath), clientTpl, client, spec.rulePrefix ?? ''));
    if (clientMode === 'mcp' && spec.mcpPath) {
      const baseDir = spec.mcpScope === 'home' ? homeDir : repoRoot;
      const cfgPath = client === 'hermes' ? resolveHermesConfigPath(homeDir, env) : path.join(baseDir, spec.mcpPath);
      if (spec.mcpFormat === 'toml') {
        files.push(writeCodexToml(cfgPath, mcpEntry));
      } else if (spec.mcpFormat === 'yaml') {
        files.push(writeHermesYaml(cfgPath, mcpEntry));
      } else {
        files.push(writeMcpJson(cfgPath, mcpEntry, client, spec.mcpFormat ?? 'json'));
      }
    }
  }

  // Optional opt-in PreToolUse/PostToolUse hooks for anti-cheat + anti-grep + instant drift check (never touches .git/config).
  if (opts?.hooks || opts?.hooksStrict) {
    const quotedEntry = `"${entryScript.replaceAll('\\', '/')}"`;
    const strictFlag = opts?.hooksStrict ? ' --strict' : '';
    const preCmd = `node --no-warnings=ExperimentalWarning ${quotedEntry} guard pre-tool${strictFlag}`;
    const postCmd = `node --no-warnings=ExperimentalWarning ${quotedEntry} guard post-edit`;
    const sessionCmd = `node --no-warnings=ExperimentalWarning ${quotedEntry} session-start --format claude`;
    const claudeHooksPath = path.join(repoRoot, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(claudeHooksPath), { recursive: true });
    let chObj: Record<string, unknown> = {};
    if (fs.existsSync(claudeHooksPath)) {
      try { chObj = JSON.parse(fs.readFileSync(claudeHooksPath, 'utf8')) as Record<string, unknown>; } catch { chObj = {}; }
    }
    chObj.hooks = {
      ...((chObj.hooks && typeof chObj.hooks === 'object' ? chObj.hooks : {}) as Record<string, unknown>),
      SessionStart: [{ hooks: [{ type: 'command', command: sessionCmd }] }],
      PreToolUse: [{ matcher: 'Read|Edit|Write|MultiEdit', hooks: [{ type: 'command', command: preCmd }] }],
      PostToolUse: [{ matcher: 'Edit|Write|MultiEdit', hooks: [{ type: 'command', command: postCmd }] }],
    };
    fs.writeFileSync(claudeHooksPath, `${JSON.stringify(chObj, null, 2)}\n`, 'utf8');
    files.push({ client: 'claude', path: claudeHooksPath, action: 'created' });

    const cursorHooksPath = path.join(repoRoot, '.cursor', 'hooks.json');
    fs.mkdirSync(path.dirname(cursorHooksPath), { recursive: true });
    let curObj: Record<string, unknown> = { version: 1 };
    const cursorExisted = fs.existsSync(cursorHooksPath);
    if (cursorExisted) {
      try { curObj = JSON.parse(fs.readFileSync(cursorHooksPath, 'utf8')) as Record<string, unknown>; } catch { curObj = { version: 1 }; }
    }
    curObj.version = typeof curObj.version === 'number' ? curObj.version : 1;
    curObj.hooks = {
      ...((curObj.hooks && typeof curObj.hooks === 'object' ? curObj.hooks : {}) as Record<string, unknown>),
      preToolUse: [{ command: preCmd }],
      postToolUse: [{ command: postCmd }],
    };
    fs.writeFileSync(cursorHooksPath, `${JSON.stringify(curObj, null, 2)}\n`, 'utf8');
    files.push({ client: 'cursor', path: cursorHooksPath, action: cursorExisted ? 'updated' : 'created' });
  }

  // Strictly opt-in pre-commit hook (never touches .git/config and never runs without --git-hook).
  if (opts?.gitHook && fs.existsSync(path.join(repoRoot, '.git'))) {
    const hookPath = path.join(repoRoot, '.git', 'hooks', 'pre-commit');
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    const quotedEntry = `"${entryScript.replaceAll('\\', '/')}"`;
    const existed = fs.existsSync(hookPath);
    const script = `#!/bin/sh\nnode --no-warnings=ExperimentalWarning ${quotedEntry} diff-verify --strict\n`;
    fs.writeFileSync(path.join(repoRoot, '.git', 'hooks', 'pre-commit'), script, { encoding: 'utf8', mode: 0o755 });
    files.push({ client: 'antigravity', path: hookPath, action: existed ? 'updated' : 'created' });
  }

  // Record this repo in <dataDir>/config.json so `besra uninstall` can clean all initialized repos.
  recordInitializedRepo(repoRoot, env);

  const agentsEntry = files.find((f) => path.basename(f.path) === 'AGENTS.md' || path.basename(f.path) === 'CLAUDE.md');
  const agentsAction: InitResult['agentsAction'] = !agentsEntry
    ? 'kept'
    : agentsEntry.action === 'updated'
      ? 'overwritten'
      : agentsEntry.action;

  let indexedFiles = 0;
  let reparsed = 0;
  let deleted = 0;
  let strategy = 'skipped';
  let engine = effectiveFastKernel ? 'Rust kernel' : 'pure WASM';
  let symbols = 0;
  let edges = 0;
  let entities = 0;
  let indexMs = 0;
  if (!opts?.skipIndex) {
    const store = openRepoStore(repoRoot, { env });
    const syncRes = await ensureRepoSynced(repoRoot, {
      force: Boolean(opts?.force),
      store,
      env,
      fastKernel: effectiveFastKernel,
      forceWasm: !effectiveAllowNative,
      onProgress: opts?.onProgress,
    });
    symbols = (store.db.prepare('SELECT COUNT(*) AS n FROM symbols').get() as { n: number }).n;
    edges = (store.db.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n: number }).n;
    entities = (store.db.prepare('SELECT COUNT(DISTINCT norm_name) AS n FROM entities').get() as { n: number }).n;
    closeStore(repoRoot, env);
    indexedFiles = syncRes.indexed;
    reparsed = syncRes.reparsed;
    deleted = syncRes.deleted;
    strategy = syncRes.strategy;
    engine = syncRes.engine;
    indexMs = syncRes.durationMs;
  }

  return {
    repoRoot,
    stacks,
    providers,
    clients,
    mode,
    profile,
    files,
    agentsAction,
    indexedFiles,
    reparsed,
    deleted,
    strategy,
    engine,
    fastKernel: effectiveFastKernel,
    symbols,
    edges,
    entities,
    indexMs,
  };
}
