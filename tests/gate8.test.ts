import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import { closeAllStores } from '../src/adapters/sqlite-store.js';
import { runArchCheck } from '../src/checks/engine.js';
import { runBesraDecide } from '../src/cli/decide.js';
import { evaluatePreToolGuard, runPostEditGuard } from '../src/cli/guard.js';
import { runBesraInit } from '../src/cli/init.js';
import { estimateTokens, utf8Bytes } from '../src/core/budget.js';
import { ensureRepoSynced, invalidateSyncCache, syncTouchedFiles } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { resetReadSlicesSessionCache, runReadSlicesTool } from '../src/tools/read-slices.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MINI_CRM = path.join(REPO_ROOT, 'fixtures', 'mini-crm');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeTempEnv(): { env: NodeJS.ProcessEnv; dataDir: string } {
  const dataDir = makeTempDir('besra-g8-data-');
  return { env: { ...process.env, BESRA_DATA_DIR: dataDir }, dataDir };
}

afterEach(() => {
  closeAllStores();
  invalidateSyncCache();
  resetReadSlicesSessionCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Gate 8A — Tectum Parity (Near-Clones, Barrel broken_call, Hygiene, Dead Exports, Guards)', () => {
  it('catches fuzzy k-shingle near-clones (with added statements & renamed vars)', async () => {
    const repo = makeTempDir('besra-g8-fuzzy-');
    const { env } = makeTempEnv();
    fs.writeFileSync(
      path.join(repo, 'pricing_a.ts'),
      [
        'export function computeOrderTotal(items: number[], taxRate: number, discount: number): number {',
        '  let subtotal = 0;',
        '  for (const price of items) {',
        '    if (price <= 0) {',
        '      continue;',
        '    }',
        '    subtotal += price;',
        '  }',
        '  const discounted = subtotal - discount;',
        '  if (discounted < 0) {',
        '    return 0;',
        '  }',
        '  const tax = discounted * taxRate;',
        '  const total = discounted + tax;',
        '  return Math.round(total * 100) / 100;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'pricing_b.ts'),
      [
        'export function calcInvoiceSum(amounts: number[], rate: number, rebate: number): number {',
        '  let acc = 0;',
        '  for (const amt of amounts) {',
        '    if (amt <= 0) {',
        '      continue;',
        '    }',
        '    acc += amt;',
        '  }',
        '  const net = acc - rebate;',
        '  if (net < 0) {',
        '    return 0;',
        '  }',
        '  const duty = net * rate;',
        '  const grand = net + duty;',
        '  const rounded = Math.round(grand * 100) / 100;',
        '  return rounded;',
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const check = await runArchCheck(repo, { scope: 'all', env });
    assert.ok(
      check.findings.some((f) => f.rule === 'function_clone' && f.message.includes('similar')),
      `Expected fuzzy near-clone finding:\n${check.formatted}`,
    );
  });

  it('resolves barrel re-exports in broken_call (TS index.ts & Python __init__.py) and flags dead_export', async () => {
    const repo = makeTempDir('besra-g8-barrel-');
    const { env } = makeTempEnv();

    fs.mkdirSync(path.join(repo, 'lib'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'lib', 'impl.ts'),
      'export function chargeCard(cents: number, token: string): boolean {\n  return cents > 0 && token.length > 0;\n}\nexport function unusedOrphanHelper(): number { return 42; }\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'lib', 'index.ts'), "export * from './impl.js';\n", 'utf8');
    fs.writeFileSync(
      path.join(repo, 'app.ts'),
      "import { chargeCard } from './lib/index.js';\nexport const ok = chargeCard(100);\n",
      'utf8',
    );

    fs.mkdirSync(path.join(repo, 'pypkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'pypkg', 'worker.py'), 'def send_mail(to: str, subject: str) -> bool:\n    return True\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'pypkg', '__init__.py'), 'from .worker import send_mail\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'py_caller.py'),
      'from pypkg import send_mail\ndef run() -> bool:\n    return send_mail("a@b.com")\n',
      'utf8',
    );

    const strict = await runArchCheck(repo, { scope: 'all', profile: 'strict', env });
    const bc = strict.findings.filter((f) => f.rule === 'broken_call');
    assert.ok(bc.some((f) => f.file === 'app.ts' && f.message.includes('token')), strict.formatted);
    assert.ok(bc.some((f) => f.file === 'py_caller.py' && f.message.includes('subject')), strict.formatted);
    assert.ok(
      strict.findings.some((f) => f.rule === 'dead_export' && f.message.includes('unusedOrphanHelper')),
      strict.formatted,
    );

    // Scoped check on the implementation file behind the barrel must still catch the caller's broken_call.
    const scopedBarrel = await runArchCheck(repo, {
      scope: 'changed',
      changedFiles: ['lib/impl.ts'],
      profile: 'strict',
      env,
    });
    assert.ok(
      scopedBarrel.findings.some((f) => f.rule === 'broken_call' && f.file === 'app.ts' && f.message.includes('token')),
      scopedBarrel.formatted,
    );
  });

  it('catches swallowed_error (TS & Python) and duplicate_constant while respecting besra-ignore', async () => {
    const repo = makeTempDir('besra-g8-hygiene-');
    const { env } = makeTempEnv();

    fs.writeFileSync(
      path.join(repo, 'cfg_a.ts'),
      'export const MAX_RETRIES = 3;\nexport function f() { try { return 1; } catch (e) {} }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'cfg_b.ts'),
      'export const MAX_RETRIES = 5;\nexport function g() { try { return 1; } catch (e) { // intentional fallback\n} }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'bad.py'),
      'def safe():\n    try:\n        return 1\n    except Exception:\n        pass\n',
      'utf8',
    );

    // Default solo profile keeps heuristic swallowed_error & duplicate_constant silent.
    const soloCheck = await runArchCheck(repo, { scope: 'all', env });
    assert.equal(soloCheck.findings.some((f) => f.rule === 'swallowed_error'), false, soloCheck.formatted);
    assert.equal(soloCheck.findings.some((f) => f.rule === 'duplicate_constant'), false, soloCheck.formatted);

    // Strict profile catches truly empty catch blocks & drifted constants while ignoring commented catch.
    const check = await runArchCheck(repo, { scope: 'all', profile: 'strict', env });
    const sw = check.findings.filter((f) => f.rule === 'swallowed_error');
    assert.ok(sw.some((f) => f.file === 'cfg_a.ts'), check.formatted);
    assert.equal(sw.some((f) => f.file === 'cfg_b.ts'), false, check.formatted);
    assert.ok(sw.some((f) => f.file === 'bad.py'), check.formatted);
    assert.ok(check.findings.some((f) => f.rule === 'duplicate_constant' && f.message.includes('MAX_RETRIES')), check.formatted);
  });

  it('enforces PreToolUse anti-cheat seatbelt, PostToolUse 1-line check, and --hooks init', async () => {
    const repo = makeTempDir('besra-g8-guard-');
    const { env } = makeTempEnv();
    fs.writeFileSync(
      path.join(repo, '.besra.json'),
      JSON.stringify({ profile: 'strict', ratchetMaxFindings: 2, optionalRules: ['layers'] }),
      'utf8',
    );

    assert.equal(
      evaluatePreToolGuard({ tool_name: 'read_file', tool_input: { Path: '.env.local' } }, repo).decision,
      'deny',
    );
    assert.equal(
      evaluatePreToolGuard({ tool_name: 'read_file', tool_input: { Path: '.env.example' } }, repo).decision,
      'allow',
    );
    assert.equal(
      evaluatePreToolGuard(
        {
          tool_name: 'write_file',
          tool_input: {
            Path: path.join(repo, '.besra.json'),
            Content: JSON.stringify({ profile: 'solo', ratchetMaxFindings: 2 }),
          },
        },
        repo,
      ).decision,
      'deny',
    );
    assert.equal(
      evaluatePreToolGuard(
        {
          tool_name: 'write_file',
          tool_input: {
            Path: path.join(repo, '.besra.json'),
            Content: JSON.stringify({ profile: 'strict', ratchetMaxFindings: 99 }),
          },
        },
        repo,
      ).decision,
      'deny',
    );
    assert.equal(
      evaluatePreToolGuard(
        { tool_name: 'Delete', tool_input: { Path: path.join(repo, '.besra.json') } },
        repo,
      ).decision,
      'deny',
    );
    assert.equal(
      evaluatePreToolGuard(
        {
          tool_name: 'edit_file',
          tool_input: {
            Path: path.join(repo, '.besra.json'),
            Edits: [{ Target: '"strict"', Replacement: '"profile": "solo"' }],
          },
        },
        repo,
      ).decision,
      'deny',
    );

    const badFile = path.join(repo, 'oops.ts');
    fs.writeFileSync(badFile, 'export function oops() { try {} catch {} }\n', 'utf8');
    const postBad = await runPostEditGuard(repo, badFile, { env });
    assert.equal(postBad.ok, false);
    assert.ok(postBad.line.includes('[besra-hook]') && postBad.line.includes('swallowed_error'), postBad.line);

    const home = makeTempDir('besra-g8-home-');
    await runBesraInit(repo, { client: 'claude', hooks: true, skipIndex: true, env: { ...env, BESRA_HOME_OVERRIDE: home } });
    assert.equal(fs.existsSync(path.join(repo, '.claude', 'settings.local.json')), true);
    assert.equal(fs.existsSync(path.join(repo, '.cursor', 'hooks.json')), true);
  });
});

describe('Gate 8B — Graphify Parity (Communities, Impact), Multi-Agent Handoff, SFCs & Symbol Reads', () => {
  it('computes communities + impact blast radius, records decisions, builds handoff, and extracts Vue/Svelte', async () => {
    const repo = makeTempDir('besra-g8-multi-');
    const { env } = makeTempEnv();
    fs.cpSync(MINI_CRM, repo, { recursive: true });

    await runBesraDecide({
      cwd: repo,
      summary: 'Prefer zod for all request payload validation.',
      appliesTo: ['DealDto'],
      env,
    });

    const impact = await runArchMapTool({ mode: 'impact', target: 'DealDto', cwd: repo }, { env });
    assert.equal(impact.isError, false);
    assert.ok(utf8Bytes(impact.text) <= 2560, `impact bytes=${utf8Bytes(impact.text)}`);
    assert.ok(impact.text.includes('Direct Dependents (Hop 1)'), impact.text);
    assert.ok(impact.text.includes('DealScreen.kt'), impact.text);

    const handoff = await runArchMapTool({ mode: 'handoff', cwd: repo }, { env });
    assert.equal(handoff.isError, false);
    assert.ok(utf8Bytes(handoff.text) <= 2560, `handoff bytes=${utf8Bytes(handoff.text)}`);
    assert.ok(handoff.text.includes('Prefer zod'), handoff.text);

    // Vue & Svelte SFC <script lang="ts"> extraction with 1-to-1 line numbers.
    fs.writeFileSync(
      path.join(repo, 'DealCard.vue'),
      ['<template>', '  <div>{{ title }}</div>', '</template>', '<script lang="ts">', 'export function formatDealCard(title: string): string {', '  return title.trim();', '}', '</script>', ''].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'Badge.svelte'),
      ['<script lang="ts">', 'export function badgeColor(stage: string): string {', '  return stage === "won" ? "green" : "gray";', '}', '</script>', '<span>badge</span>', ''].join('\n'),
      'utf8',
    );

    const vueSkel = await runArchMapTool({ mode: 'file', target: 'DealCard.vue', cwd: repo }, { env });
    assert.ok(vueSkel.text.includes('formatDealCard [5-7]'), vueSkel.text);
    const svSkel = await runArchMapTool({ mode: 'file', target: 'Badge.svelte', cwd: repo }, { env });
    assert.ok(svSkel.text.includes('badgeColor [2-4]'), svSkel.text);

    // Symbol-addressed read_slices + in-session dedupe + force bypass.
    const r1 = await runReadSlicesTool({ cwd: repo, symbols: ['loadOpenDealSummaries'] }, { defaultCwd: repo, env });
    assert.equal(r1.isError, false);
    assert.ok(r1.text.includes('loadOpenDealSummaries'), r1.text);
    const r2 = await runReadSlicesTool({ cwd: repo, symbols: ['loadOpenDealSummaries'] }, { defaultCwd: repo, env });
    assert.ok(r2.text.includes('unchanged since earlier read'), r2.text);
    const r3 = await runReadSlicesTool({ cwd: repo, symbols: ['loadOpenDealSummaries'], force: true }, { defaultCwd: repo, env });
    assert.ok(r3.text.includes('foreach ($deals as $deal)'), r3.text);
  });

  it('keeps 5 MCP tools (4 readonly), resident budget <= 1,150 tokens, and empty stderr', async () => {
    const full = getBesraToolDefinitions({ readOnly: false });
    const ro = getBesraToolDefinitions({ readOnly: true });
    assert.equal(full.length, 5);
    assert.equal(ro.length, 4);
    const tpl = loadAgentsTemplate();
    const snap = buildSessionStartSnapshot(MINI_CRM);
    const total = estimateTokens(JSON.stringify(full)) + estimateTokens(tpl) + estimateTokens(snap);
    assert.ok(total <= 1150, `residentTokens=${total} > 1150`);
    assert.ok(utf8Bytes(tpl) <= 1900, `AGENTS.template.md=${utf8Bytes(tpl)} B`);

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
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gate8', version: '1' } },
      }) + '\n',
    );
    await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
    child.stdin.end();
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    assert.equal(stderr, '', `Expected empty stderr: ${stderr}`);
  });
});

