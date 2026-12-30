import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readGitHeadShaFast } from '../core/cochange.js';
import { getRepoDbPath, normalizeRepoRoot } from '../core/paths.js';
import { isBesraMcpDisabledForClient } from './client-state.js';
import { detectSubprojects, extractRuntimeManifest, formatSessionManifestLine, type SubprojectInfo } from '../extractors/manifest-extractor.js';

export interface SessionStartPayload {
  cwd?: unknown;
  workspacePaths?: unknown;
  workspace_paths?: unknown;
  workspaceRoots?: unknown;
  workspace_roots?: unknown;
  conversationId?: unknown;
  conversation_id?: unknown;
  rootConversationId?: unknown;
  root_conversation_id?: unknown;
  parentConversationId?: unknown;
  parent_conversation_id?: unknown;
  hookEventName?: unknown;
  hook_event_name?: unknown;
}

export type SessionStartFormat = 'antigravity' | 'claude';

const MAX_STDIN_BYTES = 256 * 1024;
const MAX_SNAPSHOT_BYTES = 1100;
const TREE_SKIP_DIRS = new Set([
  '.git',
  '.besra',
  '.pbdev',
  'trash',
  '.cursor',
  '.gemini',
  '.claude',
  '.codex',
  '.tectum',
  '.windsurf',
  'node_modules',
  'third_party',
  '.next',
  '.nuxt',
  '.vercel',
  '.tanstack',
  '.svelte-kit',
  '.astro',
  '.output',
  '.nitro',
  '.wrangler',
  '.grok',
  '.agents',
  'artifacts',
  'archive',
  'logs',
  'dist',
  'build',
  'out',
  '.turbo',
  '.cache',
  'coverage',
  'test-results',
  'playwright-report',
  'screenshots',
  'backups',
  'release-packages',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.venv',
  'venv',
  'target',
  '.gradle',
  '.idea',
  '.vs',
  '.tx',
  'licenses',
  'changelogs',
  'changelog',
]);
const TREE_SKIP_FILE_RE =
  /^(?:license(?:[._-].+)?|copying(?:[._-].+)?|notice(?:[._-].+)?|authors(?:[._-].+)?|contributors(?:[._-].+)?|code_of_conduct(?:[._-].+)?|contributing(?:[._-].+)?|community(?:[._-].+)?|issue_triage(?:[._-].+)?|security\.md|support\.md|citation\.cff|third_party_(?:notices|licenses)(?:[._-].+)?|changelog(?:[._-].+)?|changes(?:\.(?:md|rst|txt))?|history(?:\.(?:md|rst|txt))?|news(?:\.(?:md|rst|txt))?|install(?:\.(?:md|txt|rst))?|manifest\.in|\.ds_store|thumbs\.db|\.editorconfig|\.flake8|\.nvmrc|\.node-version|\.python-version|\.git-blame-ignore-revs|\.mailmap|\.cherry_picker\.toml|\.pre-commit-config\.ya?ml|\.readthedocs\.ya?ml|\.gitmodules|\.coveragerc|\.?codecov\.ya?ml|\.?pylintrc|\.?bandit(?:\.ya?ml)?|\.isort\.cfg|\.bumpversion\.cfg|\.codespellrc|\.codeclimate\.ya?ml|\.mention-bot|\.backportrc\.json)$/i;
const TREE_SKIP_EXT_RE = /\.(?:log|png|jpe?g|gif|webp|ico|bmp|svg|pdf|zip|tar|gz|7z|rar|mp4|mov|wav|mp3)$/i;
const GENERIC_HUB_BASENAMES = new Set([
  '__init__.py', 'index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs',
  'mod.rs', 'lib.rs', 'main.rs', 'main.py', 'main.go', 'main.ts', 'app.ts', 'app.js',
  'types.ts', 'utils.ts', 'base.py', 'init.lua',
]);
const DOC_SKIP_RE = /(?:^|\/)(?:readme|contributing|code_of_conduct|security|support|changelog|changes|history|license|third_party_notices|credits|maintainers)\.(?:md|rst|txt)$/i;

function formatFileDisplayName(relPath: string): string {
  const clean = relPath.replaceAll('\\', '/');
  const base = path.posix.basename(clean);
  if (GENERIC_HUB_BASENAMES.has(base.toLowerCase())) {
    const dir = path.posix.dirname(clean);
    if (dir && dir !== '.') {
      const parent = path.posix.basename(dir);
      return `${parent}/${base}`;
    }
  }
  return base;
}

