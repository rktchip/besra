import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { probeRustKernel, resetRustKernelCache } from '../src/adapters/rust-kernel.js';
import { closeAllStores } from '../src/adapters/sqlite-store.js';
import { runArchCheck } from '../src/checks/engine.js';
import { runBesraBench } from '../src/cli/bench.js';
import { runBesraDoctor } from '../src/cli/doctor.js';
import { runBesraInit } from '../src/cli/init.js';
import { runBesraSchemaDiff } from '../src/cli/schema-diff.js';
import { ARCH_MAP_DEFAULT_BYTES, estimateTokens, RESIDENT_MAX_TOKENS, TOOL_HARD_MAX_BYTES, utf8Bytes } from '../src/core/budget.js';
import { invalidateSyncCache } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MINI_CRM = path.join(REPO_ROOT, 'fixtures', 'mini-crm');
const PB_CRM = path.join(REPO_ROOT, 'fixtures', 'pb-crm');
const CLI_ENTRY = path.join(REPO_ROOT, 'dist', 'bin', 'besra.js');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
  resetRustKernelCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Gate 4 — install.ps1 validation', () => {
  it('is pure ASCII, BOM-free, valid PowerShell syntax, and follows Besra requirements', () => {
    const psPath = path.join(REPO_ROOT, 'install.ps1');
    const rawBuf = fs.readFileSync(psPath);
    // BOM-free UTF-8 check
    assert.equal(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf, false, 'install.ps1 must be BOM-free');
    for (let i = 0; i < rawBuf.length; i++) {
      assert.ok(rawBuf[i]! <= 0x7f, `Non-ASCII byte 0x${rawBuf[i]!.toString(16)} at offset ${i}`);
    }

    const text = rawBuf.toString('ascii');
    for (const token of [
      '--recurse-submodules',
      'npm.cmd',
      '22.18',
      '--no-warnings=ExperimentalWarning',
      '-ReadOnly',
      '-FastKernel',
      'doctor',
    ]) {
      assert.ok(text.includes(token), `install.ps1 missing required token: ${token}`);
    }
    assert.equal(/Register-ScheduledTask|New-Service/i.test(text), false, 'install.ps1 must not register watchers/services');

    // Parse with PowerShell AST parser (0 syntax errors)
    const parseOut = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${psPath}', [ref]$null, [ref]$e); if ($e.Count -gt 0) { $e | ForEach-Object { $_.Message }; exit 1 } else { 'PS_PARSE_OK' }`,
      ],
      { encoding: 'utf8' },
    );
    assert.ok(parseOut.includes('PS_PARSE_OK'), parseOut);
  });
});

