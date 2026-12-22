import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { closeAllStores } from '../src/adapters/sqlite-store.js';
import { runArchCheck } from '../src/checks/engine.js';
import { runBesraDoctor } from '../src/cli/doctor.js';
import { ARCH_MAP_DEFAULT_BYTES, estimateTokens, utf8Bytes } from '../src/core/budget.js';
import { invalidateSyncCache } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';
import { runApplyEditsTool } from '../src/tools/apply-edits.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { condenseCheckOutput } from '../src/tools/check-condenser.js';
import { runReadSlicesTool } from '../src/tools/read-slices.js';
import { runChecksTool } from '../src/tools/run-checks.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MINI_CRM = path.join(REPO_ROOT, 'fixtures', 'mini-crm');
const POLYGLOT_LIB = path.join(REPO_ROOT, 'fixtures', 'polyglot-lib');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeTempEnv(): { env: NodeJS.ProcessEnv; dataDir: string } {
  const dataDir = makeTempDir('besra-g6-data-');
  return { env: { ...process.env, BESRA_DATA_DIR: dataDir }, dataDir };
}

afterEach(() => {
  closeAllStores();
  invalidateSyncCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Gate 6.0 — Concurrent besra doctor race fix', () => {
  it('runs 3 parallel besra doctor calls against the same data_dir with zero races', async () => {
    const { env } = makeTempEnv();
    const results = await Promise.all([
      runBesraDoctor({ cwd: POLYGLOT_LIB, env }),
      runBesraDoctor({ cwd: MINI_CRM, env }),
      runBesraDoctor({ cwd: POLYGLOT_LIB, env }),
    ]);
    for (const r of results) {
      assert.equal(r.ok, true, r.lines.join('\n'));
      assert.ok(r.lines.some((l) => l.includes('writable OK')), r.lines.join('\n'));
    }
  });
});

