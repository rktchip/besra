import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { closeAllStores, openRepoStore } from '../src/adapters/sqlite-store.js';
import { estimateTokens } from '../src/core/budget.js';
import { ensureRepoSynced } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';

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

describe('Gate 12 — C++/CUDA Calls Graph, One-Call Audit Packet & Data-Flow Queries', () => {
  it('extracts C++ and CUDA calls edges and exposes packet, callers_of, callees_of, writers_of, readers_of, and definition_of', async () => {
    const repo = mkTmp('besra-g12-');
    const dataDir = mkTmp('besra-g12-db-');
    fs.mkdirSync(path.join(repo, 'src', 'models', 'mistral5'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'kernels'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests', 'models', 'mistral5'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'src', 'models', 'mistral5', 'experts.hpp'),
      `#pragma once
struct ExpertWorkspace {
  float* ex_ptr = nullptr;
  int* up_idx = nullptr;
};
namespace mistral5 {
void moe_plan(ExpertWorkspace& w, float* pool);
void session_forward(ExpertWorkspace& w);
}
`,
      'utf8',
    );

    fs.writeFileSync(
      path.join(repo, 'src', 'kernels', 'grouped.cu'),
      `template<int N>
__global__ void grouped_kernel(float* ptr, const int* tail) {
  ptr[0] = static_cast<float>(tail[0]);
}
// Tail convention: {gate, up, down, 0} per row.
void native_expert_grouped(float* ptr, const int* up) {
  grouped_kernel<4><<<1, 32>>>(ptr, up);
}
`,
      'utf8',
    );

    fs.writeFileSync(
      path.join(repo, 'src', 'models', 'mistral5', 'session_forward.cpp'),
      `#include "experts.hpp"
namespace mistral5 {
void moe_plan(ExpertWorkspace& w, float* pool) {
  w.ex_ptr = pool + 128;
}
void session_forward(ExpertWorkspace& w) {
  int* up = w.up_idx;
  // Dispatches grouped MoE GEMM over active experts.
  native_expert_grouped(w.ex_ptr, up);
}
}
`,
      'utf8',
    );

    fs.writeFileSync(
      path.join(repo, 'tests', 'models', 'mistral5', 'session_forward_test.cpp'),
      'void test_session_forward() { native_expert_grouped(nullptr, nullptr); }\n',
      'utf8',
    );

    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    await ensureRepoSynced(repo, { env });
    const store = openRepoStore(repo, { env });

    // Verify C++ and CUDA `calls` edges exist in SQLite.
    const edgeRows = store.db
      .prepare("SELECT to_fqn FROM edges WHERE kind = 'calls'")
      .all() as Array<{ to_fqn: string }>;
    const callees = edgeRows.map((r) => r.to_fqn);
    assert.ok(callees.includes('native_expert_grouped'), `missing C++ call edge: ${callees.join(',')}`);
    assert.ok(callees.includes('grouped_kernel'), `missing CUDA kernel launch call edge: ${callees.join(',')}`);

    // arch_map(mode="flow") shows C++ caller of native_expert_grouped.
    const flow = await runArchMapTool({ cwd: repo, mode: 'flow', target: 'native_expert_grouped' }, { env });
    assert.ok(flow.text.includes('session_forward.cpp'), flow.text);

    // One-call `packet` returns ranked hit, enclosing fn, doc comment, provenance, callers, linked tests, and coverage note.
    const pkt = await runBatchSearchTool(
      {
        cwd: repo,
        queries: [{ type: 'packet', pattern: 'native_expert_grouped', contextLines: 1 }],
      },
      { env },
    );
    assert.equal(pkt.isError, false);
    assert.ok(pkt.text.includes('session_forward.cpp:'), pkt.text);
    assert.ok(pkt.text.includes('[mistral5::session_forward'), pkt.text);
    assert.ok(pkt.text.includes('Dispatches grouped MoE GEMM') || pkt.text.includes('{gate, up, down, 0}'), pkt.text);
    assert.ok(pkt.text.includes('<- up @ L7:'), `expected local provenance for up:\n${pkt.text}`);
    assert.ok(pkt.text.includes('Cross-File Provenance') && pkt.text.includes('w.ex_ptr = pool + 128'), `expected cross-file provenance for w.ex_ptr:\n${pkt.text}`);
    assert.ok(pkt.text.includes('session_forward_test.cpp'), pkt.text);

    // Standalone graph + data-flow query types work cleanly in one batch.
    const graphBatch = await runBatchSearchTool(
      {
        cwd: repo,
        queries: [
          { type: 'definition_of', pattern: 'moe_plan' },
          { type: 'callers_of', pattern: 'native_expert_grouped', maxMatches: 4 },
          { type: 'callees_of', pattern: 'native_expert_grouped' },
          { type: 'writers_of', pattern: 'ex_ptr', path: 'src' },
          { type: 'readers_of', pattern: 'ex_ptr', path: 'src' },
        ],
      },
      { env },
    );
    assert.equal(graphBatch.isError, false);
    assert.ok(graphBatch.text.includes('Query 1 [definition_of] moe_plan'), graphBatch.text);
    assert.ok(graphBatch.text.includes('Query 2 [callers_of]'), graphBatch.text);
    assert.ok(graphBatch.text.includes('Query 3 [callees_of]'), graphBatch.text);
    assert.ok(graphBatch.text.includes('grouped_kernel'), graphBatch.text);
    assert.ok(graphBatch.text.includes('Query 4 [writers_of] ex_ptr') && graphBatch.text.includes('w.ex_ptr = pool + 128'), graphBatch.text);
    assert.ok(graphBatch.text.includes('Query 5 [readers_of] ex_ptr') && graphBatch.text.includes('native_expert_grouped(w.ex_ptr'), graphBatch.text);

    // Resident & schema budgets remain strictly within caps.
    const schemaTok = estimateTokens(JSON.stringify(getBesraToolDefinitions({ readOnly: false })));
    const totalTok = schemaTok + estimateTokens(loadAgentsTemplate()) + estimateTokens(buildSessionStartSnapshot(repo));
    assert.ok(schemaTok <= 600, `schemaTokens=${schemaTok} > 600`);
    assert.ok(totalTok <= 950, `residentTokens=${totalTok} > 950`);
  });
});
