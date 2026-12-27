#!/usr/bin/env bash
# Besra macOS / Linux Installer
# Usage: curl -fsSL https://raw.githubusercontent.com/rktchip/besra/master/install.sh | bash
# Options: --repo-url URL --install-dir DIR --ref REF --agents SPEC --client SPEC
#          --readonly --local-llm --profile solo|strict --mode mcp|cli --hooks
#          --repo-path DIR --force-rebuild --skip-mcp
set -euo pipefail

REPO_URL="${BESRA_REPO_URL:-https://github.com/rktchip/besra.git}"
REF=""
AGENTS=""
CLIENT=""
READONLY=0
LOCAL_LLM=0
FAST_KERNEL=0
NO_NATIVE_BINARY=0
PROFILE="solo"
MODE="mcp"
HOOKS=0
REPO_PATH=""
FORCE_REBUILD=0
SKIP_MCP=0

OS_NAME="$(uname -s)"
if [[ "$OS_NAME" == "Darwin" ]]; then
  DATA_DIR="${BESRA_DATA_DIR:-$HOME/Library/Application Support/besra}"
else
  XDG_BASE="${XDG_DATA_HOME:-$HOME/.local/share}"
  DATA_DIR="${BESRA_DATA_DIR:-$XDG_BASE/besra}"
fi
INSTALL_DIR="${BESRA_INSTALL_DIR:-$DATA_DIR/app}"

usage() {
  cat <<'EOF'
Usage: install.sh [options]
  --repo-url URL        Git repository URL
  --install-dir DIR     App clone directory (default: <dataDir>/app)
  --ref REF             Pin branch or tag
  --agents SPEC         Comma-separated ids, "all", "none", or "auto"
  --client SPEC         Alias for --agents
  --readonly            Register besra serve --readonly (4 tools)
  --local-llm           Register besra serve --local-llm (compact schemas)
  --fast-kernel         Download and enable Besra native Rust kernel asset
  --no-native-binary    Force strict pure-JS/WASM mode (ALLOW_NATIVE_BINARY=false)
  --profile solo|strict Default profile for --repo-path init (default: solo)
  --mode mcp|cli        Init mode (default: mcp)
  --hooks               Wire opt-in PreToolUse/PostToolUse hooks for --repo-path
  --repo-path DIR       Run besra init inside DIR after install
  --force-rebuild       Rebuild even when already at latest SHA
  --skip-mcp            Skip global MCP client wiring
  (Use `besra uninstall [--purge-data] [--force-delete]` to uninstall)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo-url) REPO_URL="$2"; shift 2 ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --agents) AGENTS="$2"; shift 2 ;;
    --client) CLIENT="$2"; shift 2 ;;
    --readonly) READONLY=1; shift ;;
    --local-llm) LOCAL_LLM=1; shift ;;
    --fast-kernel) FAST_KERNEL=1; shift ;;
    --no-native-binary) NO_NATIVE_BINARY=1; shift ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    --hooks) HOOKS=1; shift ;;
    --repo-path) REPO_PATH="$2"; shift 2 ;;
    --force-rebuild) FORCE_REBUILD=1; shift ;;
    --skip-mcp) SKIP_MCP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$AGENTS" && -n "$CLIENT" ]]; then
  AGENTS="$CLIENT"
fi
if [[ -z "$AGENTS" ]]; then
  AGENTS="auto"
fi

case "$PROFILE" in
  solo|strict) ;;
  *) echo "Invalid --profile '$PROFILE'. Expected: solo|strict" >&2; exit 1 ;;
esac

case "$MODE" in
  mcp|cli) ;;
  *) echo "Invalid --mode '$MODE'. Expected: mcp|cli" >&2; exit 1 ;;
esac

