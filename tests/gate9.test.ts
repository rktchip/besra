import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import { closeAllStores } from '../src/adapters/sqlite-store.js';
import { runArchCheck } from '../src/checks/engine.js';
import { runBesraBench } from '../src/cli/bench.js';
import { clearBesraHandoff, saveBesraHandoff } from '../src/cli/decide.js';
import { runDiffVerify } from '../src/cli/diff-verify.js';
import { evaluatePreToolGuard } from '../src/cli/guard.js';
import { runBesraInit } from '../src/cli/init.js';
import { ARCH_MAP_DEFAULT_BYTES, estimateTokens, utf8Bytes } from '../src/core/budget.js';
import { invalidateSyncCache } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';
import { runApplyEditsTool } from '../src/tools/apply-edits.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { resetReadSlicesSessionCache } from '../src/tools/read-slices.js';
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
  const dataDir = makeTempDir('besra-g9-data-');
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

describe('Gate 9A — Auto Mode, Tighter Resident Budget & Handoff Continuity', () => {
  it('defaults arch_map(target) to auto composite card (<= 2.5 KB) and surfaces handoff in SessionStart', async () => {
    const repo = makeTempDir('besra-g9-auto-');
    const { env } = makeTempEnv();
    fs.cpSync(MINI_CRM, repo, { recursive: true });

    const autoCard = await runArchMapTool({ target: 'Deal', cwd: repo }, { env });
    assert.equal(autoCard.isError, false);
    assert.ok(utf8Bytes(autoCard.text) <= ARCH_MAP_DEFAULT_BYTES, `auto bytes=${utf8Bytes(autoCard.text)}`);
    assert.ok(autoCard.text.includes('Deal'), autoCard.text);
    assert.ok(autoCard.text.includes('Why / Docs'), autoCard.text);

    const saved = saveBesraHandoff({
      cwd: repo,
      goal: 'Ship multi-repo federation',
      ruledOut: 'LSP daemon too heavy',
      nextStep: 'Verify cross-repo drift',
    });
    assert.ok(utf8Bytes(saved.content) < 800);
    const snap = buildSessionStartSnapshot(repo);
    assert.ok(snap.includes('[handoff]') && snap.includes('Ship multi-repo federation'), snap);
    assert.equal(clearBesraHandoff(repo), true);
  });

  it('keeps 5 MCP tools (4 readonly), resident budget <= 950 tokens, and empty stderr', async () => {
    const full = getBesraToolDefinitions({ readOnly: false });
    const ro = getBesraToolDefinitions({ readOnly: true });
    assert.equal(full.length, 5);
    assert.equal(ro.length, 4);
    const tpl = loadAgentsTemplate();
    const snap = buildSessionStartSnapshot(MINI_CRM);
    const schemas = estimateTokens(JSON.stringify(full));
    const agents = estimateTokens(tpl);
    const snapTok = estimateTokens(snap);
    const total = schemas + agents + snapTok;
    console.log(`[g9-budget] schemas=${schemas} agents=${agents} (${utf8Bytes(tpl)}B) snap=${snapTok} total=${total}`);
    assert.ok(total <= 950, `residentTokens=${total} > 950`);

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
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gate9', version: '1' } },
      }) + '\n',
    );
    await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
    child.stdin.end();
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    assert.equal(stderr, '');
  });
});