describe('Gate 6A & 6B — Docs, Decisions, doc_drift, path, file skeleton & Runtime Manifest', () => {
  it('surfaces decisions first in docs mode, enriches entity/flow cards with Why/Docs & Linked Tests', async () => {
    const { env } = makeTempEnv();

    const docs = await runArchMapTool({ mode: 'docs', cwd: MINI_CRM }, { env });
    assert.equal(docs.isError, false);
    assert.ok(utf8Bytes(docs.text) <= ARCH_MAP_DEFAULT_BYTES, `docs bytes=${utf8Bytes(docs.text)}`);
    const decIdx = docs.text.indexOf('.besra/decisions.md');
    const wfIdx = docs.text.indexOf('docs/workflows/deals.md');
    assert.ok(decIdx >= 0 && wfIdx > decIdx, `Expected decisions.md before workflows/deals.md:\n${docs.text}`);
    assert.ok(docs.text.includes('[deprecated]'), `Expected [deprecated] label in docs mode:\n${docs.text}`);

    const deal = await runArchMapTool({ mode: 'entity', target: 'Deal', cwd: MINI_CRM }, { env });
    assert.equal(deal.isError, false);
    assert.ok(utf8Bytes(deal.text) <= ARCH_MAP_DEFAULT_BYTES, `Deal bytes=${utf8Bytes(deal.text)}\n${deal.text}`);
    assert.ok(deal.text.includes('## Why / Docs'), `Missing Why / Docs:\n${deal.text}`);
    assert.ok(deal.text.includes('[extracted]'), `Expected [extracted] doc link:\n${deal.text}`);
    assert.equal(deal.text.includes('legacy-deprecated.md'), false, `Deprecated doc leaked into entity card:\n${deal.text}`);
    assert.ok(deal.text.includes('## Linked Tests'), `Missing Linked Tests:\n${deal.text}`);
    assert.ok(deal.text.includes('deals.test.ts'), `Expected deals.test.ts:\n${deal.text}`);

    const flow = await runArchMapTool({ mode: 'flow', target: 'loadOpenDealSummaries', cwd: MINI_CRM }, { env });
    assert.equal(flow.isError, false);
    assert.ok(utf8Bytes(flow.text) <= ARCH_MAP_DEFAULT_BYTES);
    assert.ok(flow.text.includes('## Why / Docs'), `Missing Why / Docs in flow:\n${flow.text}`);
    assert.equal(flow.text.includes('legacy-deprecated.md'), false);
  });

  it('catches doc_drift on broken explicit links while ignoring casual prose and deprecated docs', async () => {
    const repo = makeTempDir('besra-g6-drift-');
    const { env } = makeTempEnv();
    fs.cpSync(MINI_CRM, repo, { recursive: true });

    // Clean copy has 0 doc_drift findings (deprecated doc's broken link is ignored).
    const clean = await runArchCheck(repo, { scope: 'all', env });
    assert.deepEqual(
      clean.findings.filter((f) => f.rule === 'doc_drift'),
      [],
      clean.formatted,
    );

    // Delete explicitly linked PHP file and add a casual backticked mention of a missing word.
    fs.unlinkSync(path.join(repo, 'php', 'src', 'Services', 'DealService.php'));
    fs.writeFileSync(
      path.join(repo, 'docs', 'workflows', 'deals.md'),
      fs.readFileSync(path.join(repo, 'docs', 'workflows', 'deals.md'), 'utf8') + '\nMention `NonExistentProseToken` casually.\n',
      'utf8',
    );
    const drifted = await runArchCheck(repo, { scope: 'all', env });
    const docFindings = drifted.findings.filter((f) => f.rule === 'doc_drift');
    assert.ok(docFindings.some((f) => f.message.includes('DealService.php')), drifted.formatted);
    assert.equal(docFindings.some((f) => f.message.includes('NonExistentProseToken')), false, drifted.formatted);
  });

  it('returns shortest cross-stack path (<= 1.5 KB) and AST file skeleton (<= 2.5 KB)', async () => {
    const { env } = makeTempEnv();

    const pathCard = await runArchMapTool({ mode: 'path', target: 'DealScreen -> deals', cwd: MINI_CRM }, { env });
    assert.equal(pathCard.isError, false);
    assert.ok(utf8Bytes(pathCard.text) <= 1536, `path bytes=${utf8Bytes(pathCard.text)}`);
    assert.ok(pathCard.text.includes('Weakest hop confidence:'), pathCard.text);
    assert.ok(/extracted|inferred/.test(pathCard.text), pathCard.text);

    const skel = await runArchMapTool(
      { mode: 'file', target: 'php/src/Services/DealService.php', cwd: MINI_CRM },
      { env },
    );
    assert.equal(skel.isError, false);
    assert.ok(utf8Bytes(skel.text) <= 2560, `file skeleton bytes=${utf8Bytes(skel.text)}`);
    assert.ok(skel.text.includes('## Imports'), skel.text);
    assert.ok(skel.text.includes('loadOpenDealSummaries'), skel.text);
    assert.ok(skel.text.includes('calculateWeightedDealScore'), skel.text);
    // Must NOT dump raw method body code.
    assert.equal(skel.text.includes('$engagementPoints = min'), false, skel.text);
  });

  it('extracts OpenAPI and GraphQL contracts cleanly', async () => {
    const repo = makeTempDir('besra-g6-api-');
    const { env } = makeTempEnv();
    fs.writeFileSync(
      path.join(repo, 'openapi.json'),
      JSON.stringify({
        openapi: '3.0.0',
        paths: { '/v1/invoices': { get: { operationId: 'listInvoices' } } },
        components: { schemas: { Invoice: { required: ['id'], properties: { id: { type: 'string' }, total: { type: 'number' } } } } },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'schema.graphql'),
      'type Query {\n  order(id: ID!): Order\n}\ntype Order {\n  id: ID!\n  note: String\n}\n',
      'utf8',
    );

    const compact = await runArchMapTool({ mode: 'compact', cwd: repo }, { env });
    assert.equal(compact.isError, false);
    assert.ok(compact.text.includes('openapi=1'), compact.text);
    assert.ok(compact.text.includes('graphql=1'), compact.text);
    assert.ok(compact.text.includes('/v1/invoices'), compact.text);
    assert.ok(compact.text.includes('Query.order'), compact.text);
  });

  it('surfaces Runtime Manifest from .env.example and NEVER reads/leaks real .env secrets', async () => {
    const repo = makeTempDir('besra-g6-env-');
    const { env } = makeTempEnv();
    fs.cpSync(MINI_CRM, repo, { recursive: true });
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET_API_KEY=supersecret\nDB_PASSWORD=topsecret\n', 'utf8');

    const compact = await runArchMapTool({ mode: 'compact', cwd: repo }, { env });
    assert.equal(compact.isError, false);
    assert.ok(compact.text.includes('## Runtime Manifest'), compact.text);
    assert.ok(compact.text.includes('zod 3.23'), compact.text);
    assert.ok(compact.text.includes('DATABASE_URL'), compact.text);
    assert.equal(compact.text.includes('supersecret'), false);
    assert.equal(compact.text.includes('SECRET_API_KEY'), false);

    const search = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'text', pattern: 'supersecret' }] },
      { defaultCwd: repo },
    );
    assert.equal(search.text.includes('SECRET_API_KEY'), false);
    assert.equal(search.text.includes('(no matches)'), true, search.text);

    const readEnv = await runReadSlicesTool(
      { cwd: repo, lineRanges: ['.env:1-5'] },
      { defaultCwd: repo },
    );
    assert.equal(readEnv.text.includes('supersecret'), false);
    assert.ok(readEnv.text.includes('blocked secret env file'), readEnv.text);
  });
});

