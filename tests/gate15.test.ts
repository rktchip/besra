import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import {
  canRouteToRustKernel,
  candidateKernelPaths,
  probeRustKernel,
  resetRustKernelCache,
  runTsJsPrePassWithRustKernel,
  tryExtractWithRustKernel,
} from '../src/adapters/rust-kernel.js';
import { closeAllStores, openRepoStore } from '../src/adapters/sqlite-store.js';
import { resolveEffectiveFastKernel } from '../src/core/config.js';
import { ensureRepoSynced, normalizeKernelSig } from '../src/core/sync.js';
import { runBesraDoctor } from '../src/cli/doctor.js';
import { runBesraInit } from '../src/cli/init.js';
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

  it('routes Python (ORM/callSites/hygiene/TYPE_CHECKING), Go, Rust, C#, long PHP, Kotlin, Java & JS/TS pre-pass without handicaps', async () => {
    resetRustKernelCache();
    const probe = probeRustKernel(process.env);
    if (!probe.available) return;

    const repo = mkTmp('besra-g15-poly-');
    const dataDir = mkTmp('besra-g15-poly-db-');
    fs.mkdirSync(path.join(repo, 'app'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'go'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'rust', 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'cs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'php'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'web'), { recursive: true });

    // 1. Python with loop_io + swallowed_error + constValue + paramSpec + callSites + ORM + TYPE_CHECKING
    const pyHelperRel = 'app/helpers.py';
    fs.writeFileSync(path.join(repo, pyHelperRel), 'def compute_fee(amount: float) -> float:\n    return amount * 0.1\n', 'utf8');
    const pyRel = 'app/service.py';
    const pySrc = [
      'from typing import TYPE_CHECKING',
      'from .helpers import compute_fee',
      'if TYPE_CHECKING:',
      '    from .circular import Ghost',
      'MAX_RETRIES = 3',
      'def run_batch(items):',
      '    for x in items:',
      '        requests.get("https://example.com")',
      '    try:',
      '        compute_fee()',
      '    except Exception:',
      '        pass',
    ].join('\n');
    fs.writeFileSync(path.join(repo, pyRel), pySrc, 'utf8');
    assert.equal(canRouteToRustKernel('python', pySrc, { fastKernel: true, env: process.env }), true);
    const pyRec = tryExtractWithRustKernel(repo, pyRel, pySrc, { mtimeMs: 1, byteSize: pySrc.length }, 'python', {
      fastKernel: true,
      env: process.env,
    });
    assert.ok(pyRec);
    assert.equal(pyRec.edges.some((e) => e.kind === 'imports' && e.toFqPath === 'app/helpers.py'), true);
    assert.equal(pyRec.edges.some((e) => e.toFqn.includes('circular')), false);
    assert.ok(pyRec.symbols.some((s) => s.name === 'MAX_RETRIES' && s.kind === 'constant' && s.constValue === '3'));
    assert.ok(pyRec.loopIoSites.some((io) => io.ioKind === 'http'));
    assert.ok(pyRec.hygieneIssues?.some((h) => h.kind === 'swallowed_error'));
    assert.ok(pyRec.callSites?.some((cs) => cs.calleeName === 'compute_fee' && cs.calleeFilePath === 'app/helpers.py' && cs.positionalCount === 0));

    // 2. Go, Rust, C#, long PHP (no 20-line or loop handicap!), JS direct + TS pre-pass
    const goSrc = 'package svc\nfunc Poll(ids []int) {\n  for _, id := range ids {\n    client.Do(req)\n  }\n}\n';
    assert.equal(canRouteToRustKernel('go', goSrc, { fastKernel: true, env: process.env }), true);
    const goRec = tryExtractWithRustKernel(repo, 'go/poll.go', goSrc, { mtimeMs: 1, byteSize: goSrc.length }, 'go', {
      fastKernel: true,
      env: process.env,
    });
    assert.ok(goRec && goRec.loopIoSites.length === 1);

    const rsSrc = 'pub fn sweep(rows: Vec<i32>) {\n  for r in rows {\n    sqlx::query("SELECT 1").execute(&pool);\n  }\n}\n';
    assert.equal(canRouteToRustKernel('rust', rsSrc, { fastKernel: true, env: process.env }), true);
    const rsRec = tryExtractWithRustKernel(repo, 'rust/src/lib.rs', rsSrc, { mtimeMs: 1, byteSize: rsSrc.length }, 'rust', {
      fastKernel: true,
      env: process.env,
    });
    assert.ok(rsRec && rsRec.loopIoSites.length === 1);

    const csSrc = 'public class Job {\n  public async Task Run(List<int> items) {\n    foreach (var i in items) { await ctx.SaveChangesAsync(); }\n  }\n}\n';
    assert.equal(canRouteToRustKernel('csharp', csSrc, { fastKernel: true, env: process.env }), true);
    const csRec = tryExtractWithRustKernel(repo, 'cs/Job.cs', csSrc, { mtimeMs: 1, byteSize: csSrc.length }, 'csharp', {
      fastKernel: true,
      env: process.env,
    });
    assert.ok(csRec && csRec.loopIoSites.length === 1);

    const phpLongSrc = `<?php\nfunction bigLoop($items) {\n${Array.from({ length: 24 }, (_, i) => `  $v${i} = ${i};`).join('\n')}\n  foreach ($items as $x) {\n    DB::select("SELECT 1");\n  }\n}\n`;
    assert.equal(canRouteToRustKernel('php', phpLongSrc, { fastKernel: true, env: process.env }), true);
    const phpRec = tryExtractWithRustKernel(repo, 'php/Long.php', phpLongSrc, { mtimeMs: 1, byteSize: phpLongSrc.length }, 'php', {
      fastKernel: true,
      env: process.env,
    });
    assert.ok(phpRec && phpRec.loopIoSites.length === 1);

    const jsSrc = 'export function helper(a, b) {\n  return a + b;\n}\n';
    assert.equal(canRouteToRustKernel('js', jsSrc, { fastKernel: true, env: process.env }), true);
    const jsRec = tryExtractWithRustKernel(repo, 'web/util.js', jsSrc, { mtimeMs: 1, byteSize: jsSrc.length }, 'js', {
      fastKernel: true,
      env: process.env,
    });
    assert.ok(jsRec && jsRec.symbols.some((s) => s.name === 'helper' && Boolean(s.bodyHash)));

    const tsSrc = '"use client";\nexport const API_KEY_CHECK = process.env.SECRET_KEY;\nexport function Page() { return 1; }\n';
    const tsPre = runTsJsPrePassWithRustKernel('web/page.tsx', tsSrc, 'ts', { fastKernel: true, env: process.env });
    assert.ok(tsPre);
    assert.equal(tsPre.isClientDirective, true);
    assert.ok(tsPre.hygieneIssues.some((h) => h.kind === 'env_key' && h.snippet === 'SECRET_KEY'));

    // Full WASM vs fastKernel arch_check parity on Python strict repo (broken_call + loop_io + swallowed_error)
    const wDb = mkTmp('besra-g15-pw-');
    const fDb = mkTmp('besra-g15-pf-');
    await ensureRepoSynced(repo, { env: { ...process.env, BESRA_DATA_DIR: wDb }, fastKernel: false });
    await ensureRepoSynced(repo, { env: { ...process.env, BESRA_DATA_DIR: fDb }, fastKernel: true });
    const wCheck = await runBasicArchCheck(repo, 'all', { ...process.env, BESRA_DATA_DIR: wDb }, false, 'strict');
    const fCheck = await runBasicArchCheck(repo, 'all', { ...process.env, BESRA_DATA_DIR: fDb }, true, 'strict');
    assert.equal(fCheck.ok, wCheck.ok);
    assert.match(fCheck.text, /broken_call/);
    assert.match(fCheck.text, /loop_io/);
    assert.match(fCheck.text, /swallowed_error/);
  });

  it('inherits global fastKernel from installer config.json, forces full redo on init --force & sync --force, and runs besra sync CLI', async () => {
    resetRustKernelCache();
    const probe = probeRustKernel(process.env);
    if (!probe.available) return;

    const repo = mkTmp('besra-g15-sync-');
    const dataDir = mkTmp('besra-g15-sync-db-');
    const homeDir = mkTmp('besra-g15-sync-home-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.cpp'), 'int add_one(int x) { return x + 1; }\n', 'utf8');

    const env = { ...process.env, BESRA_DATA_DIR: dataDir, BESRA_HOME_OVERRIDE: homeDir };
    const firstInit = await runBesraInit(repo, { client: 'claude', env });
    assert.equal(firstInit.fastKernel, false);
    assert.equal(firstInit.engine, 'pure WASM');
    const mcpBefore = fs.readFileSync(path.join(homeDir, '.claude', 'skills', 'besra', '.mcp.json'), 'utf8');
    assert.equal(mcpBefore.includes('--fast-kernel'), false);

    // Installer saved fastKernel:true in config.json -> inherited everywhere automatically without --fast-kernel
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ clients: ['claude'], fastKernel: true }), 'utf8');
    assert.equal(resolveEffectiveFastKernel(undefined, repo, env), true);
    assert.equal(resolveEffectiveFastKernel(undefined, repo, { ...env, ALLOW_NATIVE_BINARY: 'false' }), false);

    const doc = await runBesraDoctor({ cwd: repo, env });
    assert.equal(doc.fastKernelEnabled, true);

    const redoInit = await runBesraInit(repo, { force: true, client: 'claude', env });
    assert.equal(redoInit.fastKernel, true);
    assert.equal(redoInit.strategy, 'cold');
    assert.equal(redoInit.reparsed, 1);
    assert.match(redoInit.engine, /^Rust kernel v/);
    const mcpAfter = fs.readFileSync(path.join(homeDir, '.claude', 'skills', 'besra', '.mcp.json'), 'utf8');
    assert.ok(mcpAfter.includes('--fast-kernel'));

    fs.writeFileSync(path.join(repo, 'src', 'b.cpp'), 'int add_two(int x) { return x + 2; }\n', 'utf8');
    const incSync = await ensureRepoSynced(repo, { env });
    assert.equal(incSync.reparsed, 1);
    assert.equal(incSync.indexed, 2);

    const store = openRepoStore(repo, { env });
    store.setMeta('kernel_signature', 'besra-kernel@0.1.0');
    closeAllStores();
    const upgradeSync = await ensureRepoSynced(repo, { env });
    // A kernel change now recommends a rebuild (heads-up) instead of silently cold-rebuilding.
    assert.ok(upgradeSync.kernelChanged, 'expected kernelChanged to be flagged on a kernel change');
    assert.equal(upgradeSync.kernelChanged?.from, 'besra-kernel@0.1.0');
    assert.notEqual(upgradeSync.strategy, 'cold', 'kernel change should recommend, not auto-rebuild');

    fs.rmSync(path.join(repo, 'src', 'b.cpp'));
    const besraBin = path.resolve(REPO_ROOT, 'dist', 'bin', 'besra.js');
    const out = execFileSync(process.execPath, ['--no-warnings=ExperimentalWarning', besraBin, 'sync', '--force', '--cwd', repo], {
      encoding: 'utf8',
      env,
      windowsHide: true,
    });
    assert.match(out, /Synced Besra index/);
    assert.match(out, /forced redo/);
    assert.match(out, /Rust kernel v/);
  });

  it('normalizes kernel signatures (r/w marker, legacy forms, version bumps)', () => {
    assert.deepEqual(normalizeKernelSig('r:besra-kernel@0.2.0'), { cls: 'r', ver: '0.2.0' });
    assert.deepEqual(normalizeKernelSig('w:wasm'), { cls: 'w', ver: '' });
    assert.deepEqual(normalizeKernelSig('besra-kernel@0.1.0'), { cls: 'r', ver: '0.1.0' });
    assert.deepEqual(normalizeKernelSig('wasm'), { cls: 'w', ver: '' });
    assert.deepEqual(normalizeKernelSig('w:wasm@0.1.0'), { cls: 'w', ver: '0.1.0' });
    assert.notDeepEqual(normalizeKernelSig('w:wasm@0.1.0'), normalizeKernelSig('w:wasm@0.2.0'));
    // The format migration alone is not a kernel change; version/class differences are.
    assert.deepEqual(normalizeKernelSig('besra-kernel@0.2.0'), normalizeKernelSig('r:besra-kernel@0.2.0'));
    assert.notDeepEqual(normalizeKernelSig('besra-kernel@0.1.0'), normalizeKernelSig('r:besra-kernel@0.2.0'));
    assert.notDeepEqual(normalizeKernelSig('w:wasm'), normalizeKernelSig('r:besra-kernel@0.2.0'));
  });

  it('handles deeply nested C++ ASTs (4000+ levels, error-recovery chains) without RangeError stack overflow', async () => {
    const repo = mkTmp('besra-g15-deep-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const deepExpr = Array.from({ length: 4000 }, (_, i) => `v${i % 10}`).join(' + ');
    const deepCpp = [
      'namespace basalt {',
      'inline int deep_sum(int v0, int v1, int v2, int v3, int v4, int v5, int v6, int v7, int v8, int v9) {',
      `  return ${deepExpr};`,
      '}',
      // Deeply nested unclosed preprocessor/braces that trigger error recovery depth in tree-sitter-cpp
      Array.from({ length: 3000 }, () => '(((1 + ').join('') + '0' + Array.from({ length: 3000 }, () => ')').join(''),
      '}',
    ].join('\n');
    const rel = 'src/deep_common.hpp';
    fs.writeFileSync(path.join(repo, rel), deepCpp, 'utf8');

    const wasmRec = await extractCppFile(repo, rel, deepCpp, { mtimeMs: 1, byteSize: deepCpp.length }, 'cpp');
    assert.ok(wasmRec.symbols.some((s) => s.name === 'deep_sum'));

    const probe = probeRustKernel(process.env);
    if (probe.available) {
      // Also exercise Rust kernel directly (even if parse errors defer to WASM, neither side may overflow).
      tryExtractWithRustKernel(repo, rel, deepCpp, { mtimeMs: 1, byteSize: deepCpp.length }, 'cpp', {
        fastKernel: true,
        env: process.env,
      });
    }
  });
});