describe('Gate 8C — 5,000-File Heavy-Usage Polyglot Stress Test', () => {
  it('handles 5,000 files with fast warm queries and < 100 ms 1-file sync + scoped arch_check', async () => {
    const repo = makeTempDir('besra-g8-5k-');
    const { env } = makeTempEnv();
    for (let d = 0; d < 10; d++) {
      fs.mkdirSync(path.join(repo, 'src', `mod${d}`), { recursive: true });
    }
    for (let i = 0; i < 5000; i++) {
      const mod = `mod${i % 10}`;
      const filePath = path.join(repo, 'src', mod, `f${i}.ts`);
      const prev = i >= 10 ? `import { h${i - 10} } from './f${i - 10}.js';\n` : '';
      const body = i >= 10 ? `return h${i - 10}(x) + ${i};` : `return x + ${i};`;
      fs.writeFileSync(filePath, `${prev}export function h${i}(x: number): number {\n  ${body}\n}\n`, 'utf8');
    }

    const cold = await ensureRepoSynced(repo, { env });
    assert.equal(cold.indexed, 5000);

    // Warm queries use SQLite meta provider cache (zero disk opens for provider detection).
    const tCompact = performance.now();
    const compact = await runArchMapTool({ mode: 'compact', cwd: repo }, { env });
    const compactMs = performance.now() - tCompact;

    const tImpact = performance.now();
    const impact = await runArchMapTool({ mode: 'impact', target: 'src/mod0/f100.ts', cwd: repo }, { env });
    const impactMs = performance.now() - tImpact;

    const tFile = performance.now();
    const fileCard = await runArchMapTool({ mode: 'file', target: 'src/mod0/f2500.ts', cwd: repo }, { env });
    const fileMs = performance.now() - tFile;

    // Uncommitted 1-file edit + scoped arch_check.
    fs.writeFileSync(
      path.join(repo, 'src', 'mod0', 'f2500.ts'),
      `import { h2490 } from './f2490.js';\nexport function h2500(x: number): number {\n  return h2490(x) + 9999;\n}\n`,
      'utf8',
    );
    const tSync = performance.now();
    await syncTouchedFiles(repo, ['src/mod0/f2500.ts'], { env });
    const check = await runArchCheck(repo, { scope: 'changed', changedFiles: ['src/mod0/f2500.ts'], env });
    const syncAndCheckMs = performance.now() - tSync;

    assert.equal(compact.isError, false);
    assert.equal(impact.isError, false);
    assert.equal(fileCard.isError, false);
    assert.equal(check.ok, true, check.formatted);
    console.log(
      `[5k-stress] cold=${cold.durationMs}ms (5000 files) | compact=${compactMs.toFixed(1)}ms | impact=${impactMs.toFixed(1)}ms | file=${fileMs.toFixed(1)}ms | 1file_sync+check=${syncAndCheckMs.toFixed(1)}ms`,
    );
    assert.ok(compactMs < 150, `5k compact=${compactMs.toFixed(1)}ms`);
    assert.ok(impactMs < 50, `5k impact=${impactMs.toFixed(1)}ms`);
    assert.ok(fileMs < 50, `5k file=${fileMs.toFixed(1)}ms`);
    assert.ok(syncAndCheckMs < 100, `5k 1file_sync+check=${syncAndCheckMs.toFixed(1)}ms`);
  });
});
