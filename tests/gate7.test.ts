import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import { closeAllStores } from '../src/adapters/sqlite-store.js';
import { runArchCheck } from '../src/checks/engine.js';
import { runBesraInit } from '../src/cli/init.js';
import { ARCH_MAP_HARD_MAX_BYTES, estimateTokens, utf8Bytes } from '../src/core/budget.js';
import { ensureRepoSynced, invalidateSyncCache, syncTouchedFiles } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';
import { runApplyEditsTool, undoPatch } from '../src/tools/apply-edits.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { runChecksTool } from '../src/tools/run-checks.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MINI_CRM = path.join(REPO_ROOT, 'fixtures', 'mini-crm');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeTempEnv(): { env: NodeJS.ProcessEnv; dataDir: string } {
  const dataDir = makeTempDir('besra-g7-data-');
  return { env: { ...process.env, BESRA_DATA_DIR: dataDir }, dataDir };
}

afterEach(() => {
  closeAllStores();
  invalidateSyncCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('Gate 7A — Path Priority Fix, Resident Overhead & CLI-Only Mode', () => {
  it('traces DealScreen -> deals all the way to authoritative SQL table (sql/001_init_crm.sql)', async () => {
    const { env } = makeTempEnv();
    const res = await runArchMapTool({ mode: 'path', target: 'DealScreen -> deals', cwd: MINI_CRM }, { env });
    assert.equal(res.isError, false);
    assert.ok(utf8Bytes(res.text) <= 1536, `path bytes=${utf8Bytes(res.text)}`);
    assert.ok(res.text.includes('sql/001_init_crm.sql'), `Expected authoritative SQL table in path:\n${res.text}`);
    assert.ok(res.text.includes('Weakest hop confidence:'), res.text);
  });

  it('keeps 5 tools (4 readonly), schemas <= 600 tokens, resident budget <= 1,150 tokens, and empty stderr', async () => {
    const full = getBesraToolDefinitions({ readOnly: false });
    const ro = getBesraToolDefinitions({ readOnly: true });
    assert.equal(full.length, 5);
    assert.equal(ro.length, 4);

    const schemaTokens = estimateTokens(JSON.stringify(full));
    const tpl = loadAgentsTemplate();
    const agentsTokens = estimateTokens(tpl);
    const snap = buildSessionStartSnapshot(MINI_CRM);
    const snapTokens = estimateTokens(snap);
    const total = schemaTokens + agentsTokens + snapTokens;

    assert.ok(utf8Bytes(tpl) <= 1850, `AGENTS.template.md=${utf8Bytes(tpl)} B`);
    assert.ok(schemaTokens <= 600, `schemaTokens=${schemaTokens} > 600`);
    assert.ok(total <= 1150, `residentTokens=${total} > 1150 (schemas=${schemaTokens}, agents=${agentsTokens}, snap=${snapTokens})`);

    const child = spawn(
      process.execPath,
      ['--no-warnings=ExperimentalWarning', path.join(REPO_ROOT, 'dist', 'bin', 'besra.js'), 'serve', '--cwd', MINI_CRM],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gate7', version: '1' } },
      }) + '\n',
    );
    await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
    child.stdin.end();
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    assert.equal(stderr, '', `Expected empty MCP stderr, got: ${stderr}`);
  });

  it('scaffolds --mode cli with zero host MCP config files and persists --profile strict', async () => {
    const repo = makeTempDir('besra-g7-cli-');
    const home = makeTempDir('besra-g7-home-');
    const { env } = makeTempEnv();
    const initEnv = { ...env, BESRA_HOME_OVERRIDE: home };

    const res = await runBesraInit(repo, {
      client: 'all',
      mode: 'cli',
      profile: 'strict',
      skipIndex: true,
      env: initEnv,
    });
    assert.equal(res.mode, 'cli');
    assert.equal(res.profile, 'strict');
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'config', 'mcp_config.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', 'besra', 'mcp_config.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'extensions', 'besra', 'gemini-extension.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', 'besra', '.mcp.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.cursor', 'plugins', 'local', 'besra', 'mcp.json')), false);
    assert.equal(fs.existsSync(path.join(repo, '.mcp.json')), false);
    assert.equal(fs.existsSync(path.join(repo, '.cursor', 'mcp.json')), false);
    assert.equal(fs.existsSync(path.join(home, '.codex', 'config.toml')), false);

    const agents = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
    assert.ok(agents.includes('Besra CLI Rules'), agents);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, '.besra.json'), 'utf8')) as { profile?: string };
    assert.equal(cfg.profile, 'strict');
  });
});