function formatHubLabel(relPath: string, fanIn: number): string {
  return `${formatFileDisplayName(relPath)} (${fanIn})`;
}
const TREE_SKIP_FILES = new Set([
  '.mcp.json',
  '.gitignore',
  '.gitattributes',
  '.dockerignore',
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  'next-env.d.ts',
  'tsconfig.tsbuildinfo',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Cargo.lock',
  'uv.lock',
  'poetry.lock',
  'composer.lock',
  'go.sum',
  'bun.lock',
  'bun.lockb',
  '.node_modules.lock',
  '.project_id',
  '.prettierrc',
  '.prettierignore',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'components.json',
]);

function readId(a: unknown, b: unknown): string | null {
  for (const v of [a, b]) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

export function isSubagentPayload(payload: SessionStartPayload): boolean {
  const convId = readId(payload.conversationId, payload.conversation_id);
  if (!convId) return false;
  const rootId = readId(payload.rootConversationId, payload.root_conversation_id);
  const parentId = readId(payload.parentConversationId, payload.parent_conversation_id);
  return Boolean((rootId && convId !== rootId) || (parentId && convId !== parentId));
}

export function isInvalidWorkspaceRoot(dir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!dir || !dir.trim()) return true;
  const resolved = path.resolve(dir);
  if (path.parse(resolved).root === resolved) return true;
  const lower = resolved.toLowerCase();
  const homes = [env.HOME, env.USERPROFILE, os.homedir()]
    .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
    .map((h) => path.resolve(h).toLowerCase());
  if (homes.includes(lower)) return true;
  if (process.platform === 'win32') {
    const winDir = (env.SystemRoot || 'C:\\Windows').toLowerCase();
    if (lower === winDir || lower.startsWith(`${winDir}\\`)) return true;
  }
  if (fs.existsSync(path.join(resolved, 'Antigravity.exe'))) return true;
  try {
    return !fs.statSync(resolved).isDirectory();
  } catch {
    return true;
  }
}

export function resolvePayloadWorkspace(
  payload: SessionStartPayload,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const candidates: string[] = [];
  for (const list of [payload.workspacePaths, payload.workspace_paths, payload.workspaceRoots, payload.workspace_roots]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) candidates.push(item.trim());
      }
    }
  }
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
    candidates.push(payload.cwd.trim());
  }
  for (const raw of candidates) {
    if (isInvalidWorkspaceRoot(raw, env)) continue;
    const norm = normalizeRepoRoot(raw);
    if (!isInvalidWorkspaceRoot(norm, env)) return norm;
  }
  return null;
}

function readTopLevelTree(repoRoot: string, maxEntries = 24): string {
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(repoRoot, { withFileTypes: true });
  } catch {
    return '';
  }
  const dirs: string[] = [];
  const files: string[] = [];
  for (const e of ents) {
    if (e.name.startsWith('.env') && e.name !== '.env.example' && e.name !== '.env.sample' && e.name !== '.env.template') {
      continue;
    }
    if (e.isDirectory()) {
      if (
        TREE_SKIP_DIRS.has(e.name) ||
        /\.(?:archive|bak|backup|old|egg-info)$/i.test(e.name) ||
        /^(?:cmake-)?build-[a-z0-9._-]+$/i.test(e.name)
      ) continue;
      dirs.push(`${e.name}/`);
    } else if (e.isFile()) {
      if (TREE_SKIP_FILES.has(e.name) || TREE_SKIP_FILE_RE.test(e.name) || TREE_SKIP_EXT_RE.test(e.name)) continue;
      files.push(e.name);
    }
  }
  dirs.sort((a, b) => a.localeCompare(b));
  files.sort((a, b) => a.localeCompare(b));
  const combined = [...dirs, ...files];
  if (combined.length === 0) return '';
  const shown = combined.slice(0, maxEntries);
  const extra = combined.length > maxEntries ? ` (+${combined.length - maxEntries})` : '';
  return `tree: ${shown.join(', ')}${extra}`;
}