describe('Gate 9B — Anti-Grep Nudges, In-Engine Tamper, unreasoned_suppression & diff-verify', () => {
  it('nudges vs blocks blind large reads, enforces apply_edits tamper guards, and flags unreasoned suppressions', async () => {
    const repo = makeTempDir('besra-g9-guard-');
    const { env } = makeTempEnv();
    const bigFile = path.join(repo, 'big.ts');
    fs.writeFileSync(bigFile, Array.from({ length: 340 }, (_, i) => `export const L${i} = ${i};`).join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.besra.json'), JSON.stringify({ profile: 'strict', ratchetMaxFindings: 2 }), 'utf8');
    fs.mkdirSync(path.join(repo, '.besra'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.besra', 'decisions.md'), '# Decisions\n\n## 2026-01-01: Keep cents\nUse int cents.\n', 'utf8');

    const soft = evaluatePreToolGuard({ tool_name: 'read_file', tool_input: { Path: bigFile } }, repo);
    assert.equal(soft.decision, 'allow');
    assert.ok(soft.hookSpecificOutput?.additionalContext?.includes('LOC'));

    const hard = evaluatePreToolGuard({ tool_name: 'read_file', tool_input: { Path: bigFile } }, repo, { strict: true });
    assert.equal(hard.decision, 'deny');

    const grepSoft = evaluatePreToolGuard({ tool_name: 'Grep', tool_input: { pattern: 'foo' } }, repo);
    assert.equal(grepSoft.decision, 'allow');
    assert.ok(grepSoft.hookSpecificOutput?.additionalContext?.includes('batch_search'));

    // Shell-level anti-tamper & secret guards
    assert.equal(evaluatePreToolGuard({ tool_name: 'Bash', tool_input: { command: 'cat .env.local' } }, repo).decision, 'deny');
    assert.equal(evaluatePreToolGuard({ tool_name: 'Bash', tool_input: { command: 'cat .env.example' } }, repo).decision, 'allow');
    assert.equal(evaluatePreToolGuard({ tool_name: 'Bash', tool_input: { command: 'rm -f .besra.json' } }, repo).decision, 'deny');
    assert.equal(evaluatePreToolGuard({ tool_name: 'Bash', tool_input: { command: 'rm .besra/decisions.md' } }, repo).decision, 'deny');
    assert.equal(evaluatePreToolGuard({ tool_name: 'Bash', tool_input: { command: 'npm test' } }, repo).decision, 'allow');

    // In-engine apply_edits tamper blocks (even without client hooks)
    const envBlock = await runApplyEditsTool(
      { cwd: repo, edits: [{ path: '.env.local', create: 'SECRET=1\n' }] },
      { defaultCwd: repo, env },
    );
    assert.equal(envBlock.isError, true);

    const cfgBlock = await runApplyEditsTool(
      { cwd: repo, edits: [{ path: '.besra.json', create: JSON.stringify({ profile: 'solo' }), overwrite: true }] },
      { defaultCwd: repo, env },
    );
    assert.equal(cfgBlock.isError, true);

    const decBlock = await runApplyEditsTool(
      { cwd: repo, edits: [{ path: '.besra/decisions.md', create: '# Decisions\n', overwrite: true }] },
      { defaultCwd: repo, env },
    );
    assert.equal(decBlock.isError, true);

    // unreasoned_suppression: bare @ts-ignore flagged, reasoned allowed
    fs.writeFileSync(
      path.join(repo, 'sup.ts'),
      '// @ts-ignore\nexport const a = 1;\n// @ts-ignore -- legacy vendor typing bug\nexport const b = 2;\n',
      'utf8',
    );
    const check = await runArchCheck(repo, { scope: 'all', profile: 'strict', env });
    const sups = check.findings.filter((f) => f.rule === 'unreasoned_suppression' && f.file === 'sup.ts');
    assert.equal(sups.length, 1, check.formatted);
    assert.equal(sups[0]!.line, 1);
  });

  it('produces compact diff-verify with exported signature delta and supports opt-in --git-hook', async () => {
    const repo = makeTempDir('besra-g9-diff-');
    const { env } = makeTempEnv();
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(path.join(repo, 'svc.ts'), 'export function price(cents: number): number { return cents; }\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore', windowsHide: true });

    fs.writeFileSync(
      path.join(repo, 'svc.ts'),
      'export function price(cents: number, taxRate: number): number { return cents * taxRate; }\nexport function extra(): boolean { return true; }\n',
      'utf8',
    );
    const dv = await runDiffVerify(repo, { strict: true, env });
    assert.ok(utf8Bytes(dv.text) <= 2560, `diff-verify bytes=${utf8Bytes(dv.text)}`);
    assert.ok(dv.changedSignatures.some((s) => s.includes('price')), dv.text);
    assert.ok(dv.addedExports.some((s) => s.includes('extra')), dv.text);

    const fakeHome = makeTempDir('besra-g9-home-');
    await runBesraInit(repo, { client: 'antigravity', gitHook: true, skipIndex: true, env: { ...env, BESRA_HOME_OVERRIDE: fakeHome } });
    assert.equal(fs.existsSync(path.join(repo, '.git', 'hooks', 'pre-commit')), true);
  });
});

describe('Gate 9C — Local Multi-Repo Workspace Federation', () => {
  it('detects cross-repo schema_drift and enriches entity cards across sibling repos', async () => {
    const ws = makeTempDir('besra-g9-ws-');
    const { env } = makeTempEnv();
    const apiDir = path.join(ws, 'api');
    const webDir = path.join(ws, 'web');
    const androidDir = path.join(ws, 'android');
    fs.mkdirSync(apiDir, { recursive: true });
    fs.mkdirSync(path.join(webDir, 'dto'), { recursive: true });
    fs.mkdirSync(androidDir, { recursive: true });

    fs.writeFileSync(
      path.join(ws, 'besra.workspace.json'),
      JSON.stringify({
        repos: [
          { name: 'api', path: './api' },
          { name: 'web', path: './web' },
          { name: 'android', path: './android' },
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(apiDir, 'schema.sql'),
      'CREATE TABLE deals (id INTEGER PRIMARY KEY, amount_cents INTEGER NOT NULL);\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(webDir, 'dto', 'deal.ts'),
      'export interface DealDto { id: number; amount_cents: number; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(androidDir, 'DealDto.kt'),
      'data class DealDto(val id: Int, val amount_cents: Int)\n',
      'utf8',
    );

    const clean = await runArchCheck(apiDir, { scope: 'all', env });
    assert.equal(clean.findings.filter((f) => f.rule === 'schema_drift').length, 0, clean.formatted);

    // Uncommitted SQL rename in api/ must flag [web] and [android] consumers!
    fs.writeFileSync(
      path.join(apiDir, 'schema.sql'),
      'CREATE TABLE deals (id INTEGER PRIMARY KEY, value_cents INTEGER NOT NULL);\n',
      'utf8',
    );
    const t0 = performance.now();
    const drift = await runArchCheck(apiDir, { scope: 'changed', changedFiles: ['schema.sql'], env });
    const ms = performance.now() - t0;
    const cross = drift.findings.filter((f) => f.rule === 'schema_drift');
    assert.ok(cross.some((f) => f.file.startsWith('[web]') && f.message.includes('amount_cents')), drift.formatted);
    assert.ok(cross.some((f) => f.file.startsWith('[android]') && f.message.includes('amount_cents')), drift.formatted);

    const entCard = await runArchMapTool({ mode: 'entity', target: 'deals', cwd: apiDir }, { env });
    assert.ok(entCard.text.includes('## Cross-Repo') && entCard.text.includes('[web]'), entCard.text);
    assert.ok(entCard.text.includes('[android]'), entCard.text);
    console.log(`[g9-ws] cross-repo drift+sync=${ms.toFixed(1)}ms`);
  });
});

describe('Gate 9D — Web & Android Seams + Pure-WASM Check Depth', () => {
  it('catches env_drift (without reading .env), client_server_boundary, Gradle cycles, Hilt DI impact, and broken Compose Nav', async () => {
    const repo = makeTempDir('besra-g9-seams-');
    const { env } = makeTempEnv();

    // Web seams (real .env air-gapped; `'use server'` actions are valid client imports, `import 'server-only'` is illegal!)
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET_KEY=supersecret\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.env.example'), 'PUBLIC_URL=\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'actions.ts'), "'use server';\nexport async function save() { return process.env.MISSING_TOKEN; }\n", 'utf8');
    fs.writeFileSync(path.join(repo, 'server-db.ts'), "import 'server-only';\nexport type DbRow = { id: number };\nexport function queryDb() { return []; }\n", 'utf8');
    fs.writeFileSync(path.join(repo, 'ValidClient.tsx'), "'use client';\nimport { save } from './actions.js';\nimport type { DbRow } from './server-db.js';\nexport function ValidClient(r: DbRow) { return save(r); }\n", 'utf8');
    fs.writeFileSync(path.join(repo, 'ClientForm.tsx'), "'use client';\nimport { queryDb } from './server-db.js';\nexport function ClientForm() { return queryDb; }\n", 'utf8');

    // Android seams: Gradle cycle + Hilt DI + Compose Nav
    fs.mkdirSync(path.join(repo, 'feat-a'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'feat-b'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'settings.gradle.kts'), 'include(":feat-a", ":feat-b")\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'feat-a', 'build.gradle.kts'), 'dependencies { implementation(project(":feat-b")) }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'feat-b', 'build.gradle.kts'), 'dependencies { implementation(project(":feat-a")) }\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'DiModule.kt'),
      'import dagger.Provides\nclass DiModule { @Provides fun provideRepo(): DealRepo = DealRepo() }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'DealVm.kt'),
      'class DealVm @Inject constructor(private val repo: DealRepo)\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'NavGraph.kt'),
      '@Composable fun AppNav() { composable("home") {}; nav.navigate("missing_screen") }\n',
      'utf8',
    );

    const check = await runArchCheck(repo, { scope: 'all', env });
    assert.ok(check.findings.some((f) => f.rule === 'env_drift' && f.message.includes('MISSING_TOKEN')), check.formatted);
    assert.equal(check.formatted.includes('supersecret'), false);
    assert.ok(check.findings.some((f) => f.rule === 'client_server_boundary' && f.file === 'ClientForm.tsx'), check.formatted);
    assert.equal(check.findings.some((f) => f.rule === 'client_server_boundary' && f.file === 'ValidClient.tsx'), false, check.formatted);
    assert.ok(check.findings.some((f) => f.rule === 'cycle' && f.message.includes('build.gradle.kts')), check.formatted);
    // broken_nav_route is demoted to --profile strict
    assert.equal(check.findings.some((f) => f.rule === 'broken_nav_route'), false, check.formatted);
    const strictCheck = await runArchCheck(repo, { scope: 'all', profile: 'strict', env });
    assert.ok(strictCheck.findings.some((f) => f.rule === 'broken_nav_route' && f.message.includes('missing_screen')), strictCheck.formatted);

    const diImpact = await runArchMapTool({ mode: 'impact', target: 'DiModule.kt', cwd: repo }, { env });
    assert.ok(diImpact.text.includes('DealVm.kt'), diImpact.text);
  });

  it('catches this./self. broken_call (TS & Python) and polyglot swallowed_error (PHP/Go/Rust/C#)', async () => {
    const repo = makeTempDir('besra-g9-depth-');
    const { env } = makeTempEnv();

    fs.writeFileSync(
      path.join(repo, 'svc.ts'),
      'export class Billing {\n  charge(cents: number, token: string) { return cents > 0 && token.length > 0; }\n  run() { return this.charge(100); }\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'worker.py'),
      'class Mailer:\n    def send(self, to: str, subj: str) -> bool:\n        return True\n    def run(self):\n        return self.send("a@b.com")\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'bad.php'), '<?php try { $a = 1; } catch (Exception $e) {}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'bad.go'), 'package p\nfunc f() { if err != nil {} }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'bad.rs'), 'fn f(r: Result<(), ()>) { match r { Ok(_) => {}, Err(_) => {} } }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'bad.cs'), 'class C { void F() { try { } catch {} } }\n', 'utf8');

    const check = await runArchCheck(repo, { scope: 'all', profile: 'strict', env });
    assert.ok(check.findings.some((f) => f.rule === 'broken_call' && f.file === 'svc.ts' && f.message.includes('token')), check.formatted);
    assert.ok(check.findings.some((f) => f.rule === 'broken_call' && f.file === 'worker.py' && f.message.includes('subj')), check.formatted);
    for (const f of ['bad.php', 'bad.go', 'bad.rs', 'bad.cs']) {
      assert.ok(check.findings.some((x) => x.rule === 'swallowed_error' && x.file === f), `Missing swallowed_error for ${f}:\n${check.formatted}`);
    }
  });
});