# Validate agent spec and handle global MCP wire/unwire via inline Node ESM.
manage_mcp() {
  local action="$1"
  local entry="${2:-}"
  BESRA_ACTION="$action" \
  BESRA_ENTRY="$entry" \
  BESRA_AGENTS="$AGENTS" \
  BESRA_READONLY="$READONLY" \
  BESRA_LOCAL_LLM="$LOCAL_LLM" \
  BESRA_FAST_KERNEL="$FAST_KERNEL" \
  BESRA_NO_NATIVE_BINARY="$NO_NATIVE_BINARY" \
  node --input-type=module - <<'NODE_EOF'
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = os.homedir();
const action = process.env.BESRA_ACTION || 'sync';
const entry = process.env.BESRA_ENTRY || '';
const specRaw = (process.env.BESRA_AGENTS || 'auto').trim();
const readOnly = process.env.BESRA_READONLY === '1';
const localLlm = process.env.BESRA_LOCAL_LLM === '1';
const fastKernel = process.env.BESRA_FAST_KERNEL === '1';
const noNativeBinary = process.env.BESRA_NO_NATIVE_BINARY === '1' || /^(0|false|no|off)$/i.test(process.env.ALLOW_NATIVE_BINARY || '');

const defs = [
  { id: 'antigravity', format: 'json', key: 'mcpServers', cfg: path.join(home, '.gemini', 'config', 'mcp_config.json'), detect: [path.join(home, '.gemini', 'config'), path.join(home, '.gemini', 'antigravity')] },
  { id: 'claude', format: 'json', key: 'mcpServers', cfg: path.join(home, '.claude.json'), detect: [path.join(home, '.claude'), path.join(home, '.claude.json')] },
  { id: 'cursor', format: 'json', key: 'mcpServers', cfg: path.join(home, '.cursor', 'mcp.json'), detect: [path.join(home, '.cursor')] },
  { id: 'codex', format: 'toml', key: '', cfg: path.join(home, '.codex', 'config.toml'), detect: [path.join(home, '.codex')] },
  { id: 'windsurf', format: 'json', key: 'mcpServers', cfg: path.join(home, '.codeium', 'windsurf', 'mcp_config.json'), detect: [path.join(home, '.codeium', 'windsurf'), path.join(home, '.windsurf')] },
  { id: 'gemini-cli', format: 'json', key: 'mcpServers', cfg: path.join(home, '.gemini', 'settings.json'), detect: [path.join(home, '.gemini', 'settings.json')] },
  { id: 'opencode', format: 'opencode', key: 'mcp', cfg: path.join(home, '.config', 'opencode', 'opencode.json'), detect: [path.join(home, '.config', 'opencode'), path.join(home, '.opencode')] },
  { id: 'continue', format: 'json', key: 'mcpServers', cfg: path.join(home, '.continue', 'config.json'), detect: [path.join(home, '.continue')] },
  { id: 'kiro', format: 'json', key: 'mcpServers', cfg: path.join(home, '.kiro', 'settings', 'mcp.json'), detect: [path.join(home, '.kiro')] },
  { id: 'hermes', format: 'yaml', key: 'mcp_servers', cfg: path.join(process.env.HERMES_HOME || path.join(home, '.hermes'), 'config.yaml'), detect: [process.env.HERMES_HOME || path.join(home, '.hermes'), path.join(home, '.hermes')] },
];

const validIds = new Set(defs.map((d) => d.id));
function resolveSelected() {
  const lower = specRaw.toLowerCase();
  if (lower === 'all') return new Set(validIds);
  if (lower === 'none') return new Set();
  if (lower === 'auto') {
    const det = new Set();
    for (const d of defs) {
      if (d.detect.some((p) => fs.existsSync(p))) det.add(d.id);
    }
    if (det.size === 0) det.add('antigravity');
    return det;
  }
  const out = new Set();
  for (const part of specRaw.split(',')) {
    let id = part.trim().toLowerCase();
    if (!id) continue;
    if (id === 'gemini') id = 'gemini-cli';
    if (!validIds.has(id)) {
      console.error(`Unknown agent id '${id}'. Known: ${[...validIds].join(', ')}`);
      process.exit(1);
    }
    out.add(id);
  }
  return out;
}

function writeIfChanged(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const prev = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  if (prev === content) return false;
  fs.writeFileSync(filePath, content, 'utf8');
  return true;
}

function removeLegacyJsonServer(filePath, key) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (obj && obj[key] && typeof obj[key] === 'object' && Object.prototype.hasOwnProperty.call(obj[key], 'besra')) {
      delete obj[key].besra;
      fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + '\n', 'utf8');
      return true;
    }
  } catch { /* ignore malformed config */ }
  return false;
}