function readHandoffCompactLine(repoRoot: string): string | null {
  const hp = path.join(repoRoot, '.besra', 'handoff.md');
  if (!fs.existsSync(hp)) return null;
  try {
    const raw = fs.readFileSync(hp, 'utf8');
    const pick = (label: string): string => {
      const m = new RegExp(`^-\\s*${label}:\\s*(.+)$`, 'mi').exec(raw);
      return m?.[1]?.trim() ?? '';
    };
    const goal = pick('Goal');
    const next = pick('Next');
    const parts = [goal ? `goal="${goal.slice(0, 80)}"` : '', next ? `next="${next.slice(0, 80)}"` : ''].filter(Boolean);
    return parts.length > 0 ? `handoff: ${parts.join(' | ')}` : null;
  } catch {
    return null;
  }
}

async function readExistingIndexSummary(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<{ summary: string; fileCount: number; docFiles: string[]; hubs: string[]; keyFiles: string[]; subprojects: SubprojectInfo[]; savedHead: string | null }> {
  const dbPath = getRepoDbPath(repoRoot, env);
  if (!fs.existsSync(dbPath)) {
    return { summary: 'not indexed (run besra init or arch_map)', fileCount: 0, docFiles: [], hubs: [], keyFiles: [], subprojects: [], savedHead: null };
  }
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      const files = (db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n?: number } | undefined)?.n ?? 0;
      const entities = (db.prepare('SELECT COUNT(DISTINCT norm_name) AS n FROM entities').get() as { n?: number } | undefined)?.n ?? 0;
      const headRow = db.prepare("SELECT value FROM meta WHERE key = 'git_head'").get() as { value?: string } | undefined;
      const savedHead = headRow?.value?.trim() || null;
      const subRow = db.prepare("SELECT value FROM meta WHERE key = 'subprojects_json'").get() as { value?: string } | undefined;
      let subprojects: SubprojectInfo[] = [];
      if (subRow?.value) {
        try { subprojects = JSON.parse(subRow.value) as SubprojectInfo[]; } catch { /* ignore */ }
      }
      const docRows = db
        .prepare("SELECT DISTINCT rel_path FROM files WHERE lang = 'markdown' ORDER BY (rel_path LIKE 'docs/%') DESC, rel_path ASC LIMIT 10")
        .all() as Array<{ rel_path: string }>;
      let hubRows = db
        .prepare(
          `SELECT f.rel_path, COUNT(DISTINCT e.from_file_id) AS fan_in
           FROM edges e JOIN files f ON f.id = e.to_file_id
           WHERE e.kind = 'imports' AND e.to_file_id IS NOT NULL AND e.from_file_id != e.to_file_id
             AND f.layer NOT IN ('test', 'doc')
           GROUP BY e.to_file_id
           HAVING fan_in >= 2
           ORDER BY fan_in DESC, f.rel_path ASC
           LIMIT 4`,
        )
        .all() as Array<{ rel_path: string; fan_in: number }>;
      if (hubRows.length === 0) {
        hubRows = db
          .prepare(
            `SELECT f.rel_path, COUNT(DISTINCT e.from_file_id) AS fan_in
             FROM edges e JOIN files f ON f.id = e.to_file_id
             WHERE e.to_file_id IS NOT NULL AND e.from_file_id != e.to_file_id
               AND f.layer NOT IN ('test', 'doc')
             GROUP BY e.to_file_id
             HAVING fan_in >= 2
             ORDER BY fan_in DESC, f.rel_path ASC
             LIMIT 4`,
          )
          .all() as Array<{ rel_path: string; fan_in: number }>;
      }
      const allDocs = docRows.map((r) => r.rel_path);
      const substantiveDocs = allDocs.filter((p) => !DOC_SKIP_RE.test(p));
      const nonReadme = allDocs.filter((p) => !/^readme\.md$/i.test(p));
      const docFiles = (substantiveDocs.length > 0 ? substantiveDocs : nonReadme.length > 0 ? nonReadme : allDocs).slice(0, 6);
      const hubs = hubRows.map((h) => formatHubLabel(h.rel_path, h.fan_in));
      let keyFiles: string[] = [];
      if (hubs.length === 0 && files > 0 && files <= 80) {
        const keyRows = db
          .prepare(
            `SELECT rel_path, loc FROM files
             WHERE layer NOT IN ('test', 'doc') AND lang != 'markdown'
             ORDER BY loc DESC, rel_path ASC
             LIMIT 6`,
          )
          .all() as Array<{ rel_path: string; loc: number }>;
        keyFiles = keyRows.map((r) => `${formatFileDisplayName(r.rel_path)} (${Number(r.loc)}L)`);
      }
      const summary = entities > 0 ? `${files} files, ${entities} entities indexed` : `${files} files indexed`;
      return { summary, fileCount: files, docFiles, hubs, keyFiles, subprojects, savedHead };
    } finally {
      db.close();
    }
  } catch {
    return { summary: 'index ready', fileCount: 0, docFiles: [], hubs: [], keyFiles: [], subprojects: [], savedHead: null };
  }
}