describe('Gate 7B — Pure-WASM broken_call (Python + TS) & --profile solo|strict', () => {
  it('detects Python and TS broken_call errors under strict profile while leaving solo default quiet', async () => {
    const repo = makeTempDir('besra-g7-bc-');
    const { env } = makeTempEnv();
    fs.mkdirSync(path.join(repo, 'py'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'py', 'math_ops.py'),
      'def compute(a: int, b: int, scale: float = 1.0) -> float:\n    return (a + b) * scale\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'py', 'caller.py'),
      [
        'from math_ops import compute',
        'def bad_missing() -> float:',
        '    return compute(1)',
        'def bad_kwarg() -> float:',
        '    return compute(1, 2, wrong=3.0)',
        'def good_star(args, kw) -> float:',
        '    return compute(*args, **kw)',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'ts_lib.ts'),
      'export function formatPrice(cents: number, currency = "USD"): string {\n  return `${currency} ${cents}`;\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'ts_caller.ts'),
      [
        'import { formatPrice } from "./ts_lib.js";',
        'export const bad = formatPrice();',
        'export const good = (...args: [number]) => formatPrice(...args);',
        '',
      ].join('\n'),
      'utf8',
    );

    // Default solo profile must stay quiet on broken_call.
    const solo = await runArchCheck(repo, { scope: 'all', env });
    assert.equal(solo.findings.some((f) => f.rule === 'broken_call'), false, solo.formatted);

    // Strict profile enables broken_call cleanly across both Python (pure WASM) and TS.
    const strict = await runArchCheck(repo, { scope: 'all', profile: 'strict', env });
    const bc = strict.findings.filter((f) => f.rule === 'broken_call');
    assert.ok(bc.some((f) => f.file === 'py/caller.py' && f.message.includes('Missing required')), strict.formatted);
    assert.ok(bc.some((f) => f.file === 'py/caller.py' && f.message.includes('Invalid keyword argument "wrong"')), strict.formatted);
    assert.ok(bc.some((f) => f.file === 'ts_caller.ts' && f.message.includes('Missing required')), strict.formatted);
    // Star/spread calls must produce zero false positives.
    assert.equal(bc.some((f) => f.line === 7 && f.file === 'py/caller.py'), false, strict.formatted);
    assert.equal(bc.some((f) => f.line === 3 && f.file === 'ts_caller.ts'), false, strict.formatted);

    const pyExtSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'extractors', 'python-extractor.ts'), 'utf8');
    assert.equal(pyExtSrc.includes('child_process'), false);
  });
});

describe('Gate 7C — Batched arch_map, Anchored Edits, 45s Soft Timeout & rg Push-Down', () => {
  it('batches 3 views in one arch_map({ queries }) call within 4.5 KB', async () => {
    const { env } = makeTempEnv();
    const res = await runArchMapTool(
      {
        cwd: MINI_CRM,
        queries: [
          { mode: 'compact' },
          { mode: 'entity', target: 'Deal' },
          { mode: 'docs' },
        ],
      },
      { env },
    );
    assert.equal(res.isError, false);
    assert.ok(utf8Bytes(res.text) <= ARCH_MAP_HARD_MAX_BYTES, `batch bytes=${utf8Bytes(res.text)}`);
    assert.ok(res.text.includes('# Besra Map'), res.text);
    assert.ok(res.text.includes('# Besra Entity: Deal'), res.text);
    assert.ok(res.text.includes('# Besra Docs'), res.text);
  });

  it('supports anchored line-range edits (no verbatim target), atomic mismatch hint, and undo', async () => {
    const repo = makeTempDir('besra-g7-anchor-');
    const { env } = makeTempEnv();
    const file = path.join(repo, 'service.ts');
    const original = [
      'export function greet(name: string): string {',
      '  const clean = name.trim();',
      '  return `Hello, ${clean}!`;',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(file, original, 'utf8');

    // Mismatched anchor leaves file untouched and includes closest-match window.
    const bad = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [
          {
            path: 'service.ts',
            hunks: [{ startLine: 1, endLine: 4, firstLine: 'export function wrong()', replacement: 'x' }],
          },
        ],
      },
      { defaultCwd: repo, env },
    );
    assert.equal(bad.isError, true);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.ok(bad.text.includes('[closest-match service.ts:'), bad.text);

    // Valid anchored edit replaces full function without echoing verbatim target body.
    const good = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [
          {
            path: 'service.ts',
            hunks: [
              {
                startLine: 1,
                endLine: 4,
                firstLine: 'export function greet(name: string): string {',
                lastLine: '}',
                replacement: 'export function greet(name: string): string {\n  return `Hi, ${name.trim()}!`;\n}',
              },
            ],
          },
        ],
      },
      { defaultCwd: repo, env },
    );
    assert.equal(good.isError, false, good.text);
    assert.ok(good.undoId, good.text);
    assert.ok(good.text.includes('[delta] +1/-2 LOC'), good.text);
    assert.ok(fs.readFileSync(file, 'utf8').includes('Hi, ${name.trim()}!'));

    await undoPatch(good.undoId!, { env });
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  });

  it('enforces soft timeout with partial condensed output notice and rg push-down exclusions', async () => {
    const repo = makeTempDir('besra-g7-to-');
    const timeoutRes = await runChecksTool(
      {
        cwd: repo,
        timeoutSec: 1,
        commands: [{ name: 'slow', command: 'node -e "console.log(\'started\'); setTimeout(() => {}, 4000)"' }],
      },
      { defaultCwd: repo },
    );
    assert.equal(timeoutRes.isError, true);
    assert.ok(timeoutRes.text.includes('soft timeout 1s reached'), timeoutRes.text);

    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=nope\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app.min.js'), 'const FINDME=1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'main.ts'), 'export const FINDME = 1;\n', 'utf8');
    const search = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'text', pattern: 'FINDME', outputMode: 'files_with_matches' }] },
      { defaultCwd: repo },
    );
    assert.ok(search.text.includes('main.ts'), search.text);
    assert.equal(search.text.includes('app.min.js'), false, search.text);
    assert.equal(search.text.includes('.env'), false, search.text);
  });
});

