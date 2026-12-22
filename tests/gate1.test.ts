import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import { closeAllStores, openRepoStore } from '../src/adapters/sqlite-store.js';
import {
  APPLY_EDITS_MAX_BYTES,
  ARCH_MAP_DEFAULT_BYTES,
  ARCH_MAP_HARD_MAX_BYTES,
  estimateTokens,
  RESIDENT_MAX_TOKENS,
  TOOL_HARD_MAX_BYTES,
  utf8Bytes,
} from '../src/core/budget.js';
import { invalidateSyncCache } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';
import { runApplyEditsTool, undoPatch } from '../src/tools/apply-edits.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { runChecksTool } from '../src/tools/run-checks.js';
import { runReadSlicesTool } from '../src/tools/read-slices.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const FIXTURE_TS = path.join(REPO_ROOT, 'fixtures', 'mini-crm', 'ts');
const CLI_ENTRY = path.join(REPO_ROOT, 'dist', 'bin', 'besra.js');

const tempDirs: string[] = [];

function makeTempEnv(): { env: NodeJS.ProcessEnv; dataDir: string; workDir: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'besra-g1-'));
  tempDirs.push(base);
  const dataDir = path.join(base, 'data');
  const workDir = path.join(base, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  return { env: { ...process.env, BESRA_DATA_DIR: dataDir }, dataDir, workDir };
}