function isTempTestEnv(env: NodeJS.ProcessEnv): boolean {
  if (env.BESRA_DISABLE_SHADOW_SYNC === '1') return true;
  if (env.BESRA_HOME_OVERRIDE && /[\\/]besra-|[/\\]tmp[/\\]|[/\\]Temp[/\\]/i.test(env.BESRA_HOME_OVERRIDE)) return true;
  if (env.BESRA_DATA_DIR && /[\\/]besra-|[/\\]tmp[/\\]|[/\\]Temp[/\\]/i.test(env.BESRA_DATA_DIR)) return true;
  return false;
}

function maybeSpawnShadowSync(
  repoRoot: string,
  savedHead: string | null,
  env: NodeJS.ProcessEnv,
): void {
  try {
    if (!savedHead || isTempTestEnv(env)) return;
    const currentHead = readGitHeadShaFast(repoRoot);
    if (!currentHead || currentHead === savedHead) return;
    const dbPath = getRepoDbPath(repoRoot, env);
    const stampPath = `${dbPath}.shadow-sync.stamp`;
    try {
      const st = fs.statSync(stampPath);
      if (Date.now() - st.mtimeMs < 30_000) return;
    } catch {
      // no stamp yet
    }
    const entryScript = path.resolve(import.meta.dirname, '..', '..', 'bin', 'besra.js');
    if (!fs.existsSync(entryScript)) return;
    fs.mkdirSync(path.dirname(stampPath), { recursive: true });
    fs.writeFileSync(stampPath, String(Date.now()), 'utf8');
    const child = spawn(process.execPath, [entryScript, 'sync'], {
      cwd: repoRoot,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch {
    // never block or fail SessionStart hook
  }
}

function clampUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes - 3) {
    end -= 8;
  }
  return `${text.slice(0, Math.max(0, end)).trimEnd()}...`;
}

export async function buildTurnZeroSnapshot(
  workspaceRoot: string,
  opts?: { env?: NodeJS.ProcessEnv; maxBytes?: number; disableShadowSync?: boolean },
): Promise<string> {
  const env = opts?.env ?? process.env;
  const root = normalizeRepoRoot(workspaceRoot);
  const { summary: indexSummary, docFiles, hubs, keyFiles, subprojects, savedHead } = await readExistingIndexSummary(root, env);
  if (!opts?.disableShadowSync) {
    maybeSpawnShadowSync(root, savedHead, env);
  }
  const treeLine = readTopLevelTree(root, 22);
  const manifestLine = formatSessionManifestLine(extractRuntimeManifest(root));
  const handoffLine = readHandoffCompactLine(root);
  const effectiveSubs = subprojects.length > 0 ? subprojects : detectSubprojects(root);
  const nonRootSubs = effectiveSubs.filter(
    (s) => s.rootRel !== '.' && !/(?:^|\/)(?:target|build|cmake-build|dist|out)[-_]/i.test(s.rootRel),
  );
  const cwdHint = root.replaceAll('\\', '/');
  const headerLine = `[besra] ${cwdHint} | ${indexSummary}`;
  const mcpLine = `MCP: pass cwd="${cwdHint}"; start with arch_map({target,cwd}) before read_file.`;
  const pinnedTail = [handoffLine, mcpLine].filter((x): x is string => Boolean(x));
  const middleLines: string[] = [];
  if (treeLine) middleLines.push(treeLine);
  if (nonRootSubs.length > 0) {
    middleLines.push(`subprojects: ${nonRootSubs.slice(0, 5).map((s) => `${s.rootRel}(${s.kind})`).join(', ')}`);
  }
  if (hubs.length > 0) middleLines.push(`hubs: ${hubs.slice(0, 4).join(', ')}`);
  else if (keyFiles.length > 0) {
    middleLines.push(`key-files: ${keyFiles.slice(0, 6).join(', ')}`);
  }
  if (docFiles.length > 0) middleLines.push(`docs: ${docFiles.slice(0, 6).join(', ')}`);
  if (manifestLine) middleLines.push(manifestLine);

  // Pin header + handoff + MCP footer so clamping NEVER truncates critical instructions.
  const budget = opts?.maxBytes ?? MAX_SNAPSHOT_BYTES;
  const full = [headerLine, ...middleLines, ...pinnedTail].join('\n');
  if (Buffer.byteLength(full, 'utf8') <= budget) return full;

  const pinnedBytes =
    Buffer.byteLength(headerLine, 'utf8') +
    pinnedTail.reduce((sum, l) => sum + 1 + Buffer.byteLength(l, 'utf8'), 0);
  const middleBudget = Math.max(0, budget - pinnedBytes - 1);
  const keptMiddle: string[] = [];
  let used = 0;
  for (const ml of middleLines) {
    const need = (keptMiddle.length > 0 ? 1 : 0) + Buffer.byteLength(ml, 'utf8');
    if (used + need <= middleBudget) {
      keptMiddle.push(ml);
      used += need;
    } else if (middleBudget - used >= 48) {
      const prefixSep = keptMiddle.length > 0 ? 1 : 0;
      keptMiddle.push(clampUtf8(ml, middleBudget - used - prefixSep));
      break;
    }
  }
  return clampUtf8([headerLine, ...keptMiddle, ...pinnedTail].join('\n'), budget);
}

export function formatSessionStartEnvelope(snapshot: string, format: SessionStartFormat): string {
  if (format === 'claude') {
    return `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: snapshot,
      },
    })}\n`;
  }
  return `${JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: snapshot,
        },
      },
    ],
  })}\n`;
}

function readHookStdin(timeoutMs = 1000): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', finish);
      process.stdin.off('close', finish);
      process.stdin.off('error', finish);
      process.stdin.on('error', () => {});
      process.stdin.pause();
      if (typeof (process.stdin as { unref?: () => void }).unref === 'function') {
        (process.stdin as { unref: () => void }).unref();
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      const rem = MAX_STDIN_BYTES - totalBytes;
      if (rem <= 0) {
        finish();
        return;
      }
      const slice = buf.length > rem ? buf.subarray(0, rem) : buf;
      chunks.push(slice);
      totalBytes += slice.length;
      if (buf.length > rem) {
        finish();
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text.startsWith('{') && text.endsWith('}')) {
        try {
          const parsed = JSON.parse(text) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) finish();
        } catch {
          // Wait for remaining chunks
        }
      }
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on('data', onData);
    process.stdin.on('end', finish);
    process.stdin.on('close', finish);
    process.stdin.on('error', finish);
  });
}

