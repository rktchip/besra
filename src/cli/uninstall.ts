import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { closeAllStores } from '../adapters/sqlite-store.js';
import { getBesraDataDir, normalizeRepoRoot } from '../core/paths.js';
import { CLIENT_SPECS, type ConcreteBesraClient } from './init.js';

export interface UninstallOptions {
  cwd?: string;
  purgeData?: boolean;
  forceDelete?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Internal/test hook: skip running global `npm rm -g besra` when true. */
  skipNpmRm?: boolean;
}

export interface UninstallAction {
  scope: 'global' | 'repo' | 'data' | 'app';
  label: string;
  path: string;
  action: 'removed' | 'cleaned' | 'scheduled' | 'preserved';
}

export interface UninstallResult {
  globalCleaned: string[];
  reposCleaned: string[];
  actions: UninstallAction[];
  warnings: string[];
  dataPurged: boolean;
  appDeleted: boolean;
  appDeleteScheduled: boolean;
  dataDir: string;
  appDir: string;
}

const FENCE_START = '<!-- besra:start -->';
const FENCE_END = '<!-- besra:end -->';
const TOML_START = '# besra:start';
const TOML_END = '# besra:end';
const CURSOR_FRONTMATTER_RE =
  /^---\r?\ndescription:\s*Besra architecture and editing rules\r?\nalwaysApply:\s*true\r?\n---\s*/i;

const CLEANABLE_RULE_DIRS = new Set([
  '.cursor/rules',
  '.windsurf/rules',
  '.roo/rules',
  '.continue/rules',
  '.amazonq/rules',
  '.junie',
  '.besra',
]);

function readJsonObj(filePath: string): Record<string, unknown> | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function tryRemoveIfEmptyDir(dirPath: string): void {
  try {
    if (!fs.existsSync(dirPath)) return;
    const entries = fs.readdirSync(dirPath);
    if (entries.length === 0) fs.rmdirSync(dirPath);
  } catch {
    // ignore
  }
}

function stripFencedMarkdown(
  filePath: string,
  repoRoot: string,
  label: string,
  actions: UninstallAction[],
  isCursorRule = false,
): boolean {
  if (!fs.existsSync(filePath)) return false;
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return false;
  }
  const si = raw.indexOf(FENCE_START);
  const ei = raw.indexOf(FENCE_END);
  if (si < 0 || ei <= si) return false;

  const before = raw.slice(0, si);
  const after = raw.slice(ei + FENCE_END.length);
  let next = `${before}${after}`;
  if (isCursorRule) {
    next = next.replace(CURSOR_FRONTMATTER_RE, '');
  }
  const trimmed = next.trim();
  if (!trimmed) {
    try {
      fs.unlinkSync(filePath);
      actions.push({ scope: 'repo', label, path: filePath, action: 'removed' });
      const relDir = path.relative(repoRoot, path.dirname(filePath)).replaceAll('\\', '/');
      if (CLEANABLE_RULE_DIRS.has(relDir)) {
        tryRemoveIfEmptyDir(path.dirname(filePath));
      }
      return true;
    } catch {
      return false;
    }
  }
  fs.writeFileSync(filePath, `${next.replace(/^\r?\n+/, '').replace(/\r?\n{3,}/g, '\n\n').trimEnd()}\n`, 'utf8');
  actions.push({ scope: 'repo', label, path: filePath, action: 'cleaned' });
  return true;
}

function removeBesraFromJsonMcp(
  filePath: string,
  key: 'mcpServers' | 'servers' | 'mcp',
  scope: 'global' | 'repo',
  label: string,
  actions: UninstallAction[],
  deleteWhenEmpty: boolean,
): boolean {
  if (!fs.existsSync(filePath)) return false;
  const obj = readJsonObj(filePath);
  if (!obj) return false;
  const bag = obj[key];
  if (!bag || typeof bag !== 'object' || Array.isArray(bag)) return false;
  const bagRec = bag as Record<string, unknown>;
  if (!('besra' in bagRec)) return false;

  delete bagRec.besra;
  if (deleteWhenEmpty && Object.keys(bagRec).length === 0 && Object.keys(obj).every((k) => k === key)) {
    fs.unlinkSync(filePath);
    actions.push({ scope, label, path: filePath, action: 'removed' });
    return true;
  }
  if (Object.keys(bagRec).length === 0 && deleteWhenEmpty) {
    delete obj[key];
  }
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  actions.push({ scope, label, path: filePath, action: 'cleaned' });
  return true;
}