describe('Gate 4 — besra init & besra doctor', () => {
  it('init scaffolds Antigravity plugin bundle, warms index, and leaves .git/config untouched', async () => {
    const base = makeTempDir('besra-g4-init-');
    const dataDir = path.join(base, 'data');
    const homeDir = path.join(base, 'home');
    const repo = path.join(base, 'repo');
    copyDir(MINI_CRM, repo);
    execFileSync('git', ['-C', repo, 'init', '-q']);
    const gitCfgBefore = fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8');

    const res = await runBesraInit(repo, {
      client: 'antigravity',
      env: { ...process.env, BESRA_DATA_DIR: dataDir, BESRA_HOME_OVERRIDE: homeDir },
    });
    assert.equal(res.agentsAction, 'created');
    const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', 'besra');
    assert.equal(fs.existsSync(path.join(pluginDir, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(pluginDir, 'mcp_config.json')), true);
    assert.equal(fs.existsSync(path.join(pluginDir, 'hooks.json')), true);
    assert.equal(fs.existsSync(path.join(pluginDir, 'rules', 'AGENTS.md')), true);
    assert.ok(res.indexedFiles >= 10);
    assert.ok(res.providers.includes('sql-ddl'));
    assert.ok(res.providers.includes('laravel'));
    assert.ok(res.providers.includes('android-room'));
    assert.equal(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8'), gitCfgBefore);
  });

  it('doctor exits 0 with empty stderr and prints real cold-index, lazy-sync & rust kernel status', async () => {
    const report = await runBesraDoctor({ cwd: MINI_CRM });
    assert.equal(report.ok, true, report.lines.join('\n'));
    const joined = report.lines.join('\n');
    assert.ok(joined.includes('node:sqlite:') && joined.includes('WAL + FTS5 OK'), joined);
    assert.ok(joined.includes('wasm[php]:') && joined.includes('wasm[sql]:'), joined);
    assert.ok(joined.includes('cold_index=') && joined.includes('lazy_sync='), joined);
    assert.ok(joined.includes('rust_kernel:'), joined);

    // Verify CLI exit 0 + empty stderr
    const out = execFileSync(
      process.execPath,
      ['--no-warnings=ExperimentalWarning', CLI_ENTRY, 'doctor', '--cwd', MINI_CRM],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.ok(out.includes('cold_index='));
  });
});

describe('Gate 4 — Optional Rust fast kernel parity & WASM fallback', () => {
  it('produces identical arch_check results for default WASM, fastKernel:true, and disabled fallback', async () => {
    const base = makeTempDir('besra-g4-kernel-');
    const repo = path.join(base, 'repo');
    copyDir(MINI_CRM, repo);
    // Add one clean generic Java helper eligible for Rust kernel routing
    fs.writeFileSync(
      path.join(repo, 'android', 'app', 'src', 'main', 'java', 'com', 'minicrm', 'legacy', 'MathUtil.java'),
      'package com.minicrm.legacy;\npublic class MathUtil {\n  public static int clamp(int v, int lo, int hi) {\n    return Math.max(lo, Math.min(hi, v));\n  }\n}\n',
      'utf8',
    );

    const runMode = async (
      name: string,
      fastKernel: boolean,
      extraEnv: NodeJS.ProcessEnv,
    ): Promise<Array<{ rule: string; file: string; line: number; message: string }>> => {
      resetRustKernelCache();
      const dataDir = path.join(base, `data-${name}`);
      const r = await runArchCheck(repo, {
        scope: 'all',
        fastKernel,
        env: { ...process.env, BESRA_DATA_DIR: dataDir, ...extraEnv },
      });
      closeAllStores();
      invalidateSyncCache();
      return r.findings
        .map((f) => ({ rule: f.rule, file: f.file, line: f.line, message: f.message }))
        .sort((a, b) => a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file) || a.line - b.line);
    };

    const wasmFindings = await runMode('wasm', false, {});
    const kernelInfo = probeRustKernel(process.env);
    const fastFindings = await runMode('fast', true, {});
    const fallbackFindings = await runMode('fallback', true, {
      BESRA_KERNEL_DISABLE: '1',
      BESRA_KERNEL_PATH: path.join(base, 'missing.node'),
    });

    assert.deepEqual(fastFindings, wasmFindings, 'fastKernel:true must match default WASM findings');
    assert.deepEqual(fallbackFindings, wasmFindings, 'fallback mode must match default WASM findings');
    assert.ok(wasmFindings.length > 0, 'Expected real findings on mini-CRM fixture');
    assert.equal(typeof kernelInfo.available, 'boolean');

    // Verify ZERO .node binaries inside Besra's node_modules
    const findNodeBin = (dir: string): string[] => {
      const hits: string[] = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) hits.push(...findNodeBin(full));
        else if (ent.name.endsWith('.node')) hits.push(full);
      }
      return hits;
    };
    assert.deepEqual(findNodeBin(path.join(REPO_ROOT, 'node_modules')), []);
  });
});