export async function runSessionStartFromPayload(
  payload: SessionStartPayload,
  opts?: { format?: SessionStartFormat; env?: NodeJS.ProcessEnv },
): Promise<string> {
  if (isSubagentPayload(payload)) return '{}\n';
  const env = opts?.env ?? process.env;
  const workspaceRoot = resolvePayloadWorkspace(payload, env);
  if (!workspaceRoot) return '{}\n';
  const inferredFormat: SessionStartFormat =
    opts?.format ??
    (typeof payload.hook_event_name === 'string' && !payload.workspacePaths ? 'claude' : 'antigravity');
  if (isBesraMcpDisabledForClient(inferredFormat, workspaceRoot, env)) return '{}\n';
  const snapshot = await buildTurnZeroSnapshot(workspaceRoot, { env });
  if (!snapshot) return '{}\n';
  return formatSessionStartEnvelope(snapshot, inferredFormat);
}

export async function runSessionStartHook(opts?: { format?: SessionStartFormat; env?: NodeJS.ProcessEnv }): Promise<void> {
  const writeAndExit = (out: string): void => {
    let exited = false;
    const done = (): void => {
      if (exited) return;
      exited = true;
      process.exit(0);
    };
    const failsafe = setTimeout(done, 150);
    failsafe.unref();
    process.stdout.on('error', done);
    try {
      process.stdout.write(out, done);
    } catch {
      done();
    }
  };

  try {
    const raw = (await readHookStdin()).trim();
    if (!raw) {
      writeAndExit('{}\n');
      return;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      writeAndExit('{}\n');
      return;
    }
    const out = await runSessionStartFromPayload(parsed as SessionStartPayload, opts);
    writeAndExit(out);
  } catch {
    writeAndExit('{}\n');
  }
}