function copyDir(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

afterEach(() => {
  closeAllStores();
  invalidateSyncCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Gate 1 — Lazy sync & uncommitted edit freshness (< 100 ms)', () => {
  it('reflects an uncommitted TS edit in arch_map in < 100 ms', async () => {
    const { env, workDir } = makeTempEnv();
    copyDir(FIXTURE_TS, workDir);

    const initial = await runArchMapTool({ mode: 'compact', cwd: workDir }, { env });
    assert.equal(initial.isError, false);
    assert.ok(initial.text.includes('Besra Map'));

    // Modify TS file without committing
    const routesFile = path.join(workDir, 'src', 'routes', 'deals.ts');
    const orig = fs.readFileSync(routesFile, 'utf8');
    fs.writeFileSync(
      routesFile,
      `${orig}\nexport function archiveExpiredDeals(count: number): number {\n  return count;\n}\n`,
      'utf8',
    );

    const t0 = performance.now();
    const updated = await runArchMapTool({ mode: 'flow', target: 'archiveExpiredDeals', cwd: workDir }, { env });
    const elapsedMs = performance.now() - t0;

    assert.equal(updated.isError, false);
    assert.ok(updated.text.includes('archiveExpiredDeals'), `Expected new symbol in flow card:\n${updated.text}`);
    assert.ok(elapsedMs < 100, `Expected uncommitted sync + query < 100 ms, got ${elapsedMs.toFixed(1)} ms`);
  });
});

describe('Gate 1 — Atomic apply_edits rollback & besra undo', () => {
  it('leaves all 3 files untouched when 1 hunk fails in a batch', async () => {
    const { env, workDir } = makeTempEnv();
    const f1 = path.join(workDir, 'a.ts');
    const f2 = path.join(workDir, 'b.ts');
    const f3 = path.join(workDir, 'c.ts');
    fs.writeFileSync(f1, 'export const A = 1;\n', 'utf8');
    fs.writeFileSync(f2, 'export const B = 2;\n', 'utf8');
    fs.writeFileSync(f3, 'export const C = 3;\n', 'utf8');

    const res = await runApplyEditsTool(
      {
        cwd: workDir,
        edits: [
          { path: 'a.ts', hunks: [{ target: 'A = 1', replacement: 'A = 10' }] },
          { path: 'b.ts', hunks: [{ target: 'B = 999_MISSING', replacement: 'B = 20' }] },
          { path: 'c.ts', hunks: [{ target: 'C = 3', replacement: 'C = 30' }] },
        ],
      },
      { env },
    );

    assert.equal(res.isError, true);
    assert.equal(fs.readFileSync(f1, 'utf8'), 'export const A = 1;\n');
    assert.equal(fs.readFileSync(f2, 'utf8'), 'export const B = 2;\n');
    assert.equal(fs.readFileSync(f3, 'utf8'), 'export const C = 3;\n');
  });

  it('writes undo patch, syncs SQLite immediately, and restores cleanly via undoPatch & CLI', async () => {
    const { env, dataDir, workDir } = makeTempEnv();
    const f1 = path.join(workDir, 'a.ts');
    const f2 = path.join(workDir, 'b.ts');
    const f3 = path.join(workDir, 'c.ts');
    fs.writeFileSync(f1, 'export function alpha(): number { return 1; }\n', 'utf8');
    fs.writeFileSync(f2, 'export function beta(): number { return 2; }\n', 'utf8');
    fs.writeFileSync(f3, 'export function gamma(): number { return 3; }\n', 'utf8');

    // Warm index
    await runArchMapTool({ mode: 'compact', cwd: workDir }, { env });

    const editRes = await runApplyEditsTool(
      {
        cwd: workDir,
        edits: [
          { path: 'a.ts', hunks: [{ target: 'alpha', replacement: 'alphaRenamed' }] },
          { path: 'b.ts', hunks: [{ target: 'beta', replacement: 'betaRenamed' }] },
          { path: 'c.ts', hunks: [{ target: 'gamma', replacement: 'gammaRenamed' }] },
        ],
      },
      { env },
    );

    assert.equal(editRes.isError, false, editRes.text);
    assert.ok(editRes.undoId, 'Expected undoId to be returned');
    assert.ok(utf8Bytes(editRes.text) <= APPLY_EDITS_MAX_BYTES);
    assert.ok(fs.existsSync(path.join(dataDir, 'undo', `${editRes.undoId}.patch`)));

    // Immediately visible in arch_map (write-through sync)
    const afterMap = await runArchMapTool({ mode: 'flow', target: 'alphaRenamed', cwd: workDir }, { env });
    assert.ok(afterMap.text.includes('alphaRenamed'));

    // Restore via CLI `besra undo <id>`
    closeAllStores();
    const out = execFileSync(
      process.execPath,
      ['--no-warnings=ExperimentalWarning', CLI_ENTRY, 'undo', editRes.undoId!],
      { env, encoding: 'utf8' },
    );
    assert.ok(out.includes('Restored 3 file(s)'));
    assert.equal(fs.readFileSync(f1, 'utf8'), 'export function alpha(): number { return 1; }\n');
    assert.equal(fs.readFileSync(f2, 'utf8'), 'export function beta(): number { return 2; }\n');
    assert.equal(fs.readFileSync(f3, 'utf8'), 'export function gamma(): number { return 3; }\n');

    // Also verify programmatic undoPatch removes newly created file
    const createRes = await runApplyEditsTool(
      { cwd: workDir, edits: [{ path: 'temp_new.ts', create: 'export const X = 1;\n' }] },
      { env },
    );
    assert.equal(createRes.isError, false);
    assert.equal(fs.existsSync(path.join(workDir, 'temp_new.ts')), true);
    const undone = await undoPatch(createRes.undoId!, { env });
    assert.deepEqual(undone.deleted, ['temp_new.ts']);
    assert.equal(fs.existsSync(path.join(workDir, 'temp_new.ts')), false);
  });
});

describe('Gate 1 — Hard byte budgets, metadata-only SQLite & resident token budget', () => {
  it('enforces arch_map <= 3.0 KB default / <= 4.5 KB max and tool caps <= 8.8 KB', async () => {
    const { env, workDir } = makeTempEnv();
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(
        path.join(workDir, `mod_${String(i).padStart(2, '0')}.ts`),
        `export interface Model${i} { id: number; name: string; value_${i}: string; }\nexport function computeMetric${i}(x: number): number { return x + ${i}; }\n`,
        'utf8',
      );
    }

    const defaultCard = await runArchMapTool({ mode: 'area', target: 'mod_', cwd: workDir }, { env });
    assert.ok(utf8Bytes(defaultCard.text) <= ARCH_MAP_DEFAULT_BYTES, `Got ${utf8Bytes(defaultCard.text)} B`);

    const largeCard = await runArchMapTool({ mode: 'area', target: 'mod_', cwd: workDir, maxBytes: 99_999 }, { env });
    assert.ok(utf8Bytes(largeCard.text) <= ARCH_MAP_HARD_MAX_BYTES, `Got ${utf8Bytes(largeCard.text)} B`);

    const searchRes = await runBatchSearchTool(
      { cwd: workDir, queries: [{ type: 'text', pattern: 'computeMetric' }] },
      { defaultCwd: workDir },
    );
    assert.ok(utf8Bytes(searchRes.text) <= TOOL_HARD_MAX_BYTES);

    const sliceRes = await runReadSlicesTool(
      { cwd: workDir, lineRanges: ['mod_00.ts:1-2', 'mod_01.ts:1-2'] },
      { defaultCwd: workDir },
    );
    assert.ok(utf8Bytes(sliceRes.text) <= TOOL_HARD_MAX_BYTES);

    const checkRes = await runChecksTool(
      { cwd: workDir, archCheck: { scope: 'all' } },
      { defaultCwd: workDir, env },
    );
    assert.ok(utf8Bytes(checkRes.text) <= TOOL_HARD_MAX_BYTES);

    // Ensure SQLite stores metadata only (no source body columns)
    const store = openRepoStore(workDir, { env });
    const tables = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    for (const t of tables) {
      if (t.name.includes('_fts')) continue;
      const cols = store.db.prepare(`PRAGMA table_info(${t.name})`).all() as Array<{ name: string }>;
      for (const c of cols) {
        assert.ok(
          !['source', 'body', 'content', 'raw_source', 'source_code'].includes(c.name.toLowerCase()),
          `Forbidden raw source column ${t.name}.${c.name}`,
        );
      }
    }
  });

  it('keeps resident MCP schemas + AGENTS.md + SessionStart snapshot <= 2,800 tokens', () => {
    const schemasJson = JSON.stringify(getBesraToolDefinitions());
    const agentsMd = loadAgentsTemplate();
    const snapshot = buildSessionStartSnapshot(path.join(REPO_ROOT, 'fixtures', 'mini-crm'));
    const totalTokens = estimateTokens(`${schemasJson}\n${agentsMd}\n${snapshot}`);
    assert.ok(totalTokens <= RESIDENT_MAX_TOKENS, `Resident budget exceeded: ${totalTokens} > ${RESIDENT_MAX_TOKENS}`);
  });
});