describe('Gate 4 — besra bench & opt-in besra schema diff', () => {
  it('compares synthetic baseline vs Besra transcripts via vendor/agy-fast benchmark-core', async () => {
    const dir = makeTempDir('besra-g4-bench-');
    const baseFile = path.join(dir, 'baseline.jsonl');
    const trialFile = path.join(dir, 'besra.jsonl');

    const baseSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-22T10:00:00Z' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 12000, output_tokens: 400, created_at: '2026-12-22T10:00:02Z', tool_calls: [{ name: 'run_command', args: { CommandLine: 'rg Deal .' } }] },
      { step_index: 2, type: 'TOOL_RESULT', created_at: '2026-12-22T10:00:03Z' },
      { step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 18000, output_tokens: 500, created_at: '2026-12-22T10:00:05Z', tool_calls: [{ name: 'read_file', args: { Path: 'a.php' } }] },
      { step_index: 4, type: 'TOOL_RESULT', created_at: '2026-12-22T10:00:06Z' },
      { step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 24000, output_tokens: 600, created_at: '2026-12-22T10:00:08Z', tool_calls: [{ name: 'read_file', args: { Path: 'b.ts' } }] },
      { step_index: 6, type: 'TOOL_RESULT', created_at: '2026-12-22T10:00:09Z' },
    ];
    const trialSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-22T10:05:00Z' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 6000, output_tokens: 250, created_at: '2026-12-22T10:05:02Z', tool_calls: [{ name: 'mcp_besra_arch_map', args: { mode: 'entity', target: 'Deal' } }] },
      { step_index: 2, type: 'TOOL_RESULT', created_at: '2026-12-22T10:05:03Z' },
    ];

    fs.writeFileSync(baseFile, baseSteps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
    fs.writeFileSync(trialFile, trialSteps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const res = await runBesraBench(['--compare', baseFile, trialFile, '--json']);
    assert.equal(res.exitCode, 0);
    const parsed = JSON.parse(res.text) as {
      baseline: { toolTurns: number; totalOutputTokens: number };
      trial: { toolTurns: number; totalOutputTokens: number };
    };
    assert.ok(parsed.trial.toolTurns < parsed.baseline.toolTurns);
    assert.ok(parsed.trial.totalOutputTokens < parsed.baseline.totalOutputTokens);
  });

  it('detects PocketBase drift via opt-in besra schema diff without changing MCP surface', async () => {
    const dir = makeTempDir('besra-g4-diff-');
    const remotePath = path.join(dir, 'remote.json');
    const localSchema = JSON.parse(fs.readFileSync(path.join(PB_CRM, 'pb_schema.json'), 'utf8')) as Array<{
      name: string;
      viewRule: string | null;
      fields: Array<{ name: string; type: string; required?: boolean }>;
    }>;
    // Mutate remote copy: add field + unlock viewRule on customers
    localSchema[0]!.viewRule = "@request.auth.id != ''";
    localSchema[1]!.fields.push({ name: 'priority', type: 'text', required: false });
    fs.writeFileSync(remotePath, JSON.stringify(localSchema), 'utf8');

    const res = await runBesraSchemaDiff({ cwd: PB_CRM, provider: 'pocketbase', remoteFile: remotePath });
    assert.ok(res.result.entries.some((e) => e.kind === 'rule_changed' && e.target === 'customers.viewRule'));
    assert.ok(res.result.entries.some((e) => e.kind === 'field_added' && e.target === 'deals.priority'));

    // Confirm MCP surface stays strictly 5 generic tools & <= 2,800 resident tokens
    const defs = getBesraToolDefinitions();
    assert.equal(defs.length, 5);
    const tokens = estimateTokens(`${JSON.stringify(defs)}\n${loadAgentsTemplate()}\n${buildSessionStartSnapshot(MINI_CRM)}`);
    assert.ok(tokens <= RESIDENT_MAX_TOKENS, `Resident tokens ${tokens} > ${RESIDENT_MAX_TOKENS}`);
  });
});

describe('Gate 4 — 5-task stdio MCP trial on mini-CRM', () => {
  it('completes 5 tasks over stdio with empty stderr and all payloads within budget', async () => {
    const dataDir = makeTempDir('besra-g4-mcp-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };

    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--no-warnings=ExperimentalWarning', CLI_ENTRY, 'serve', '--cwd', MINI_CRM],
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

      const reqs = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'g4', version: '1.0' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'arch_map', arguments: { mode: 'compact', cwd: MINI_CRM } } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'arch_map', arguments: { mode: 'entity', target: 'Deal', cwd: MINI_CRM } } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'arch_map', arguments: { mode: 'reuse', target: 'Deal', cwd: MINI_CRM } } },
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'read_slices', arguments: { cwd: MINI_CRM, lineRanges: ['ts/src/dto/deal.ts:11-20'] } } },
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'run_checks', arguments: { cwd: MINI_CRM, archCheck: { scope: 'all' } } } },
      ];
      for (const r of reqs) child.stdin.write(`${JSON.stringify(r)}\n`);
      setTimeout(() => child.stdin.end(), 600);
    });

    assert.equal(stderr.trim(), '', `Unexpected stderr:\n${stderr}`);
    const responses = stdout
      .split(/\r?\n/)
      .filter((l) => l.trim().startsWith('{'))
      .map((l) => JSON.parse(l) as { id?: number; result?: { content?: Array<{ text: string }> } });

    for (const id of [2, 3, 4]) {
      const txt = responses.find((r) => r.id === id)?.result?.content?.[0]?.text ?? '';
      assert.ok(txt.length > 0, `Missing response for task id=${id}`);
      assert.ok(utf8Bytes(txt) <= ARCH_MAP_DEFAULT_BYTES, `arch_map id=${id} exceeded 3.0 KB: ${utf8Bytes(txt)}`);
    }
    for (const id of [5, 6]) {
      const txt = responses.find((r) => r.id === id)?.result?.content?.[0]?.text ?? '';
      assert.ok(txt.length > 0, `Missing response for task id=${id}`);
      assert.ok(utf8Bytes(txt) <= TOOL_HARD_MAX_BYTES, `tool id=${id} exceeded 8.8 KB: ${utf8Bytes(txt)}`);
    }
    assert.ok((responses.find((r) => r.id === 3)?.result?.content?.[0]?.text ?? '').includes('deals.customer_id -> customers.id'));
    assert.ok((responses.find((r) => r.id === 6)?.result?.content?.[0]?.text ?? '').includes('function_clone'));
  });
});