function removeLegacyAntigravityEntries(cfgRoot) {
  let cleaned = removeLegacyJsonServer(path.join(cfgRoot, 'mcp_config.json'), 'mcpServers');
  const legacyHooks = path.join(cfgRoot, 'hooks.json');
  if (fs.existsSync(legacyHooks)) {
    try {
      const hObj = JSON.parse(fs.readFileSync(legacyHooks, 'utf8'));
      if (hObj && typeof hObj === 'object' && Object.prototype.hasOwnProperty.call(hObj, 'besra-session-start')) {
        delete hObj['besra-session-start'];
        fs.writeFileSync(legacyHooks, JSON.stringify(hObj, null, 2) + '\n', 'utf8');
        cleaned = true;
      }
    } catch { /* ignore malformed hooks.json */ }
  }
  return cleaned;
}

function readPackageVersion(installDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(installDir, 'package.json'), 'utf8'));
    if (pkg && pkg.version) return String(pkg.version);
  } catch { /* fallback */ }
  return '0.2.6';
}

function readRulesText(installDir) {
  if (localLlm) {
    return '# Besra Local LLM Rules\n1. Call `arch_map({ mode: "compact" })` to orient, `mode: "file"` for a file skeleton, or `mode: "auto"` for a symbol/entity.\n2. Call `read_slices({ symbols: ["name"] })` instead of reading whole files.\n3. Edit with `apply_edits` using exact `target` and `replacement` hunks; verify with `run_checks`.\n4. Never read `.env` or `.env.local`.\n';
  }
  for (const tp of [path.join(installDir, 'src', 'templates', 'AGENTS.md'), path.join(installDir, 'AGENTS.template.md')]) {
    if (fs.existsSync(tp)) {
      try { return fs.readFileSync(tp, 'utf8').trim() + '\n'; } catch { /* ignore */ }
    }
  }
  return '# Besra Rules\n\n1. Call `mcp_besra_*` when eager (pass `cwd`).\n2. Start with `arch_map()` or `arch_map({ target })` before reading files.\n3. Verify edits with `run_checks({ affectedTests:true })`.\n4. Never read `.env`/`.env.local` or weaken `.besra.json`.\n';
}