describe('Gate 1 — Stdio MCP server round-trip, --readonly & clean stderr', () => {
  async function runMcpSession(args: string[], env: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--no-warnings=ExperimentalWarning', CLI_ENTRY, ...args],
        { env, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (d: string) => {
        stdout += d;
      });
      child.stderr.on('data', (d: string) => {
        stderr += d;
      });
      child.on('error', reject);
      child.on('close', () => resolve({ stdout, stderr }));

      const msgs = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'gate1', version: '1.0' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'arch_map', arguments: { mode: 'compact', cwd: FIXTURE_TS } } },
      ];
      for (const m of msgs) {
        child.stdin.write(`${JSON.stringify(m)}\n`);
      }
      setTimeout(() => child.stdin.end(), 150);
    });
  }

  it('serves 5 tools over stdio with empty stderr', async () => {
    const { env } = makeTempEnv();
    const { stdout, stderr } = await runMcpSession(['serve', '--cwd', FIXTURE_TS], env);
    assert.equal(stderr.trim(), '', `Expected clean stderr, got: ${stderr}`);

    const lines = stdout
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => JSON.parse(l) as { id?: number; result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }> } });

    const listResp = lines.find((l) => l.id === 2);
    assert.ok(listResp?.result?.tools);
    assert.deepEqual(
      listResp.result.tools.map((t) => t.name),
      ['arch_map', 'batch_search', 'read_slices', 'apply_edits', 'run_checks'],
    );

    const callResp = lines.find((l) => l.id === 3);
    assert.ok(callResp?.result?.content?.[0]?.text.includes('Besra Map'));
  });

  it('omits apply_edits when launched with --readonly', async () => {
    const { env } = makeTempEnv();
    const { stdout, stderr } = await runMcpSession(['serve', '--readonly', '--cwd', FIXTURE_TS], env);
    assert.equal(stderr.trim(), '', `Expected clean stderr, got: ${stderr}`);

    const lines = stdout
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => JSON.parse(l) as { id?: number; result?: { tools?: Array<{ name: string }> } });
    const listResp = lines.find((l) => l.id === 2);
    assert.deepEqual(
      listResp?.result?.tools?.map((t) => t.name),
      ['arch_map', 'batch_search', 'read_slices', 'run_checks'],
    );
  });
});