describe('Gate 6C — Condenser, Generated Guard, Closest-Match, Churn Telemetry & Budgets', () => {
  it('condenses noisy multi-KB failure output by >= 60% while keeping repo lines and raw: true bypass', async () => {
    const noisyLines: string[] = [
      '\x1b[36mTAP version 13\x1b[0m',
      '> app@1.0.0 test',
    ];
    for (let i = 1; i <= 40; i++) {
      noisyLines.push(`\x1b[32mok ${i} - passing spec #${i}\x1b[0m`);
      noisyLines.push('  ---');
      noisyLines.push('  duration_ms: 1.2');
      noisyLines.push("  type: 'test'");
      noisyLines.push('  ...');
    }
    for (let i = 0; i < 6; i++) {
      noisyLines.push("src/service.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.");
    }
    noisyLines.push('\x1b[31mnot ok 41 - computes invoice total\x1b[0m');
    noisyLines.push('  AssertionError: Expected 100 to equal 200');
    noisyLines.push('    at computeTotal (src/invoice.ts:42:10)');
    for (let i = 0; i < 12; i++) {
      noisyLines.push(`    at runner (node_modules/vitest/dist/chunk-${i}.js:${i}:1)`);
    }
    const rawNoisy = noisyLines.join('\n');
    const condensed = condenseCheckOutput(rawNoisy);
    assert.ok(condensed.reductionPct >= 60, `Expected >= 60% reduction, got ${condensed.reductionPct}%`);
    assert.equal(condensed.text.includes('\x1b['), false);
    assert.ok(condensed.text.includes('(x6)'), condensed.text);
    assert.ok(condensed.text.includes('src/invoice.ts:42:10'), condensed.text);
    assert.ok(condensed.text.includes('Expected 100 to equal 200'), condensed.text);
    assert.ok(condensed.text.includes('[... 12 external frames]'), condensed.text);

    // Verify runChecksTool raw: true bypass preserves uncondensed failure output.
    const tmp = makeTempDir('besra-g6-raw-');
    const rawRes = await runChecksTool(
      {
        cwd: tmp,
        raw: true,
        commands: [{ name: 'fail', command: 'node -e "console.log(\'ok 1 - pass\'); console.log(\'FAIL here\'); process.exit(1)"' }],
      },
      { defaultCwd: tmp },
    );
    assert.equal(rawRes.isError, true);
    assert.ok(rawRes.text.includes('ok 1 - pass'), rawRes.text);
  });

  it('skips lockfiles, minified, and @generated files by default unless includeGenerated: true', async () => {
    const repo = makeTempDir('besra-g6-gen-');
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export const NEEDLE = "find-me";\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'package-lock.json'), '{"name":"NEEDLE"}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'gen.ts'), '// @generated DO NOT EDIT\nexport const NEEDLE = "gen";\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app.min.js'), 'const NEEDLE="min";\n', 'utf8');

    const defaultSearch = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'text', pattern: 'NEEDLE', outputMode: 'files_with_matches' }] },
      { defaultCwd: repo },
    );
    assert.ok(defaultSearch.text.includes('app.ts'), defaultSearch.text);
    assert.equal(defaultSearch.text.includes('package-lock.json'), false, defaultSearch.text);
    assert.equal(defaultSearch.text.includes('gen.ts'), false, defaultSearch.text);
    assert.equal(defaultSearch.text.includes('app.min.js'), false, defaultSearch.text);
    assert.ok(defaultSearch.text.includes('[skipped'), defaultSearch.text);

    const optInSearch = await runBatchSearchTool(
      { cwd: repo, includeGenerated: true, queries: [{ type: 'text', pattern: 'NEEDLE', outputMode: 'files_with_matches' }] },
      { defaultCwd: repo },
    );
    assert.ok(optInSearch.text.includes('gen.ts'), optInSearch.text);

    const lockSkip = await runReadSlicesTool(
      { cwd: repo, lineRanges: ['package-lock.json:1-2', 'app.min.js:1-2', 'gen.ts:1-2'] },
      { defaultCwd: repo },
    );
    assert.ok(lockSkip.text.includes('package-lock.json (lockfile)'), lockSkip.text);
    assert.ok(lockSkip.text.includes('app.min.js (minified)'), lockSkip.text);
    assert.ok(lockSkip.text.includes('gen.ts (generated_header)'), lockSkip.text);
    const sliceInclude = await runReadSlicesTool(
      { cwd: repo, includeGenerated: true, lineRanges: ['package-lock.json:1-2', 'gen.ts:1-2'] },
      { defaultCwd: repo },
    );
    assert.ok(sliceInclude.text.includes('NEEDLE'), sliceInclude.text);
  });

  it('returns <= 12-line closest-match window on hunk mismatch and emits churn telemetry on success', async () => {
    const repo = makeTempDir('besra-g6-edit-');
    const { env } = makeTempEnv();
    const file = path.join(repo, 'calc.ts');
    const initial = Array.from({ length: 20 }, (_, i) => `export const val${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(file, initial, 'utf8');

    const fail = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [{ path: 'calc.ts', hunks: [{ target: 'export const val10 = 999;', replacement: 'export const val10 = 100;' }] }],
      },
      { defaultCwd: repo, env },
    );
    assert.equal(fail.isError, true);
    assert.equal(fs.readFileSync(file, 'utf8'), initial, 'atomic rollback must preserve original file');
    assert.ok(fail.text.includes('[closest-match calc.ts:'), fail.text);
    const snippetLines = fail.text.split('[closest-match')[1]!.split('\n').slice(1).filter((l) => /^L\d+:/.test(l));
    assert.ok(snippetLines.length > 0 && snippetLines.length <= 12, `Expected <=12 lines, got ${snippetLines.length}`);

    const ok = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [{ path: 'calc.ts', hunks: [{ target: 'export const val10 = 10;', replacement: 'export const val10 = 100;' }] }],
      },
      { defaultCwd: repo, env },
    );
    assert.equal(ok.isError, false);
    assert.ok(/\[delta\] \+1\/-1 LOC \(1 files\)/.test(ok.text), ok.text);

    // Trigger > 150 net LOC high-churn warning.
    const bigLines = Array.from({ length: 165 }, (_, i) => `export const extra${i} = ${i};`).join('\n') + '\n';
    const big = await runApplyEditsTool(
      { cwd: repo, edits: [{ path: 'big.ts', create: bigLines }] },
      { defaultCwd: repo, env },
    );
    assert.equal(big.isError, false);
    assert.ok(big.text.includes('WARN: high churn'), big.text);
  });

  it('keeps 5 MCP tools (4 readonly), resident budget <= 2,800 tokens, and empty stderr', async () => {
    const full = getBesraToolDefinitions({ readOnly: false });
    const ro = getBesraToolDefinitions({ readOnly: true });
    assert.equal(full.length, 5);
    assert.equal(ro.length, 4);

    const tpl = loadAgentsTemplate();
    assert.ok(utf8Bytes(tpl) <= 2200, `AGENTS.template.md=${utf8Bytes(tpl)} B`);
    const snap = buildSessionStartSnapshot(MINI_CRM);
    const residentTokens = estimateTokens(JSON.stringify(full)) + estimateTokens(tpl) + estimateTokens(snap);
    assert.ok(residentTokens <= 2800, `residentTokens=${residentTokens} > 2800`);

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
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gate6', version: '1' } },
      }) + '\n',
    );
    await new Promise<void>((resolve) => {
      child.stdout.once('data', () => resolve());
    });
    child.stdin.end();
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    assert.equal(stderr, '', `Expected empty MCP stderr, got: ${stderr}`);
  });
});