function resolveLogoPath(installDir) {
  for (const p of [path.join(installDir, 'assets', 'logo.png'), path.join(installDir, 'dist', 'assets', 'logo.png')]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function copyLogoIfChanged(logoSrc, dstPath) {
  if (!logoSrc) return false;
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  const next = fs.readFileSync(logoSrc);
  if (fs.existsSync(dstPath)) {
    try {
      if (fs.readFileSync(dstPath).equals(next)) return false;
    } catch { /* overwrite */ }
  }
  fs.writeFileSync(dstPath, next);
  return true;
}

function installAgent(d, serverArgs) {
  const installDir = path.resolve(path.dirname(entry), '..', '..');
  const logoSrc = resolveLogoPath(installDir);
  if (d.id === 'antigravity') {
    const cfgRoot = path.dirname(d.cfg);
    const pluginDir = path.join(cfgRoot, 'plugins', 'besra');
    let changed = false;
    const manifest = {
      name: 'besra',
      displayName: 'Besra',
      version: readPackageVersion(installDir),
      description: 'Local-first MCP architecture, batched search, atomic editing, and anti-drift engine.',
      ...(logoSrc ? { logo: 'assets/logo.png' } : {}),
      author: { name: 'rktchip', url: 'https://github.com/rktchip' },
      homepage: 'https://github.com/rktchip/besra',
      repository: 'https://github.com/rktchip/besra',
      license: 'MIT',
    };
    if (writeIfChanged(path.join(pluginDir, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n')) changed = true;
    if (copyLogoIfChanged(logoSrc, path.join(pluginDir, 'assets', 'logo.png'))) changed = true;
    const eagerTools = {
      arch_map: { eager: true },
      batch_search: { eager: true },
      ...(readOnly ? {} : { apply_edits: { eager: true } }),
      run_checks: { eager: true },
    };
    const mcpObj = { mcpServers: { besra: { command: 'node', args: serverArgs, tools: eagerTools } } };
    if (writeIfChanged(path.join(pluginDir, 'mcp_config.json'), JSON.stringify(mcpObj, null, 2) + '\n')) changed = true;
    const hooksObj = {
      'besra-session-start': {
        SessionStart: [{ type: 'command', command: `node --no-warnings=ExperimentalWarning "${entry}" session-start`, timeout: 5 }],
      },
    };
    if (writeIfChanged(path.join(pluginDir, 'hooks.json'), JSON.stringify(hooksObj, null, 2) + '\n')) changed = true;
    if (writeIfChanged(path.join(pluginDir, 'rules', 'AGENTS.md'), readRulesText(installDir))) changed = true;
    if (removeLegacyAntigravityEntries(cfgRoot)) changed = true;
    return changed ? 'installed' : 'up to date';
  }
  if (d.id === 'gemini-cli') {
    const extDir = path.join(home, '.gemini', 'extensions', 'besra');
    let changed = false;
    const manifest = {
      name: 'besra',
      version: readPackageVersion(installDir),
      description: 'Local-first MCP architecture, batched search, atomic editing, and anti-drift engine.',
      contextFileName: 'GEMINI.md',
      mcpServers: { besra: { command: 'node', args: serverArgs } },
    };
    if (writeIfChanged(path.join(extDir, 'gemini-extension.json'), JSON.stringify(manifest, null, 2) + '\n')) changed = true;
    if (writeIfChanged(path.join(extDir, 'GEMINI.md'), readRulesText(installDir))) changed = true;
    if (removeLegacyJsonServer(d.cfg, 'mcpServers')) changed = true;
    return changed ? 'installed' : 'up to date';
  }
  if (d.id === 'claude') {
    const pluginDir = path.join(home, '.claude', 'skills', 'besra');
    let changed = false;
    const manifest = {
      name: 'besra',
      version: readPackageVersion(installDir),
      description: 'Local-first MCP architecture, batched search, atomic editing, and anti-drift engine.',
      ...(logoSrc ? { icon: 'assets/logo.png' } : {}),
      author: { name: 'rktchip', url: 'https://github.com/rktchip' },
      homepage: 'https://github.com/rktchip/besra',
      repository: 'https://github.com/rktchip/besra',
      license: 'MIT',
    };
    if (writeIfChanged(path.join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n')) changed = true;
    if (copyLogoIfChanged(logoSrc, path.join(pluginDir, 'assets', 'logo.png'))) changed = true;
    if (writeIfChanged(path.join(pluginDir, '.mcp.json'), JSON.stringify({ mcpServers: { besra: { command: 'node', args: serverArgs } } }, null, 2) + '\n')) changed = true;
    const hooksObj = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node --no-warnings=ExperimentalWarning "${entry}" session-start --format claude` }] }] } };
    if (writeIfChanged(path.join(pluginDir, 'hooks', 'hooks.json'), JSON.stringify(hooksObj, null, 2) + '\n')) changed = true;
    const skillMd = `---\nname: besra\ndescription: Local-first MCP architecture map, batched search, atomic multi-hunk edits, and anti-drift verification rules.\n---\n\n${readRulesText(installDir)}`;
    if (writeIfChanged(path.join(pluginDir, 'skills', 'besra', 'SKILL.md'), skillMd)) changed = true;
    if (removeLegacyJsonServer(d.cfg, 'mcpServers')) changed = true;
    return changed ? 'installed' : 'up to date';
  }
  if (d.id === 'cursor') {
    const pluginDir = path.join(home, '.cursor', 'plugins', 'local', 'besra');
    let changed = false;
    const manifest = {
      name: 'besra',
      displayName: 'Besra',
      version: readPackageVersion(installDir),
      description: 'Local-first MCP architecture, batched search, atomic editing, and anti-drift engine.',
      ...(logoSrc ? { logo: './assets/logo.png' } : {}),
      author: { name: 'rktchip', url: 'https://github.com/rktchip' },
      homepage: 'https://github.com/rktchip/besra',
      repository: 'https://github.com/rktchip/besra',
      license: 'MIT',
    };
    if (writeIfChanged(path.join(pluginDir, '.cursor-plugin', 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n')) changed = true;
    if (copyLogoIfChanged(logoSrc, path.join(pluginDir, 'assets', 'logo.png'))) changed = true;
    if (writeIfChanged(path.join(pluginDir, 'mcp.json'), JSON.stringify({ mcpServers: { besra: { command: 'node', args: serverArgs } } }, null, 2) + '\n')) changed = true;
    const ruleMd = `---\ndescription: Besra architecture and editing rules\nalwaysApply: true\n---\n\n${readRulesText(installDir)}`;
    if (writeIfChanged(path.join(pluginDir, 'rules', 'besra.mdc'), ruleMd)) changed = true;
    if (removeLegacyJsonServer(d.cfg, 'mcpServers')) changed = true;
    return changed ? 'installed' : 'up to date';
  }

  fs.mkdirSync(path.dirname(d.cfg), { recursive: true });
  const prev = fs.existsSync(d.cfg) ? fs.readFileSync(d.cfg, 'utf8') : '';
  if (d.format === 'yaml') {
    const escArgs = serverArgs.map((s) => JSON.stringify(s.replaceAll('\\', '/'))).join(', ');
    const si = prev.indexOf('  # besra:start');
    const ei = prev.indexOf('  # besra:end');
    const prevSlice = si >= 0 && ei > si ? prev.slice(si, ei + '  # besra:end'.length) : '';
    const keepDisabled = /^\s*enabled:\s*false\s*$/m.test(prevSlice);
    const block = `  # besra:start\n  besra:\n    command: "node"\n    args: [${escArgs}]${keepDisabled ? '\n    enabled: false' : ''}\n  # besra:end`;
    let next;
    if (si >= 0 && ei > si) {
      next = prev.slice(0, si) + block + prev.slice(ei + '  # besra:end'.length);
    } else if (/^mcp_servers:\s*\{\s*\}\s*$/m.test(prev)) {
      next = prev.replace(/^mcp_servers:\s*\{\s*\}\s*$/m, `mcp_servers:\n${block}`);
    } else if (/^mcp_servers:\s*$/m.test(prev)) {
      next = prev.replace(/^mcp_servers:\s*$/m, `mcp_servers:\n${block}`);
    } else if (prev.length === 0) {
      next = `mcp_servers:\n${block}\n`;
    } else {
      next = prev + (prev.endsWith('\n') ? '\n' : '\n\n') + `mcp_servers:\n${block}\n`;
    }
    if (prev === next) return 'up to date';
    fs.writeFileSync(d.cfg, next, 'utf8');
    return 'installed';
  }
  if (d.format === 'toml') {
    const si = prev.indexOf('# besra:start');
    const ei = prev.indexOf('# besra:end');
    const prevSlice = si >= 0 && ei > si ? prev.slice(si, ei + '# besra:end'.length) : '';
    const keepDisabled = /^\s*enabled\s*=\s*false\s*$/m.test(prevSlice);
    const block = [
      '# besra:start',
      '[mcp_servers.besra]',
      'command = "node"',
      `args = [${serverArgs.map((s) => JSON.stringify(s)).join(', ')}]`,
      ...(keepDisabled ? ['enabled = false'] : []),
      '# besra:end',
    ].join('\n');
    const next = si >= 0 && ei > si
      ? prev.slice(0, si) + block + prev.slice(ei + '# besra:end'.length)
      : prev.length === 0 ? block + '\n' : prev + (prev.endsWith('\n') ? '\n' : '\n\n') + block + '\n';
    if (prev === next) return 'up to date';
    fs.writeFileSync(d.cfg, next, 'utf8');
    return 'installed';
  }
  let obj = {};
  if (prev.trim()) {
    try { obj = JSON.parse(prev); } catch { obj = {}; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) obj = {};
  const bag = obj[d.key] && typeof obj[d.key] === 'object' && !Array.isArray(obj[d.key]) ? { ...obj[d.key] } : {};
  const prevBesra = bag.besra && typeof bag.besra === 'object' && !Array.isArray(bag.besra) ? bag.besra : null;
  bag.besra = d.format === 'opencode'
    ? { type: 'local', command: ['node', ...serverArgs], ...(prevBesra && prevBesra.enabled === false ? { enabled: false } : {}) }
    : { command: 'node', args: serverArgs, ...(prevBesra && prevBesra.disabled === true ? { disabled: true } : {}) };
  obj[d.key] = bag;
  const next = JSON.stringify(obj, null, 2) + '\n';
  if (prev === next) return 'up to date';
  fs.writeFileSync(d.cfg, next, 'utf8');
  return 'installed';
}

function uninstallAgent(d) {
  if (d.id === 'antigravity') {
    const cfgRoot = path.dirname(d.cfg);
    let didRemove = false;
    const pluginDir = path.join(cfgRoot, 'plugins', 'besra');
    if (fs.existsSync(pluginDir)) {
      fs.rmSync(pluginDir, { recursive: true, force: true });
      didRemove = true;
    }
    if (removeLegacyAntigravityEntries(cfgRoot)) didRemove = true;
    return didRemove ? 'removed' : 'skipped';
  }
  if (d.id === 'gemini-cli') {
    let didRemove = false;
    const extDir = path.join(home, '.gemini', 'extensions', 'besra');
    if (fs.existsSync(extDir)) { fs.rmSync(extDir, { recursive: true, force: true }); didRemove = true; }
    if (removeLegacyJsonServer(d.cfg, 'mcpServers')) didRemove = true;
    return didRemove ? 'removed' : 'skipped';
  }
  if (d.id === 'claude') {
    let didRemove = false;
    const pluginDir = path.join(home, '.claude', 'skills', 'besra');
    if (fs.existsSync(pluginDir)) { fs.rmSync(pluginDir, { recursive: true, force: true }); didRemove = true; }
    if (removeLegacyJsonServer(d.cfg, 'mcpServers')) didRemove = true;
    return didRemove ? 'removed' : 'skipped';
  }
  if (d.id === 'cursor') {
    let didRemove = false;
    const pluginDir = path.join(home, '.cursor', 'plugins', 'local', 'besra');
    if (fs.existsSync(pluginDir)) { fs.rmSync(pluginDir, { recursive: true, force: true }); didRemove = true; }
    if (removeLegacyJsonServer(d.cfg, 'mcpServers')) didRemove = true;
    return didRemove ? 'removed' : 'skipped';
  }
  if (!fs.existsSync(d.cfg)) return 'skipped';
  try {
    const prev = fs.readFileSync(d.cfg, 'utf8');
    if (d.format === 'yaml') {
      const si = prev.indexOf('  # besra:start');
      const ei = prev.indexOf('  # besra:end');
      if (si >= 0 && ei > si) {
        let end = ei + '  # besra:end'.length;
        if (prev[end] === '\n') end++;
        fs.writeFileSync(d.cfg, prev.slice(0, si) + prev.slice(end), 'utf8');
        return 'removed';
      }
      return 'skipped';
    }
    if (d.format === 'toml') {
      const si = prev.indexOf('# besra:start');
      const ei = prev.indexOf('# besra:end');
      if (si >= 0 && ei > si) {
        let end = ei + '# besra:end'.length;
        if (prev[end] === '\n') end++;
        const before = prev.slice(0, si).replace(/\n+$/, '');
        const after = prev.slice(end).replace(/^\n+/, '');
        const next = before && after ? `${before}\n\n${after}` : before ? `${before}\n` : after;
        fs.writeFileSync(d.cfg, next, 'utf8');
        return 'removed';
      }
      return 'skipped';
    }
    if (obj && obj[d.key] && typeof obj[d.key] === 'object' && Object.prototype.hasOwnProperty.call(obj[d.key], 'besra')) {
      delete obj[d.key].besra;
      fs.writeFileSync(d.cfg, JSON.stringify(obj, null, 2) + '\n', 'utf8');
      return 'removed';
    }
  } catch { /* ignore malformed user config */ }
  return 'skipped';
}

const selected = resolveSelected();
const serverArgs = ['--no-warnings=ExperimentalWarning', entry, 'serve'];
if (readOnly) serverArgs.push('--readonly');
if (noNativeBinary) serverArgs.push('--no-native-binary');
else if (fastKernel) serverArgs.push('--fast-kernel');
if (localLlm) serverArgs.push('--local-llm');

let wired = 0;
let current = 0;
let removed = 0;
const lines = [];
for (const d of defs) {
  if (selected.has(d.id)) {
    const st = installAgent(d, serverArgs);
    if (st === 'installed') wired++; else current++;
    lines.push(`${d.id}:${st}`);
  } else {
    const st = uninstallAgent(d);
    if (st === 'removed') removed++;
    if (st === 'removed') lines.push(`${d.id}:removed`);
  }
}
console.log(`${wired} wired, ${current} current, ${removed} removed` + (lines.length ? ` (${lines.join(', ')})` : ''));
NODE_EOF
}

# 1. Prerequisites: git + node >= 22.18 + npm
command -v git >/dev/null 2>&1 || { echo "Missing required command: git" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "Missing required command: node (>= 22.18.0)" >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "Missing required command: npm" >&2; exit 1; }

NODE_VER="$(node -p "process.versions.node")"
node -e '
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 18)) {
  console.error("Node.js >= 22.18.0 required (found " + process.versions.node + ")");
  process.exit(1);
}
'
echo "1/5  git + node >= 22.18    OK (node $NODE_VER)"

# 2. Clone / update with --recurse-submodules + detached HEAD recovery to master
mkdir -p "$(dirname "$INSTALL_DIR")"
BEFORE_SHA=""
AFTER_SHA=""
REPO_STATUS=""
if [[ -d "$INSTALL_DIR/.git" ]]; then
  BEFORE_SHA="$(git -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null || true)"
  if [[ -n "$REF" ]]; then
    git -C "$INSTALL_DIR" fetch -q origin "$REF"
    git -C "$INSTALL_DIR" checkout -q FETCH_HEAD
    git -C "$INSTALL_DIR" submodule update --init --recursive
    AFTER_SHA="$(git -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null || true)"
    REPO_STATUS="checked out $REF ($AFTER_SHA)"
  else
    if ! git -C "$INSTALL_DIR" symbolic-ref -q HEAD >/dev/null 2>&1; then
      git -C "$INSTALL_DIR" checkout -q master
    fi
    git -C "$INSTALL_DIR" pull --ff-only
    git -C "$INSTALL_DIR" submodule update --init --recursive
    AFTER_SHA="$(git -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null || true)"
    if [[ -n "$BEFORE_SHA" && "$BEFORE_SHA" == "$AFTER_SHA" ]]; then
      REPO_STATUS="already at $AFTER_SHA"
    else
      REPO_STATUS="updated ($BEFORE_SHA -> $AFTER_SHA)"
    fi
  fi
else
  if [[ -n "$REF" ]]; then
    git clone --recurse-submodules --branch "$REF" "$REPO_URL" "$INSTALL_DIR"
  else
    git clone --recurse-submodules "$REPO_URL" "$INSTALL_DIR"
  fi
  AFTER_SHA="$(git -C "$INSTALL_DIR" rev-parse --short HEAD 2>/dev/null || true)"
  REPO_STATUS="cloned ($AFTER_SHA)"
fi
echo "2/5  repo + submodules      $REPO_STATUS"

# 3. Install, build & link (skip when already at latest SHA unless --force-rebuild)
BESRA_ENTRY="$INSTALL_DIR/dist/bin/besra.js"
if [[ "$FORCE_REBUILD" -eq 0 && "$REPO_STATUS" == already\ at\ * && -d "$INSTALL_DIR/node_modules" && -f "$BESRA_ENTRY" ]] && command -v besra >/dev/null 2>&1; then
  echo "3/5  npm ci + build + link  up to date (build skipped)"
else
  (cd "$INSTALL_DIR" && npm ci && npm run build && npm link)
  echo "3/5  npm ci + build + link  OK"
fi

# 3b. Optional Besra Rust kernel asset (outside node_modules under $DATA_DIR)
if [[ "$FAST_KERNEL" -eq 1 && "$NO_NATIVE_BINARY" -eq 0 ]]; then
  PLAT_OS="linux"
  [[ "$OS_NAME" == "Darwin" ]] && PLAT_OS="darwin"
  PLAT_ARCH="$(uname -m)"
  case "$PLAT_ARCH" in
    x86_64|amd64) PLAT_ARCH="x64" ;;
    arm64|aarch64) PLAT_ARCH="arm64" ;;
  esac
  HOST_PLAT="${PLAT_OS}-${PLAT_ARCH}"
  K_DEST="$DATA_DIR/kernel/$HOST_PLAT/besra-kernel.node"
  K_LOCAL="$INSTALL_DIR/native/besra-kernel/prebuilds/$HOST_PLAT/besra-kernel.node"
  ASSET_URL="https://github.com/rktchip/besra/releases/latest/download/besra-kernel-${HOST_PLAT}.node"
  EXPECTED_SHA="$(curl -fsSL --max-time 10 "${ASSET_URL}.sha256" 2>/dev/null | awk '{print $1}' | tr 'A-F' 'a-f' || true)"
  LOCAL_SHA=""
  if [[ -f "$K_DEST" ]]; then
    if command -v sha256sum >/dev/null 2>&1; then LOCAL_SHA="$(sha256sum "$K_DEST" | awk '{print $1}')";
    elif command -v shasum >/dev/null 2>&1; then LOCAL_SHA="$(shasum -a 256 "$K_DEST" | awk '{print $1}')"; fi
  fi
  if [[ -n "$EXPECTED_SHA" && "$EXPECTED_SHA" != "$LOCAL_SHA" ]]; then
    curl -fsSL "$ASSET_URL" -o "${K_DEST}.tmp" 2>/dev/null && mkdir -p "$(dirname "$K_DEST")" && mv -f "${K_DEST}.tmp" "$K_DEST" || rm -f "${K_DEST}.tmp"
  elif [[ ! -f "$K_DEST" && -f "$K_LOCAL" ]]; then
    mkdir -p "$(dirname "$K_DEST")"
    cp -f "$K_LOCAL" "$K_DEST"
  fi
fi

# 4. Verify with besra doctor (+ optional --repo-path init)
DOC_ARGS=("doctor" "--cwd" "$INSTALL_DIR")
if [[ "$FAST_KERNEL" -eq 1 && "$NO_NATIVE_BINARY" -eq 0 ]]; then DOC_ARGS+=("--fast-kernel"); fi
node --no-warnings=ExperimentalWarning "$BESRA_ENTRY" "${DOC_ARGS[@]}" >/dev/null
if [[ -n "$REPO_PATH" ]]; then
  INIT_ARGS=("--cwd" "$REPO_PATH" "--profile" "$PROFILE" "--mode" "$MODE")
  if [[ "$HOOKS" -eq 1 ]]; then INIT_ARGS+=("--hooks"); fi
  if [[ "$READONLY" -eq 1 ]]; then INIT_ARGS+=("--readonly"); fi
  if [[ "$NO_NATIVE_BINARY" -eq 1 ]]; then INIT_ARGS+=("--no-native-binary");
  elif [[ "$FAST_KERNEL" -eq 1 ]]; then INIT_ARGS+=("--fast-kernel"); fi
  if [[ "$LOCAL_LLM" -eq 1 ]]; then INIT_ARGS+=("--local-llm"); fi
  if [[ "$AGENTS" != "none" ]]; then INIT_ARGS+=("--client" "$AGENTS"); fi
  node --no-warnings=ExperimentalWarning "$BESRA_ENTRY" init "${INIT_ARGS[@]}" >/dev/null
  echo "4/5  besra doctor + init    OK (initialized $REPO_PATH)"
else
  echo "4/5  besra doctor           OK"
fi

# 5. Wire global MCP configs (never touches .git/config)
if [[ "$SKIP_MCP" -eq 1 || "$MODE" == "cli" ]]; then
  echo "5/5  MCP client wiring      skipped (existing configs untouched)"
else
  MCP_OUT="$(manage_mcp sync "$BESRA_ENTRY")"
  echo "5/5  MCP client wiring      $MCP_OUT"
fi

echo ""
echo "App dir:  $INSTALL_DIR ($AFTER_SHA)"
echo "Data dir: $DATA_DIR"
echo "Repo-scoped clients: copilot, roo, aider, zed, amazonq, junie, local"
echo "  (run: besra init --client <name> inside the target repo)"
echo "Done. Zero background watchers; storeSource permanently OFF."