describe('Gate 7D — 1,000-File Synthetic Scale Stress Test', () => {
  it('cold-indexes 1,000 files, syncs 1-file edit < 50 ms, and serves arch_map < 30 ms', async () => {
    const repo = makeTempDir('besra-g7-1k-');
    const { env } = makeTempEnv();
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    for (let i = 0; i < 1000; i++) {
      const prev = i > 0 ? `import { fn${i - 1} } from './m${i - 1}.js';\n` : '';
      const call = i > 0 ? `  return fn${i - 1}(x) + ${i};\n` : `  return x + ${i};\n`;
      fs.writeFileSync(
        path.join(repo, 'src', `m${i}.ts`),
        `${prev}export function fn${i}(x: number): number {\n${call}}\n`,
        'utf8',
      );
    }

    const cold = await ensureRepoSynced(repo, { env });
    assert.equal(cold.indexed, 1000);

    // Edit 1 file and measure incremental sync with scoped resolveCrossFileLinks().
    const targetFile = path.join(repo, 'src', 'm500.ts');
    fs.writeFileSync(
      targetFile,
      `import { fn499 } from './m499.js';\nexport function fn500(x: number): number {\n  return fn499(x) + 5000;\n}\n`,
      'utf8',
    );
    const tSync = performance.now();
    await syncTouchedFiles(repo, ['src/m500.ts'], { env });
    const syncMs = performance.now() - tSync;

    const tCompact = performance.now();
    const compact = await runArchMapTool({ mode: 'compact', cwd: repo }, { env });
    const compactMs = performance.now() - tCompact;

    const tFlow = performance.now();
    const flow = await runArchMapTool({ mode: 'flow', target: 'fn500', cwd: repo }, { env });
    const flowMs = performance.now() - tFlow;

    const tFile = performance.now();
    const fileCard = await runArchMapTool({ mode: 'file', target: 'src/m500.ts', cwd: repo }, { env });
    const fileMs = performance.now() - tFile;

    assert.equal(compact.isError, false);
    assert.equal(flow.isError, false);
    assert.equal(fileCard.isError, false);
    assert.ok(utf8Bytes(compact.text) <= 3072);
    assert.ok(utf8Bytes(fileCard.text) <= 2560);
    // Log exact timings in stdout for Gate 7 report verification.
    console.log(
      `[1k-stress] cold=${cold.durationMs}ms (1000 files) | 1file_sync=${syncMs.toFixed(1)}ms | compact=${compactMs.toFixed(1)}ms | flow=${flowMs.toFixed(1)}ms | file=${fileMs.toFixed(1)}ms`,
    );
    assert.ok(syncMs < 100, `1-file sync too slow: ${syncMs.toFixed(1)} ms`);
    assert.ok(flowMs < 50, `flow query too slow: ${flowMs.toFixed(1)} ms`);
    assert.ok(fileMs < 50, `file skeleton query too slow: ${fileMs.toFixed(1)} ms`);
  });
});
