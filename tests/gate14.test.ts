import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { closeAllStores, openRepoStore } from '../src/adapters/sqlite-store.js';
import { estimateTokens } from '../src/core/budget.js';
import { resolveAllowNativeBinary } from '../src/core/config.js';
import { ensureRepoSynced } from '../src/core/sync.js';
import {
  buildSessionStartSnapshot,
  createBesraMcpServer,
  getBesraToolDefinitions,
  loadAgentsTemplate,
} from '../src/mcp/server.js';
import { queryLinkedTests } from '../src/store/queries.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { detectProjectCheckProviders, runChecksTool } from '../src/tools/run-checks.js';

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(repo: string): void {
  execFileSync('git', ['init', '-q'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@besra.local'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Besra Test'], { cwd: repo, windowsHide: true });
}

after(() => {
  closeAllStores();
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Gate 14 — Pure-SQLite Intent Search, test_runs Proof, Cross-OS Providers & ALLOW_NATIVE_BINARY', () => {
  it('resolves intent queries via Porter-stemmed FTS5 + camelCase/snake_case splitting at 0 native cost', async () => {
    const repo = mkTmp('besra-g14-intent-');
    const dataDir = mkTmp('besra-g14-intent-db-');
    fs.mkdirSync(path.join(repo, 'src', 'auth'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'auth', 'token_manager.ts'),
      `export function refreshAuthToken(userId: string): string {\n  return 'jwt_' + userId;\n}\nexport class SessionValidator {}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'billing', 'invoice.ts').replace('billing', 'auth'),
      `export function calculateTax(amount: number): number { return amount * 0.1; }\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'docs', 'ARCHITECTURE.md'),
      `# Authentication Flow\n\nTokens rotate automatically via refreshAuthToken on 401.\n`,
      'utf8',
    );

    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    const res = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'intent', pattern: 'refreshing authentication tokens' }] },
      { env },
    );
    assert.equal(res.isError, false);
    assert.match(res.text, /\[intent\] refreshing authentication tokens \(Porter FTS5 \+ identifier-split BM25\)/);
    assert.match(res.text, /src\/auth\/token_manager\.ts/);
    assert.match(res.text, /docs\/ARCHITECTURE\.md/);
  });

  it('records test_runs pass/fail and marks badges stale after source mutations', async () => {
    const repo = mkTmp('besra-g14-runs-');
    const dataDir = mkTmp('besra-g14-runs-db-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'widget.ts'), 'export function buildWidget(n: number) { return n + 1; }\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'tests', 'widget.test.ts'),
      `import { buildWidget } from '../src/widget.js';\nif (buildWidget(1) !== 2) throw new Error('bad');\n`,
      'utf8',
    );
    initGitRepo(repo);
    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, windowsHide: true });

    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    await ensureRepoSynced(repo, { env });

    const passCmd = process.execPath + ' -e "process.exit(0)" tests/widget.test.ts';
    const passRes = await runChecksTool(
      { cwd: repo, commands: [{ name: 'widget', command: passCmd }] },
      { env },
    );
    assert.equal(passRes.isError, false);

    const store = openRepoStore(repo, { env });
    const srcFile = store.db
      .prepare('SELECT id, rel_path FROM files WHERE rel_path = ?')
      .get('src/widget.ts') as { id: number; rel_path: string } | undefined;
    assert.ok(srcFile);
    const freshBadges = queryLinkedTests(store, [srcFile.id], [srcFile.rel_path], ['buildWidget'], [], 5);
    assert.ok(freshBadges.some((b) => b.includes('tests/widget.test.ts') && /\[PASS @ [0-9a-f]{7}\]/.test(b)));
    assert.ok(freshBadges.every((b) => !b.includes('; stale')));

    // Mutate tracked code -> tree stamp changes -> recorded run becomes stale
    fs.writeFileSync(path.join(repo, 'src', 'widget.ts'), 'export function buildWidget(n: number) { return n + 200; }\n', 'utf8');
    const staleBadges = queryLinkedTests(store, [srcFile.id], [srcFile.rel_path], ['buildWidget'], [], 5);
    assert.ok(staleBadges.some((b) => b.includes('tests/widget.test.ts') && /\[PASS @ [0-9a-f]{7}; stale\]/.test(b)));

    // Failing run overwrites status to FAIL
    const failCmd = process.execPath + ' -e "process.exit(1)" tests/widget.test.ts';
    const failRes = await runChecksTool(
      { cwd: repo, commands: [{ name: 'widget-fail', command: failCmd }] },
      { env },
    );
    assert.equal(failRes.isError, true);
    const failBadges = queryLinkedTests(store, [srcFile.id], [srcFile.rel_path], ['buildWidget'], [], 5);
    assert.ok(failBadges.some((b) => b.includes('tests/widget.test.ts') && /\[FAIL @ [0-9a-f]{7}\]/.test(b)));
  });

  it('auto-detects cross-OS compile/test providers (CMake, CTest, venv pytest, tsc, go, cargo)', () => {
    const repo = mkTmp('besra-g14-prov-');
    fs.mkdirSync(path.join(repo, 'build'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    const venvBinDir = process.platform === 'win32' ? path.join(repo, '.venv', 'Scripts') : path.join(repo, '.venv', 'bin');
    fs.mkdirSync(venvBinDir, { recursive: true });
    fs.writeFileSync(path.join(venvBinDir, process.platform === 'win32' ? 'pytest.exe' : 'pytest'), '', 'utf8');
    fs.writeFileSync(path.join(repo, 'build', 'CMakeCache.txt'), '# cache\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'build', 'CTestTestfile.cmake'), '# tests\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'pytest.ini'), '[pytest]\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'go.mod'), 'module example.com/test\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname="x"\nversion="0.1.0"\n', 'utf8');

    const ids = detectProjectCheckProviders(repo).map((p) => p.id);
    for (const expected of ['cmake', 'ctest', 'pytest', 'tsc', 'go', 'cargo']) {
      assert.ok(ids.includes(expected), `expected provider ${expected} in [${ids.join(', ')}]`);
    }
  });

  it('enforces ALLOW_NATIVE_BINARY=false strict zero-native-binary mode and preserves resident MCP token budgets', async () => {
    assert.equal(resolveAllowNativeBinary(undefined, {}), true);
    assert.equal(resolveAllowNativeBinary(undefined, { ALLOW_NATIVE_BINARY: 'false' }), false);
    assert.equal(resolveAllowNativeBinary(true, { ALLOW_NATIVE_BINARY: 'false' }), true);
    assert.equal(resolveAllowNativeBinary(false, { ALLOW_NATIVE_BINARY: 'true' }), false);

    const repo = mkTmp('besra-g14-nonative-');
    const dataDir = mkTmp('besra-g14-nonative-db-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const pureJsFlag = 42;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), '{}\n', 'utf8');

    const env = { ...process.env, BESRA_DATA_DIR: dataDir, ALLOW_NATIVE_BINARY: 'false' };

    // batch_search uses Node fallback and still finds matches cleanly
    const searchRes = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'text', pattern: 'pureJsFlag' }] },
      { env },
    );
    assert.equal(searchRes.isError, false);
    assert.match(searchRes.text, /src\/app\.ts/);

    // run_checks skips external compile/test binaries and runs only static WASM arch_check
    const checkRes = await runChecksTool(
      {
        cwd: repo,
        compile: true,
        affectedTests: true,
        commands: [{ name: 'should-skip', command: 'echo SHOULD_NOT_EXECUTE' }],
      },
      { env },
    );
    assert.match(checkRes.text, /ALLOW_NATIVE_BINARY=false/);
    assert.doesNotMatch(checkRes.text, /SHOULD_NOT_EXECUTE/);

    // Server constructs cleanly with allowNativeBinary=false and stays under tight schema/resident budgets
    const srv = createBesraMcpServer({ defaultCwd: repo, env, fastKernel: true, allowNativeBinary: false });
    assert.ok(srv);

    const defs = getBesraToolDefinitions({ readOnly: false });
    const schemaTokens = estimateTokens(JSON.stringify(defs));
    const agentsTokens = estimateTokens(loadAgentsTemplate());
    const snapTokens = estimateTokens(buildSessionStartSnapshot(repo));
    const totalTokens = schemaTokens + agentsTokens + snapTokens;
    assert.ok(schemaTokens <= 600, `Expected schema tokens <= 600, got ${schemaTokens}`);
    assert.ok(totalTokens <= 950, `Expected total resident tokens <= 950, got ${totalTokens}`);
  });
});
