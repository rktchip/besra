import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function readJsonSafe(filePath: string): Record<string, unknown> | null {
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

function getBesraServerRecord(obj: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!obj) return null;
  const servers = obj.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;
  const besra = (servers as Record<string, unknown>).besra;
  return besra && typeof besra === 'object' && !Array.isArray(besra)
    ? (besra as Record<string, unknown>)
    : null;
}

/**
 * Checks whether the user explicitly disabled the `besra` MCP server in the given client's
 * repo-local or global config. Only returns `true` on an explicit disable signal so callers
 * running without host MCP config files (e.g. unit tests) stay unaffected.
 */
export function isBesraMcpDisabledForClient(
  client: 'antigravity' | 'claude' | 'cursor',
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const homeDir = env.BESRA_HOME_OVERRIDE?.trim() || os.homedir();

  if (client === 'claude') {
    const localSettings = readJsonSafe(path.join(workspaceRoot, '.claude', 'settings.local.json'));
    const disabledList = localSettings?.disabledMcpjsonServers;
    if (Array.isArray(disabledList) && disabledList.includes('besra')) {
      return true;
    }
    for (const sPath of [
      path.join(workspaceRoot, '.claude', 'settings.json'),
      path.join(homeDir, '.claude', 'settings.json'),
    ]) {
      const sObj = readJsonSafe(sPath);
      const ep = sObj?.enabledPlugins;
      if (ep && typeof ep === 'object' && !Array.isArray(ep) && (ep as Record<string, unknown>)['besra@skills-dir'] === false) {
        return true;
      }
    }
    const repoMcp = getBesraServerRecord(readJsonSafe(path.join(workspaceRoot, '.mcp.json')));
    if (repoMcp) {
      return repoMcp.disabled === true;
    }
    const homeMcp = getBesraServerRecord(readJsonSafe(path.join(homeDir, '.claude.json')));
    if (homeMcp?.disabled === true) {
      return true;
    }
    return false;
  }

  if (client === 'cursor') {
    const repoMcp = getBesraServerRecord(readJsonSafe(path.join(workspaceRoot, '.cursor', 'mcp.json')));
    if (repoMcp) {
      return repoMcp.disabled === true;
    }
    const homeMcp = getBesraServerRecord(readJsonSafe(path.join(homeDir, '.cursor', 'mcp.json')));
    if (homeMcp?.disabled === true) {
      return true;
    }
    return false;
  }

  // Antigravity: belt-and-suspenders check for any legacy loose hook if mcp_config.json disabled besra.
  const homeAgy = getBesraServerRecord(readJsonSafe(path.join(homeDir, '.gemini', 'config', 'mcp_config.json')));
  if (homeAgy?.disabled === true) {
    return true;
  }
  return false;
}