describe('Gate 9E — Tool-Adoption Telemetry & affectedTests Runner', () => {
  it('computes adoptionPct and blindLargeReads on Claude Code JSONL logs and runs targeted affectedTests', async () => {
    const dir = makeTempDir('besra-g9-bench-');
    const logPath = path.join(dir, 'claude.jsonl');
    const lines = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 's1',
        message: {
          usage: { input_tokens: 100, output_tokens: 40 },
          content: [
            { type: 'tool_use', name: 'mcp__besra__arch_map', input: { target: 'Deal' } },
            { type: 'tool_use', name: 'mcp__besra__read_slices', input: { symbols: ['Deal'] } },
            { type: 'tool_use', name: 'Read', input: { file_path: 'big.ts' } },
            { type: 'tool_use', name: 'Grep', input: { pattern: 'Deal' } },
          ],
        },
      }),
    ];
    fs.writeFileSync(logPath, lines.join('\n') + '\n', 'utf8');
    const benchRes = await runBesraBench([logPath, '--json']);
    assert.equal(benchRes.exitCode, 0);
    const parsed = JSON.parse(benchRes.text) as { adoptionPct: number; besraCalls: number; rawFallbackCalls: number; blindLargeReads: number };
    assert.equal(parsed.besraCalls, 2);
    assert.equal(parsed.rawFallbackCalls, 2);
    assert.equal(parsed.blindLargeReads, 1);
    assert.equal(parsed.adoptionPct, 50);

    // affectedTests executes only the linked test file for a dirty module.
    const repo = makeTempDir('besra-g9-aff-');
    const { env } = makeTempEnv();
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(path.join(repo, 'math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'math.test.mjs'), "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './math.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n", 'utf8');
    execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(path.join(repo, 'math.mjs'), 'export const add = (a, b) => a + b + 0;\n', 'utf8');

    const res = await runChecksTool({ cwd: repo, affectedTests: true }, { defaultCwd: repo, env });
    assert.equal(res.isError, false, res.text);
    assert.ok(res.text.includes('affected-node-tests') || res.text.includes('PASS'), res.text);
  });
});