function removeBesraFromToml(filePath: string, actions: UninstallAction[]): boolean {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const si = raw.indexOf(TOML_START);
  const ei = raw.indexOf(TOML_END);
  if (si < 0 || ei <= si) return false;
  let end = ei + TOML_END.length;
  if (raw[end] === '\n') end++;
  const before = raw.slice(0, si).replace(/\n+$/, '');
  const after = raw.slice(end).replace(/^\n+/, '');
  const next = before && after ? `${before}\n\n${after}` : before ? `${before}\n` : after;
  if (!next.trim()) {
    fs.unlinkSync(filePath);
    actions.push({ scope: 'global', label: 'codex', path: filePath, action: 'removed' });
  } else {
    fs.writeFileSync(filePath, next, 'utf8');
    actions.push({ scope: 'global', label: 'codex', path: filePath, action: 'cleaned' });
  }
  return true;
}

function removeBesraFromYaml(filePath: string, actions: UninstallAction[]): boolean {
  if (!fs.existsSync(filePath)) return false;
  const raw = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const siM = raw.match(/^[ \t]*# besra:start[ \t]*$/m);
  const eiM = raw.match(/^[ \t]*# besra:end[ \t]*$/m);
  if (!siM || !eiM || siM.index === undefined || eiM.index === undefined || eiM.index <= siM.index) {
    return false;
  }
  let end = eiM.index + eiM[0].length;
  if (raw[end] === '\n') end++;
  const next = `${raw.slice(0, siM.index)}${raw.slice(end)}`;
  fs.writeFileSync(filePath, next, 'utf8');
  actions.push({ scope: 'global', label: 'hermes', path: filePath, action: 'cleaned' });
  return true;
}

function isBesraHookCommand(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const rec = entry as Record<string, unknown>;
  if (typeof rec.command === 'string' && /besra/i.test(rec.command)) return true;
  if (Array.isArray(rec.hooks)) {
    return rec.hooks.some((h) => isBesraHookCommand(h));
  }
  return false;
}

function cleanRepoHooks(repoRoot: string, actions: UninstallAction[]): boolean {
  let changed = false;

  // .claude/settings.local.json
  const claudeSettings = path.join(repoRoot, '.claude', 'settings.local.json');
  const claudeObj = readJsonObj(claudeSettings);
  if (claudeObj?.hooks && typeof claudeObj.hooks === 'object' && !Array.isArray(claudeObj.hooks)) {
    const hooksRec = claudeObj.hooks as Record<string, unknown>;
    let didMutate = false;
    for (const evt of Object.keys(hooksRec)) {
      const list = hooksRec[evt];
      if (!Array.isArray(list)) continue;
      const filtered = list.filter((item) => !isBesraHookCommand(item));
      if (filtered.length !== list.length) {
        didMutate = true;
        if (filtered.length === 0) delete hooksRec[evt];
        else hooksRec[evt] = filtered;
      }
    }
    if (didMutate) {
      if (Object.keys(hooksRec).length === 0) delete claudeObj.hooks;
      if (Object.keys(claudeObj).length === 0) {
        fs.unlinkSync(claudeSettings);
        actions.push({ scope: 'repo', label: 'claude-hooks', path: claudeSettings, action: 'removed' });
      } else {
        fs.writeFileSync(claudeSettings, `${JSON.stringify(claudeObj, null, 2)}\n`, 'utf8');
        actions.push({ scope: 'repo', label: 'claude-hooks', path: claudeSettings, action: 'cleaned' });
      }
      changed = true;
    }
  }

  // .cursor/hooks.json
  const cursorHooks = path.join(repoRoot, '.cursor', 'hooks.json');
  const cursorObj = readJsonObj(cursorHooks);
  if (cursorObj?.hooks && typeof cursorObj.hooks === 'object' && !Array.isArray(cursorObj.hooks)) {
    const hooksRec = cursorObj.hooks as Record<string, unknown>;
    let didMutate = false;
    for (const evt of Object.keys(hooksRec)) {
      const list = hooksRec[evt];
      if (!Array.isArray(list)) continue;
      const filtered = list.filter((item) => !isBesraHookCommand(item));
      if (filtered.length !== list.length) {
        didMutate = true;
        if (filtered.length === 0) delete hooksRec[evt];
        else hooksRec[evt] = filtered;
      }
    }
    if (didMutate) {
      if (Object.keys(hooksRec).length === 0) {
        fs.unlinkSync(cursorHooks);
        actions.push({ scope: 'repo', label: 'cursor-hooks', path: cursorHooks, action: 'removed' });
      } else {
        fs.writeFileSync(cursorHooks, `${JSON.stringify(cursorObj, null, 2)}\n`, 'utf8');
        actions.push({ scope: 'repo', label: 'cursor-hooks', path: cursorHooks, action: 'cleaned' });
      }
      changed = true;
    }
  }

  // .git/hooks/pre-commit (only remove if written by Besra)
  const preCommit = path.join(repoRoot, '.git', 'hooks', 'pre-commit');
  if (fs.existsSync(preCommit)) {
    try {
      const txt = fs.readFileSync(preCommit, 'utf8');
      if (/besra/i.test(txt) && /diff-verify/i.test(txt)) {
        fs.unlinkSync(preCommit);
        actions.push({ scope: 'repo', label: 'git-hook', path: preCommit, action: 'removed' });
        changed = true;
      }
    } catch {
      // ignore
    }
  }

  return changed;
}

function uninstallAllGlobalClients(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  actions: UninstallAction[],
): string[] {
  const cleaned = new Set<string>();

  // 1. Native plugin/extension bundles (Antigravity, Gemini CLI, Claude Code, Cursor)
  const agyCfgRoot = path.join(homeDir, '.gemini', 'config');
  const agyPluginDir = path.join(agyCfgRoot, 'plugins', 'besra');
  if (fs.existsSync(agyPluginDir)) {
    fs.rmSync(agyPluginDir, { recursive: true, force: true });
    actions.push({ scope: 'global', label: 'antigravity', path: agyPluginDir, action: 'removed' });
    cleaned.add('antigravity');
  }
  const geminiExtDir = path.join(homeDir, '.gemini', 'extensions', 'besra');
  if (fs.existsSync(geminiExtDir)) {
    fs.rmSync(geminiExtDir, { recursive: true, force: true });
    actions.push({ scope: 'global', label: 'gemini-cli', path: geminiExtDir, action: 'removed' });
    cleaned.add('gemini-cli');
  }
  const claudePluginDir = path.join(homeDir, '.claude', 'skills', 'besra');
  if (fs.existsSync(claudePluginDir)) {
    fs.rmSync(claudePluginDir, { recursive: true, force: true });
    actions.push({ scope: 'global', label: 'claude', path: claudePluginDir, action: 'removed' });
    cleaned.add('claude');
  }
  const cursorPluginDir = path.join(homeDir, '.cursor', 'plugins', 'local', 'besra');
  if (fs.existsSync(cursorPluginDir)) {
    fs.rmSync(cursorPluginDir, { recursive: true, force: true });
    actions.push({ scope: 'global', label: 'cursor', path: cursorPluginDir, action: 'removed' });
    cleaned.add('cursor');
  }
  if (removeBesraFromJsonMcp(path.join(agyCfgRoot, 'mcp_config.json'), 'mcpServers', 'global', 'antigravity-legacy', actions, false)) {
    cleaned.add('antigravity');
  }
  const legacyHooks = path.join(agyCfgRoot, 'hooks.json');
  const legacyHooksObj = readJsonObj(legacyHooks);
  if (legacyHooksObj && 'besra-session-start' in legacyHooksObj) {
    delete legacyHooksObj['besra-session-start'];
    fs.writeFileSync(legacyHooks, `${JSON.stringify(legacyHooksObj, null, 2)}\n`, 'utf8');
    actions.push({ scope: 'global', label: 'antigravity-legacy-hook', path: legacyHooks, action: 'cleaned' });
    cleaned.add('antigravity');
  }

  // 2. JSON-based global clients
  const jsonTargets: Array<{ id: string; file: string; key: 'mcpServers' | 'mcp' }> = [
    { id: 'claude', file: path.join(homeDir, '.claude.json'), key: 'mcpServers' },
    { id: 'cursor', file: path.join(homeDir, '.cursor', 'mcp.json'), key: 'mcpServers' },
    { id: 'windsurf', file: path.join(homeDir, '.codeium', 'windsurf', 'mcp_config.json'), key: 'mcpServers' },
    { id: 'gemini-cli', file: path.join(homeDir, '.gemini', 'settings.json'), key: 'mcpServers' },
    { id: 'opencode', file: path.join(homeDir, '.config', 'opencode', 'opencode.json'), key: 'mcp' },
    { id: 'continue', file: path.join(homeDir, '.continue', 'config.json'), key: 'mcpServers' },
    { id: 'kiro', file: path.join(homeDir, '.kiro', 'settings', 'mcp.json'), key: 'mcpServers' },
  ];
  if (env.APPDATA) {
    jsonTargets.push({
      id: 'cline',
      file: path.join(env.APPDATA, 'Code', 'User', 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
      key: 'mcpServers',
    });
  }
  for (const t of jsonTargets) {
    if (removeBesraFromJsonMcp(t.file, t.key, 'global', t.id, actions, false)) {
      cleaned.add(t.id);
    }
  }

  // 3. Codex TOML
  if (removeBesraFromToml(path.join(homeDir, '.codex', 'config.toml'), actions)) {
    cleaned.add('codex');
  }

  // 4. Hermes YAML (check HERMES_HOME, %LOCALAPPDATA%\hermes on win32, and ~/.hermes)
  const hermesCandidates = new Set<string>();
  if (env.HERMES_HOME?.trim()) {
    hermesCandidates.add(path.join(env.HERMES_HOME.trim(), 'config.yaml'));
  }
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    hermesCandidates.add(path.join(env.LOCALAPPDATA, 'hermes', 'config.yaml'));
  }
  hermesCandidates.add(path.join(homeDir, '.hermes', 'config.yaml'));
  for (const hf of hermesCandidates) {
    if (removeBesraFromYaml(hf, actions)) {
      cleaned.add('hermes');
    }
    const skillDir = path.join(path.dirname(hf), 'skills', 'besra');
    if (fs.existsSync(skillDir)) {
      try {
        fs.rmSync(skillDir, { recursive: true, force: true });
        actions.push({ scope: 'global', label: 'hermes', path: skillDir, action: 'removed' });
        cleaned.add('hermes');
      } catch {
        // leave if locked
      }
    }
  }

  return [...cleaned];
}

function collectKnownRepos(cwd: string | undefined, dataDir: string): string[] {
  const seen = new Set<string>();
  if (cwd && fs.existsSync(cwd)) {
    seen.add(normalizeRepoRoot(cwd));
  }
  const cfg = readJsonObj(path.join(dataDir, 'config.json'));
  if (Array.isArray(cfg?.repos)) {
    for (const r of cfg.repos) {
      if (typeof r === 'string' && r.trim() && fs.existsSync(r)) {
        seen.add(normalizeRepoRoot(r));
      }
    }
  }
  const reposDir = path.join(dataDir, 'repos');
  if (fs.existsSync(reposDir)) {
    try {
      for (const name of fs.readdirSync(reposDir)) {
        if (!name.endsWith('.db')) continue;
        const dbPath = path.join(reposDir, name);
        let db: DatabaseSync | null = null;
        try {
          db = new DatabaseSync(dbPath, { readOnly: true });
          const row = db.prepare("SELECT value FROM meta WHERE key = 'repo_root'").get() as { value?: string } | undefined;
          if (row?.value && fs.existsSync(row.value)) {
            seen.add(normalizeRepoRoot(row.value));
          }
        } catch {
          // ignore unreadable/locked DBs
        } finally {
          try { db?.close(); } catch { /* ignore */ }
        }
      }
    } catch {
      // ignore
    }
  }
  return [...seen].sort();
}

function cleanRepoArtifacts(repoRoot: string, actions: UninstallAction[]): boolean {
  let touched = false;
  const seenRulePaths = new Set<string>();
  for (const [id, spec] of Object.entries(CLIENT_SPECS) as Array<[ConcreteBesraClient, (typeof CLIENT_SPECS)[ConcreteBesraClient]]>) {
    const absRule = path.join(repoRoot, spec.rulePath);
    if (!seenRulePaths.has(absRule)) {
      seenRulePaths.add(absRule);
      if (stripFencedMarkdown(absRule, repoRoot, `${id}-rules`, actions, id === 'cursor')) {
        touched = true;
      }
    }
    if (spec.mcpScope === 'repo' && spec.mcpPath) {
      const absMcp = path.join(repoRoot, spec.mcpPath);
      if (id === 'local') {
        if (fs.existsSync(absMcp)) {
          fs.unlinkSync(absMcp);
          actions.push({ scope: 'repo', label: 'local-mcp', path: absMcp, action: 'removed' });
          tryRemoveIfEmptyDir(path.dirname(absMcp));
          touched = true;
        }
      } else {
        const key: 'mcpServers' | 'servers' | 'mcp' =
          spec.mcpFormat === 'vscode' ? 'servers' : spec.mcpFormat === 'opencode' ? 'mcp' : 'mcpServers';
        if (removeBesraFromJsonMcp(absMcp, key, 'repo', `${id}-mcp`, actions, true)) {
          touched = true;
        }
      }
    }
  }
  if (cleanRepoHooks(repoRoot, actions)) {
    touched = true;
  }
  return touched;
}

function clearGlobalConfigState(dataDir: string, actions: UninstallAction[]): void {
  const cfgPath = path.join(dataDir, 'config.json');
  const obj = readJsonObj(cfgPath);
  if (!obj) return;
  obj.clients = [];
  obj.repos = [];
  fs.writeFileSync(cfgPath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  actions.push({ scope: 'data', label: 'config', path: cfgPath, action: 'cleaned' });
}

function scheduleWindowsRmdir(targetDir: string): boolean {
  try {
    const child = spawn('cmd.exe', ['/c', `ping 127.0.0.1 -n 2 >nul & rmdir /s /q "${targetDir}"`], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function runBesraUninstall(opts?: UninstallOptions): UninstallResult {
  const env = opts?.env ?? process.env;
  const homeDir = env.BESRA_HOME_OVERRIDE?.trim() || os.homedir();
  const dataDir = getBesraDataDir(env);
  const appDir = path.join(dataDir, 'app');
  const actions: UninstallAction[] = [];
  const warnings: string[] = [];

  // 1. Unwire all 11 global apps (Antigravity plugin + legacy loose files + JSON/TOML/YAML clients).
  const globalCleaned = uninstallAllGlobalClients(homeDir, env, actions);

  // 2. Clean repo-local rules, MCP files, and Besra hooks across cwd + all recorded repos.
  const knownRepos = collectKnownRepos(opts?.cwd, dataDir);
  const reposCleaned: string[] = [];
  for (const repoRoot of knownRepos) {
    if (cleanRepoArtifacts(repoRoot, actions)) {
      reposCleaned.push(repoRoot);
    }
  }

  // 3. Handle data dir: preserve DBs by default; purge on --purge-data.
  let dataPurged = false;
  if (opts?.purgeData) {
    closeAllStores();
    for (const sub of ['repos', 'undo', 'kernel', 'config.json']) {
      const target = path.join(dataDir, sub);
      if (!fs.existsSync(target)) continue;
      try {
        fs.rmSync(target, { recursive: true, force: true });
        actions.push({ scope: 'data', label: sub, path: target, action: 'removed' });
        dataPurged = true;
      } catch (e) {
        warnings.push(`could not remove ${target} (locked?): ${(e as Error).message}`);
      }
    }
  } else {
    clearGlobalConfigState(dataDir, actions);
    const reposDir = path.join(dataDir, 'repos');
    if (fs.existsSync(reposDir)) {
      actions.push({ scope: 'data', label: 'databases', path: reposDir, action: 'preserved' });
    }
  }

  // 4. Handle self-removal only when --force-delete is explicitly passed.
  let appDeleted = false;
  let appDeleteScheduled = false;
  if (opts?.forceDelete) {
    if (!opts?.skipNpmRm) {
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      try {
        execFileSync(npmBin, ['rm', '-g', 'besra'], {
          stdio: 'ignore',
          windowsHide: true,
          shell: process.platform === 'win32',
        });
      } catch {
        // ignore if not globally linked
      }
    }
    if (fs.existsSync(appDir)) {
      try {
        fs.rmSync(appDir, { recursive: true, force: true });
        actions.push({ scope: 'app', label: 'besra-app', path: appDir, action: 'removed' });
        appDeleted = true;
      } catch (e) {
        if (process.platform === 'win32' && scheduleWindowsRmdir(appDir)) {
          actions.push({ scope: 'app', label: 'besra-app', path: appDir, action: 'scheduled' });
          appDeleteScheduled = true;
        } else {
          warnings.push(`could not remove ${appDir}: ${(e as Error).message}`);
        }
      }
    }
    if (opts?.purgeData && fs.existsSync(dataDir)) {
      try {
        if (fs.readdirSync(dataDir).length === 0) {
          fs.rmdirSync(dataDir);
          actions.push({ scope: 'data', label: 'data-dir', path: dataDir, action: 'removed' });
        } else if (process.platform === 'win32' && appDeleteScheduled) {
          scheduleWindowsRmdir(dataDir);
        }
      } catch {
        // ignore
      }
    }
  } else if (fs.existsSync(appDir)) {
    actions.push({ scope: 'app', label: 'besra-app', path: appDir, action: 'preserved' });
  }

  return {
    globalCleaned,
    reposCleaned,
    actions,
    warnings,
    dataPurged,
    appDeleted,
    appDeleteScheduled,
    dataDir,
    appDir,
  };
}

export function formatUninstallReport(res: UninstallResult): string {
  const lines: string[] = [];
  lines.push(
    `Global apps cleaned: ${res.globalCleaned.length > 0 ? res.globalCleaned.join(', ') : 'none configured'}`,
  );
  lines.push(
    `Repos cleaned:       ${res.reposCleaned.length > 0 ? `${res.reposCleaned.length} (${res.reposCleaned.join(', ')})` : 'none with Besra markers'}`,
  );
  if (res.dataPurged) {
    lines.push(`Data purged:         ${res.dataDir} (repos, undo, kernel, config.json)`);
  } else {
    lines.push(`Data preserved:      ${path.join(res.dataDir, 'repos')} (pass --purge-data to delete DBs/undo)`);
  }
  if (res.appDeleted) {
    lines.push(`App removed:         ${res.appDir}`);
  } else if (res.appDeleteScheduled) {
    lines.push(`App removal:         scheduled on exit (${res.appDir})`);
  } else {
    lines.push(`App preserved:       ${res.appDir} (pass --force-delete to remove Besra itself)`);
  }
  for (const w of res.warnings) {
    lines.push(`WARNING: ${w}`);
  }
  return `${lines.join('\n')}\n`;
}
