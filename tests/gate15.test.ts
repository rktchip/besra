import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  canRouteToRustKernel,
  candidateKernelPaths,
  probeRustKernel,
  resetRustKernelCache,
  tryExtractWithRustKernel,
} from '../src/adapters/rust-kernel.js';
import { closeAllStores } from '../src/adapters/sqlite-store.js';
import { ensureRepoSynced } from '../src/core/sync.js';
import { extractCppFile } from '../src/extractors/cpp-extractor.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { getBesraToolDefinitions } from '../src/mcp/server.js';
import { estimateTokens } from '../src/core/budget.js';
import { runBasicArchCheck } from '../src/tools/run-checks.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  closeAllStores();
  resetRustKernelCache();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Gate 15 — Besra Native Rust Kernel Release Asset & Rich C++/Signal Parity', () => {
  it('removes spannercg-local-win submodule and configures Besra release asset workflow + installers', () => {
    const gitmodules = fs.readFileSync(path.join(REPO_ROOT, '.gitmodules'), 'utf8');
    assert.equal(gitmodules.includes('spannercg-local-win'), false);

    const wfPath = path.join(REPO_ROOT, '.github', 'workflows', 'release-kernel.yml');
    assert.equal(fs.existsSync(wfPath), true);
    const wf = fs.readFileSync(wfPath, 'utf8');
    for (const plat of ['win32-x64', 'linux-x64', 'darwin-arm64', 'darwin-x64']) {
      assert.ok(wf.includes(plat), `workflow missing ${plat}`);
    }
    assert.ok(wf.includes('besra-kernel-'));

    const ps1 = fs.readFileSync(path.join(REPO_ROOT, 'install.ps1'), 'utf8');
    assert.ok(ps1.includes('https://github.com/rktchip/besra/releases/latest/download'));
    assert.ok(ps1.includes('besra-kernel-$hostPlat.node'));
    assert.equal(ps1.includes('rktchip/spannercg-local-win'), false);

    const sh = fs.readFileSync(path.join(REPO_ROOT, 'install.sh'), 'utf8');
    assert.ok(sh.includes('https://github.com/rktchip/besra/releases/latest/download/besra-kernel-'));

    const paths = candidateKernelPaths({}, 'win32', 'x64');
    assert.ok(paths[0]!.endsWith('besra-kernel.node'));
    assert.equal(paths.some((p) => p.includes('spannercg-local-win')), false);
  });

  it('extracts richer C++/CUDA calls, local #include resolution, loop_io, and byte-identical clone hashes via besra-kernel', async () => {
    resetRustKernelCache();
    const probe = probeRustKernel(process.env);
    if (!probe.available) {
      // Fresh CI checkouts without compiled .node prebuilds gracefully fall back to WASM.
      return;
    }

    assert.equal(probe.besraNative, true);
    assert.ok(probe.languages.includes('cpp'));
    assert.ok(probe.languages.includes('c'));

    const repo = mkTmp('besra-g15-cpp-');
    const dataDir = mkTmp('besra-g15-db-');
    fs.mkdirSync(path.join(repo, 'include'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'include', 'net_helper.hpp'),
      'int dispatch_target(int x);\nint curl_easy_perform(void* h);\n',
      'utf8',
    );

    const cppRel = 'src/worker.cpp';
    const cppSrc = [
      '#include "net_helper.hpp"',
      '',
      'int dispatch_target(int x) {',
      '  return x * 2;',
      '}',
      '',
      'int computeAlpha(int n) {',
      '  int total = 0;',
      '  int step = 1;',
      '  for (int i = 0; i < n; i++) {',
      '    int delta = i + step;',
      '    int weighted = delta * 3;',
      '    total += weighted;',
      '    if (total > 100) {',
      '      total -= 10;',
      '    }',
      '    if (total % 2 == 0) {',
      '      total += 1;',
      '    }',
      '    if (total > 500) {',
      '      total = total / 2;',
      '    }',
      '  }',
      '  return total;',
      '}',
      '',
      'int computeBeta(int limit) {',
      '  int acc = 0;',
      '  int offset = 1;',
      '  for (int k = 0; k < limit; k++) {',
      '    int diff = k + offset;',
      '    int scaled = diff * 3;',
      '    acc += scaled;',
      '    if (acc > 100) {',
      '      acc -= 10;',
      '    }',
      '    if (acc % 2 == 0) {',
      '      acc += 1;',
      '    }',
      '    if (acc > 500) {',
      '      acc = acc / 2;',
      '    }',
      '  }',
      '  return acc;',
      '}',
      '',
      'void pollEndpoints(void* handle, int count) {',
      '  auto fn = &dispatch_target;',
      '  for (int i = 0; i < count; i++) {',
      '    curl_easy_perform(handle);',
      '    fn(i);',
      '  }',
      '}',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(repo, cppRel), cppSrc, 'utf8');

    assert.equal(canRouteToRustKernel('cpp', cppSrc, { fastKernel: true, env: process.env }), true);
    const stat = fs.statSync(path.join(repo, cppRel));
    const rustRec = tryExtractWithRustKernel(
      repo,
      cppRel,
      cppSrc,
      { mtimeMs: stat.mtimeMs, byteSize: stat.size },
      'cpp',
      { fastKernel: true, env: process.env },
    );
    assert.ok(rustRec, 'expected Rust kernel extraction result for C++');

    const wasmRec = await extractCppFile(
      repo,
      cppRel,
      cppSrc,
      { mtimeMs: stat.mtimeMs, byteSize: stat.size },
      'cpp',
    );

    // 1. Local include resolution matches WASM
    const rustInc = rustRec.edges.find((e) => e.kind === 'imports');
    const wasmInc = wasmRec.edges.find((e) => e.kind === 'imports');
    assert.equal(rustInc?.toFqPath, 'include/net_helper.hpp');
    assert.equal(rustInc?.toFqPath, wasmInc?.toFqPath);

    // 2. Normalized clone hashes + LSH shingles match WASM byte-for-byte
    const rustAlpha = rustRec.symbols.find((s) => s.name === 'computeAlpha');
    const rustBeta = rustRec.symbols.find((s) => s.name === 'computeBeta');
    const wasmAlpha = wasmRec.symbols.find((s) => s.name === 'computeAlpha');
    assert.ok(rustAlpha?.normAstHash && rustBeta?.normAstHash);
    assert.equal(rustAlpha.normAstHash, rustBeta.normAstHash);
    assert.equal(rustAlpha.normAstHash, wasmAlpha?.normAstHash);
    assert.ok(rustAlpha.lshBands && rustBeta.lshBands);
    assert.equal(rustAlpha.lshBands, rustBeta.lshBands);
    assert.equal(rustAlpha.lshBands, wasmAlpha?.lshBands);

    // 3. loop_io matches WASM
    assert.equal(rustRec.loopIoSites.length, wasmRec.loopIoSites.length);
    assert.equal(rustRec.loopIoSites[0]?.ioKind, 'http');

    // 4. Function-pointer fan-out (`auto fn = &dispatch_target; fn(i);`) resolved by Rust C++ walker
    const callTargets = rustRec.edges.filter((e) => e.kind === 'calls').map((e) => e.toFqn);
    assert.ok(callTargets.includes('dispatch_target'), `expected dispatch_target call edge in [${callTargets.join(', ')}]`);

    // 5. CUDA .cu kernel extraction works natively without parse errors
    const cuRel = 'src/kernel.cu';
    const cuSrc = [
      '__global__ void saxpy(int n, float a, float* x, float* y) {',
      '  int i = n;',
      '  y[i] = a * x[i] + y[i];',
      '}',
      'void launch() {',
      '  saxpy<<<1, 256>>>(10, 2.0f, nullptr, nullptr);',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(repo, cuRel), cuSrc, 'utf8');
    const cuStat = fs.statSync(path.join(repo, cuRel));
    const cuRec = tryExtractWithRustKernel(
      repo,
      cuRel,
      cuSrc,
      { mtimeMs: cuStat.mtimeMs, byteSize: cuStat.size },
      'cpp',
      { fastKernel: true, env: process.env },
    );
    assert.ok(cuRec);
    assert.equal(cuRec.parseError, null);
    assert.ok(cuRec.symbols.some((s) => s.name === 'saxpy'));
    assert.ok(cuRec.edges.some((e) => e.kind === 'calls' && e.toFqn === 'saxpy'));

    // 6. Full WASM vs fastKernel arch_check parity on C++ polyglot repo
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    const wasmDir = mkTmp('besra-g15-wdb-');
    const fastDir = mkTmp('besra-g15-fdb-');
    await ensureRepoSynced(repo, { env: { ...env, BESRA_DATA_DIR: wasmDir }, fastKernel: false });
    await ensureRepoSynced(repo, { env: { ...env, BESRA_DATA_DIR: fastDir }, fastKernel: true });
    const wasmCheck = await runBasicArchCheck(repo, 'all', { ...env, BESRA_DATA_DIR: wasmDir }, false);
    const fastCheck = await runBasicArchCheck(repo, 'all', { ...env, BESRA_DATA_DIR: fastDir }, true);
    assert.equal(fastCheck.findingCount, wasmCheck.findingCount);
    assert.equal(fastCheck.ok, wasmCheck.ok);
  });

  it('fixes v3 residual nits: multi-line fills_of arg-passing, declaration-free callers_of kind=call, and archCheck basis schema hint', async () => {
    const repo = mkTmp('besra-g15-v3-');
    const dataDir = mkTmp('besra-g15-v3-db-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'moe.hpp'),
      [
        'struct Weights { void** ex_ptr; };',
        'C10_API void moe_plan(void* ctx,',
        '                      void** ptrs,',
        '                      void* pool);',
        'template <typename T>',
        'auto compute_slot(T x) -> int;',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'moe.cpp'),
      [
        '#include "moe.hpp"',
        'void moe_plan(void* ctx, void** ptrs, void* pool) {',
        '  ptrs[0] = pool;',
        '}',
        'void wire_weights(void* ctx, Weights& w, void* pool) {',
        '  w.ex_ptr = nullptr;',
        '  moe_plan(',
        '    ctx,',
        '    w.ex_ptr,',
        '    pool',
        '  );',
        '}',
        'void caller_ok(void* ctx, void** p, void* pool) {',
        '  moe_plan(ctx, p, pool);',
        '}',
      ].join('\n'),
      'utf8',
    );

    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    await ensureRepoSynced(repo, { env });

    const fillsRes = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'fills_of', pattern: 'ex_ptr' }] },
      { env },
    );
    assert.equal(fillsRes.isError, false);
    assert.match(fillsRes.text, /moe_plan/);
    assert.match(fillsRes.text, /out_arg|arg_pass/);

    const callsRes = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'callers_of', pattern: 'moe_plan', kind: 'call' }] },
      { env },
    );
    assert.equal(callsRes.isError, false);
    assert.doesNotMatch(callsRes.text, /moe\.hpp:2/);
    assert.doesNotMatch(callsRes.text, /moe\.cpp:2/);
    assert.match(callsRes.text, /moe\.cpp:(7|14)/);

    const defs = getBesraToolDefinitions({ readOnly: false });
    const runChecksDef = defs.find((d) => d.name === 'run_checks');
    assert.ok(runChecksDef?.description.includes('archCheck:{scope,basis,baseRef}'));
    const schemaTokens = estimateTokens(JSON.stringify(defs));
    assert.ok(schemaTokens <= 600, `Expected schema tokens <= 600, got ${schemaTokens}`);
  });
});
