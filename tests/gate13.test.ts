import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { closeAllStores } from '../src/adapters/sqlite-store.js';
import { estimateTokens } from '../src/core/budget.js';
import { ensureRepoSynced } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { runChecksTool } from '../src/tools/run-checks.js';

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  closeAllStores();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Gate 13 — Complete Layered Packets, fills_of, callers_of kind filter & diff basis', () => {
  it('keeps complete Hit Index + Provenance + Tests when details exceed packet budget', async () => {
    const repo = mkTmp('besra-g13-pkt-');
    const dataDir = mkTmp('besra-g13-pkt-db-');
    fs.mkdirSync(path.join(repo, 'src', 'models', 'mistral5'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'bench'), { recursive: true });

    const lines = [
      'int layout_0() { return native_expert_layout(1); }',
      `// ${'x'.repeat(120)}`,
      'int layout_1() { return native_expert_layout(2); }',
      `// ${'y'.repeat(120)}`,
      'int layout_2() { return native_expert_layout(3); }',
      `// ${'z'.repeat(120)}`,
      'int layout_3() { return native_expert_layout(4); }',
      'int layout_4() { return native_expert_layout(5); }',
      'int layout_5() { return native_expert_layout(6); }',
      'int layout_6() { return native_expert_layout(7); }',
      'int layout_7() { return native_expert_layout(8); }',
      'int layout_8() { return native_expert_layout(9); }',
    ].join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'models', 'mistral5', 'pack.cpp'), lines, 'utf8');
    fs.writeFileSync(path.join(repo, 'bench', 'layout_bench.cpp'), 'int b() { return native_expert_layout(99); }\n', 'utf8');

    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    await ensureRepoSynced(repo, { env });

    // Tight 1800 B cap: ALL 9 serve hits MUST appear in Hit Index even though only a subset expand in Context Details!
    const pkt = await runBatchSearchTool(
      {
        cwd: repo,
        queries: [{ type: 'packet', pattern: 'native_expert_layout\\(', maxBytes: 1800, contextLines: 2 }],
      },
      { env },
    );
    assert.equal(pkt.isError, false);
    assert.ok(pkt.text.includes('### Hit Index (10 shown)'), pkt.text);
    assert.ok(pkt.text.includes('pack.cpp:12'), `missing last hit in Hit Index:\n${pkt.text}`);
    assert.ok(pkt.text.indexOf('pack.cpp') < pkt.text.indexOf('layout_bench.cpp'), 'serve path should precede bench in Hit Index');
  });

  it('filters prototypes from callers_of (kind=call) and resolves 2-hop out-arg fills via fills_of', async () => {
    const repo = mkTmp('besra-g13-flow-');
    const dataDir = mkTmp('besra-g13-flow-db-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'experts.hpp'),
      `#pragma once
struct Workspace { float* ex_ptr = nullptr; };
void run_moe(Workspace& w);
void moe_plan(Workspace& w, float* pool);
`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'experts.cpp'),
      `#include "experts.hpp"
void moe_plan(Workspace& w, float* pool) {
  w.ex_ptr = pool + 64;
}
void forward(Workspace& w, float* pool) {
  moe_plan(w, pool);
  cudaMalloc(&w.ex_ptr, 128);
  run_moe(w);
}
void run_moe(Workspace& w) {}
`,
      'utf8',
    );

    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    await ensureRepoSynced(repo, { env });

    const callsRes = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'callers_of', pattern: 'run_moe', kind: 'call' }] },
      { env },
    );
    assert.ok(callsRes.text.includes('src/experts.cpp:8'), callsRes.text);
    assert.ok(!callsRes.text.includes('experts.hpp:3'), `prototype declaration leaked into kind=call:\n${callsRes.text}`);

    const declsRes = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'callers_of', pattern: 'run_moe', kind: 'decl' }] },
      { env },
    );
    assert.ok(declsRes.text.includes('experts.hpp:3'), declsRes.text);

    const fillsRes = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'fills_of', pattern: 'ex_ptr', path: 'src' }] },
      { env },
    );
    assert.ok(fillsRes.text.includes('w.ex_ptr = pool + 64'), fillsRes.text);
    assert.ok(fillsRes.text.includes('cudaMalloc(&w.ex_ptr, 128)'), fillsRes.text);
    assert.ok(!fillsRes.text.includes('nullptr'), `trivial header default leaked ahead of real fills:\n${fillsRes.text}`);
  });

  it('supports committed branch affectedTests via basis=vs-merge-base and preserves <=600 schema / <=950 resident tokens', async () => {
    const repo = mkTmp('besra-g13-basis-');
    const dataDir = mkTmp('besra-g13-basis-db-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'g13', scripts: { test: 'node --test tests/alpha.test.mjs' } }), 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'alpha.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tests', 'alpha.test.mjs'), "import assert from 'node:assert/strict'; assert.equal(1, 1);\n", 'utf8');

    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 't@besra.local'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '-b', 'feat/branch'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'alpha.mjs'), 'export const a = 2;\n', 'utf8');
    execFileSync('git', ['add', 'src/alpha.mjs'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'update alpha'], { cwd: repo, stdio: 'ignore' });

    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    const chk = await runChecksTool(
      { cwd: repo, affectedTests: true, basis: 'vs-merge-base', archCheck: { scope: 'changed', basis: 'vs-merge-base' } },
      { env },
    );
    assert.equal(chk.isError, false);
    assert.ok(chk.text.includes('basis=vs-merge-base (main)'), chk.text);
    assert.ok(chk.text.includes('alpha.test.mjs'), chk.text);

    const schemaTok = estimateTokens(JSON.stringify(getBesraToolDefinitions({ readOnly: false })));
    const totalTok = schemaTok + estimateTokens(loadAgentsTemplate()) + estimateTokens(buildSessionStartSnapshot(repo));
    assert.ok(schemaTok <= 600, `schemaTokens=${schemaTok} > 600`);
    assert.ok(totalTok <= 950, `residentTokens=${totalTok} > 950`);
  });
});
