import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { closeAllStores } from '../src/adapters/sqlite-store.js';
import { runArchCheck } from '../src/checks/engine.js';
import { estimateTokens } from '../src/core/budget.js';
import { ensureRepoSynced } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { resetReadSlicesSessionCache, runReadSlicesTool } from '../src/tools/read-slices.js';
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

describe('Gate 11 — Real-Repo Audit Hardening (batch_search, read_slices, arch_map, C++/CUDA, run_checks)', () => {
  it('ranks serve paths over bench/test/docs, restores glob headers, and reports hidden match counts', async () => {
    const repo = mkTmp('besra-g11-search-');
    fs.mkdirSync(path.join(repo, 'src', 'serve'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'bench'), { recursive: true });

    const manyLines = Array.from({ length: 18 }, (_, i) => `int native_expert_grouped_bench_${i}() { return native_expert_grouped(x); }`).join('\n');
    fs.writeFileSync(path.join(repo, 'bench', 'aaa_decode_bench.cpp'), manyLines, 'utf8');
    fs.writeFileSync(path.join(repo, 'tests', 'bbb_test.cpp'), manyLines, 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'serve', 'prompt.cpp'), 'int prompt() {\n  return native_expert_grouped(ptr);\n}\n', 'utf8');

    const res = await runBatchSearchTool({
      cwd: repo,
      queries: [
        { type: 'text', pattern: 'native_expert_grouped', maxMatches: 8 },
        { type: 'glob', pattern: 'src/serve/*.cpp' },
      ],
    });
    assert.equal(res.isError, false);
    // Serve path ranks before bench/test even though bench was alphabetically first.
    const promptIdx = res.text.indexOf('src/serve/prompt.cpp');
    const benchIdx = res.text.indexOf('bench/aaa_decode_bench.cpp');
    assert.ok(promptIdx >= 0, `expected src/serve/prompt.cpp in output:\n${res.text}`);
    assert.ok(benchIdx === -1 || promptIdx < benchIdx, 'expected serve path to rank before bench file');
    // Truncated query shows hidden-file count footer instead of silent count cap.
    assert.match(res.text, /hidden across \d+ file\(s\):/);
    // Glob header preserves user pattern instead of [sS][rR][cC] expansion.
    assert.match(res.text, /## Query 2 \[glob\] src\/serve\/\*\.cpp/);
    assert.ok(!res.text.includes('[sS][rR][cC]'), 'glob header must not echo case-expanded regex');
  });

  it('resolves qualified C++ symbols, nested structs, cwd scope, ambiguity, and truncation resume pointers', async () => {
    const repo = mkTmp('besra-g11-slices-');
    const dataDir = mkTmp('besra-g11-slices-db-');
    fs.mkdirSync(path.join(repo, 'src', 'models', 'gemma4'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'models', 'mistral5'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'src', 'models', 'gemma4', 'experts.cpp'),
      'struct Experts { int dummy() { return 1; } };\n',
      'utf8',
    );
    const bigFns = Array.from({ length: 16 }, (_, i) => `int helper_${i}() { return ${i}; }`).join('\n');
    fs.writeFileSync(
      path.join(repo, 'src', 'models', 'mistral5', 'experts.cpp'),
      `namespace mistral5 {\nstruct TierExperts {\n  struct Impl {\n    int run(int k) {\n      return k + 1;\n    }\n  };\n};\n${bigFns}\nint setup_tail_fn() { return 42; }\n}\n`,
      'utf8',
    );

    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    resetReadSlicesSessionCache();
    await ensureRepoSynced(repo, { env });

    // Qualified C++ symbol TierExperts::Impl must resolve (not fail path lookup on "TierExperts").
    const qualRes = await runReadSlicesTool({ cwd: repo, symbols: ['TierExperts::Impl'] }, { env });
    assert.ok(qualRes.text.includes('src/models/mistral5/experts.cpp'), `got:\n${qualRes.text}`);
    assert.ok(qualRes.text.includes('struct Impl'), `got:\n${qualRes.text}`);
    assert.ok(!qualRes.text.includes('includeGenerated'), 'symbol lookup must not emit includeGenerated hint');

    // Qualified miss shows clean not-found (and bare nearby candidates) without reading wrong model or printing includeGenerated.
    const missRes = await runReadSlicesTool({ cwd: repo, symbols: ['Mistral5Model::plan'] }, { env });
    assert.ok(missRes.text.includes('not found'), missRes.text);
    assert.ok(!missRes.text.includes('includeGenerated'), missRes.text);

    // Ambiguous bare name lists candidates and cwd subdir boosts matching path.
    resetReadSlicesSessionCache();
    const ambigRes = await runReadSlicesTool(
      { cwd: path.join(repo, 'src', 'models', 'mistral5'), symbols: ['run'] },
      { env },
    );
    assert.ok(ambigRes.text.includes('return k + 1'), ambigRes.text);

    // Line-range truncation includes a resume pointer `continue at file:line`.
    const hugeLines = Array.from({ length: 300 }, (_, i) => `const item_${i} = "${'x'.repeat(60)}";`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'big.ts'), hugeLines, 'utf8');
    const truncRes = await runReadSlicesTool({ cwd: repo, lineRanges: ['src/big.ts:1-300'] }, { env });
    assert.match(truncRes.text, /continue at src\/big\.ts:\d+/);
  });

  it('fixes arch_map docs outline, param conflict, Entry Routes filtering, impact test precision, and >12 file auto symbols', async () => {
    const repo = mkTmp('besra-g11-arch-');
    const dataDir = mkTmp('besra-g11-arch-db-');
    fs.mkdirSync(path.join(repo, 'docs', 'models'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'models', 'mistral5'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests', 'models', 'mistral5'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests', 'models', 'museglimmer'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'docs', 'models', 'mistral5.md'),
      '# Mistral 5\n\nOverview paragraph.\n\n## Layout\nDetail one.\n\n## Tail\nDetail two.\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\nGeneral readme.\n', 'utf8');
    const manyFns = Array.from({ length: 18 }, (_, i) => `int fn_${i}() { return ${i}; }`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'models', 'mistral5', 'pack.cpp'), `${manyFns}\nint late_setup_fn() { return 99; }\n`, 'utf8');
    fs.writeFileSync(path.join(repo, 'tests', 'models', 'mistral5', 'pack_test.cpp'), 'void test_mistral5_route() {}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tests', 'models', 'museglimmer', 'mx8_pack_test.cpp'), 'void test_mx8() {}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'cuda_kern.cu'), 'template<int N>\n__global__ void k(float* x) { x[0] = 1; }\nvoid go() { k<4><<<1, 32>>>(nullptr); }\n', 'utf8');

    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    await ensureRepoSynced(repo, { env });

    // Conflicting queries + target returns error instead of silent ignore.
    const conflict = await runArchMapTool(
      { cwd: repo, mode: 'auto', target: 'pack.cpp', queries: [{ mode: 'compact' }] },
      { env },
    );
    assert.equal(conflict.isError, true);
    assert.match(conflict.text, /Conflicting arch_map params/);

    // mode="docs" with specific doc path returns that file's sections instead of repo-wide aggregate.
    const docOutline = await runArchMapTool({ cwd: repo, mode: 'docs', target: 'docs/models/mistral5.md' }, { env });
    assert.ok(docOutline.text.includes('# Besra Doc: docs/models/mistral5.md'), docOutline.text);
    assert.ok(docOutline.text.includes('## Layout') || docOutline.text.includes('Layout'), docOutline.text);
    assert.ok(!docOutline.text.includes('General readme'), docOutline.text);

    // Impact for mistral5/pack.cpp must not link sibling museglimmer/mx8_pack_test.cpp.
    const impact = await runArchMapTool({ cwd: repo, mode: 'impact', target: 'src/models/mistral5/pack.cpp' }, { env });
    assert.ok(impact.text.includes('tests/models/mistral5/pack_test.cpp'), impact.text);
    assert.ok(!impact.text.includes('museglimmer'), `false positive sibling test in:\n${impact.text}`);

    // auto card on pack.cpp includes symbols beyond #12 (no silent LIMIT 12 truncation).
    const autoFile = await runArchMapTool({ cwd: repo, target: 'src/models/mistral5/pack.cpp' }, { env });
    assert.ok(autoFile.text.includes('late_setup_fn'), `missing symbol > 12 in:\n${autoFile.text}`);

    // compact shows per-lang parse_err (or 0) and excludes tests from Entry Routes.
    const compact = await runArchMapTool({ cwd: repo, mode: 'compact' }, { env });
    assert.ok(!compact.text.includes('test_mistral5_route'), compact.text);

    // CUDA kernel syntax marks partial in skeleton but does not fail `arch_check` parse_error rule.
    const check = await runArchCheck(repo, { scope: 'all', env });
    assert.equal(check.findings.filter((f) => f.rule === 'parse_error').length, 0);
  });

  it('scopes doc_drift strictly to touched symbols/docs, strips run_command Tip, and respects tight schema/resident budgets', async () => {
    const repo = mkTmp('besra-g11-checks-');
    const dataDir = mkTmp('besra-g11-checks-db-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), '# App\nUses `missingLegacySymbol`.\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function activeFn(): number { return 1; }\n', 'utf8');

    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@besra.local'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Edit ONLY src/app.ts -> doc_drift must NOT flag untouched README.md backtick mentions.
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export function activeFn(): number { return 2; }\n', 'utf8');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    const report = await runArchCheck(repo, { scope: 'changed', env });
    assert.equal(report.findings.filter((f) => f.rule === 'doc_drift').length, 0);

    // run_checks strips the phantom `run_command` Tip.
    const chk = await runChecksTool(
      { cwd: repo, commands: [{ name: 'node-v', command: 'node --version' }], archCheck: { scope: 'changed' } },
      { env },
    );
    assert.ok(!chk.text.includes('prefer run_command'), chk.text);

    // Schema <= 600 tokens and resident <= 950 tokens preserved.
    const full = getBesraToolDefinitions({ readOnly: false });
    const schemaTok = estimateTokens(JSON.stringify(full));
    const totalTok = schemaTok + estimateTokens(loadAgentsTemplate()) + estimateTokens(buildSessionStartSnapshot(repo));
    assert.ok(schemaTok <= 600, `schemaTokens=${schemaTok} > 600`);
    assert.ok(totalTok <= 950, `residentTokens=${totalTok} > 950`);
  });
});
