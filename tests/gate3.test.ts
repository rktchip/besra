import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { closeAllStores, openRepoStore } from '../src/adapters/sqlite-store.js';
import { runArchCheck } from '../src/checks/engine.js';
import { ARCH_MAP_DEFAULT_BYTES, utf8Bytes } from '../src/core/budget.js';
import { invalidateSyncCache } from '../src/core/sync.js';
import { runApplyEditsTool } from '../src/tools/apply-edits.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MINI_CRM = path.join(REPO_ROOT, 'fixtures', 'mini-crm');
const PB_CRM = path.join(REPO_ROOT, 'fixtures', 'pb-crm');

const tempDirs: string[] = [];

function makeTempEnv(): { env: NodeJS.ProcessEnv; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'besra-g3-'));
  tempDirs.push(dir);
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  return { env: { ...process.env, BESRA_DATA_DIR: dataDir }, dir };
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
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Gate 2.5 & Gate 3 — mini-CRM (SQL/PHP/TS/Android/AI)', () => {
  it('marks TS | null fields optional and deduplicates ORM FK edges with provenance', async () => {
    const { env } = makeTempEnv();
    const card = await runArchMapTool({ mode: 'entity', target: 'Deal', cwd: MINI_CRM }, { env });
    assert.equal(card.isError, false);
    assert.ok(utf8Bytes(card.text) <= ARCH_MAP_DEFAULT_BYTES, `Card bytes=${utf8Bytes(card.text)}`);

    // TS DealDto.expected_close_date must be optional (?)
    const tsLine = card.text.split('\n').find((l) => l.includes('[ts api_dto] DealDto'));
    assert.ok(tsLine && tsLine.includes('expected_close_date?'), `Expected optional expected_close_date?: ${tsLine}`);

    // Deduplicated FK edges with proper child -> parent direction & provenance
    assert.ok(
      card.text.includes('deals.customer_id -> customers.id'),
      `Expected canonical deals.customer_id -> customers.id:\n${card.text}`,
    );
    assert.ok(
      card.text.includes('deal_activities.deal_id -> deals.id'),
      `Expected fixed hasMany direction deal_activities.deal_id -> deals.id:\n${card.text}`,
    );
    assert.ok(!card.text.includes('deals.deal_id ->'), `Should not emit inverted hasMany edge:\n${card.text}`);
  });

  it('has 0 false positives on clean files and catches PHP loop_io + function_clone', async () => {
    const { env } = makeTempEnv();
    const cleanFiles = [
      'sql/001_init_crm.sql',
      'php/src/Models/Customer.php',
      'php/src/Models/Deal.php',
      'php/src/Models/DealActivity.php',
      'ts/src/dto/deal.ts',
      'ts/src/routes/deals.ts',
      'ts/src/ai/deal-tools.ts',
      'android/app/src/main/java/com/minicrm/data/CustomerEntity.kt',
      'android/app/src/main/java/com/minicrm/data/DealDto.kt',
      'android/app/src/main/java/com/minicrm/ui/DealScreen.kt',
      'android/app/src/main/java/com/minicrm/legacy/DealApiClient.java',
    ];
    const cleanReport = await runArchCheck(MINI_CRM, { scope: 'changed', changedFiles: cleanFiles, env });
    assert.equal(cleanReport.ok, true, `Unexpected false positives:\n${cleanReport.formatted}`);
    assert.equal(cleanReport.activeProviders.includes('pocketbase'), false);

    const fullReport = await runArchCheck(MINI_CRM, { scope: 'all', env });
    assert.equal(fullReport.ok, false);
    assert.ok(fullReport.findings.some((f) => f.rule === 'loop_io' && f.file.includes('DealService.php')));
    assert.ok(fullReport.findings.some((f) => f.rule === 'function_clone' && f.file.includes('ForecastService.php')));
  });

  it('catches cross-stack schema_drift (SQL -> PHP -> TS -> Android -> AI) on column rename', async () => {
    const { env, dir } = makeTempEnv();
    const repo = path.join(dir, 'mini-crm');
    copyDir(MINI_CRM, repo);

    const sqlFile = path.join(repo, 'sql', '001_init_crm.sql');
    fs.writeFileSync(sqlFile, fs.readFileSync(sqlFile, 'utf8').replace('amount_cents', 'value_cents'), 'utf8');

    const report = await runArchCheck(repo, { scope: 'changed', changedFiles: ['sql/001_init_crm.sql'], env });
    const drift = report.findings.filter((f) => f.rule === 'schema_drift' && f.message.includes('amount_cents'));
    assert.ok(drift.some((f) => f.file.includes('Deal.php')), `Missing PHP drift:\n${report.formatted}`);
    assert.ok(drift.some((f) => f.file.includes('deal.ts')), `Missing TS drift:\n${report.formatted}`);
    assert.ok(drift.some((f) => f.file.includes('CustomerEntity.kt')), `Missing Android Room drift:\n${report.formatted}`);
    assert.ok(drift.some((f) => f.file.includes('DealDto.kt')), `Missing Android DTO drift:\n${report.formatted}`);
    assert.ok(drift.some((f) => f.file.includes('deal-tools.ts')), `Missing AI schema drift:\n${report.formatted}`);
  });

  it('catches type_duplicate, cycle, parse_error, optional rules, and apply_edits delta check', async () => {
    const { env, dir } = makeTempEnv();
    const repo = path.join(dir, 'synth');
    fs.mkdirSync(path.join(repo, 'src', 'dto'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'dto', 'a.ts'),
      "import { b } from './b.js';\nexport interface AlphaDto { id: number; name: string; status: string; amount: number; }\nexport function a() { return b(); }\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'dto', 'b.ts'),
      "import { a } from './a.js';\nexport interface BetaDto { id: number; name: string; status: string; amount: number; }\nexport function b() { return a(); }\n",
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'src', 'broken.ts'), 'export function oops( { return 1;\n', 'utf8');

    const report = await runArchCheck(repo, { scope: 'all', env });
    assert.ok(report.findings.some((f) => f.rule === 'type_duplicate'), report.formatted);
    assert.ok(report.findings.some((f) => f.rule === 'cycle'), report.formatted);
    assert.ok(report.findings.some((f) => f.rule === 'parse_error'), report.formatted);
    assert.equal(report.findings.some((f) => f.rule === 'ratchet'), false, 'Optional rules must default OFF');

    // Enable optional ratchet rule via .besra.json
    fs.writeFileSync(
      path.join(repo, '.besra.json'),
      JSON.stringify({ optionalRules: ['ratchet'], ratchetMaxFindings: 1 }),
      'utf8',
    );
    const ratchetReport = await runArchCheck(repo, { scope: 'all', env });
    assert.ok(ratchetReport.findings.some((f) => f.rule === 'ratchet'), ratchetReport.formatted);

    // Verify 1-line delta check on apply_edits
    fs.writeFileSync(path.join(repo, 'src', 'ok.ts'), 'export function run() { return 1; }\n', 'utf8');
    const editRes = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [
          {
            path: 'src/ok.ts',
            hunks: [
              {
                target: 'return 1;',
                replacement: 'for (const x of [1]) { fetch("/api/" + x); }\n  return 1;',
              },
            ],
          },
        ],
      },
      { env },
    );
    assert.equal(editRes.isError, false);
    assert.ok(editRes.text.includes('loop_io'), `Expected loop_io in apply_edits delta:\n${editRes.text}`);
  });
});

describe('Gate 2.5 & Gate 3 — PocketBase fixture (pb-crm)', () => {
  it('reads pb_data/data.db read-only, renders meta_json in <= 3.0 KB, and excludes pb_data from batch_search', async () => {
    const { env } = makeTempEnv();
    const card = await runArchMapTool({ mode: 'entity', target: 'Deal', cwd: PB_CRM }, { env });
    assert.equal(card.isError, false);
    assert.ok(utf8Bytes(card.text) <= ARCH_MAP_DEFAULT_BYTES, `Card bytes=${utf8Bytes(card.text)}`);
    assert.ok(card.text.includes('tier=pb_data/data.db'), card.text);
    assert.ok(card.text.includes('stage=['), card.text);
    assert.ok(card.text.includes('expand=[customer_id]'), card.text);
    assert.ok(card.text.includes('deals.customer_id -> customers.id'), card.text);

    const search = await runBatchSearchTool(
      { cwd: PB_CRM, queries: [{ type: 'glob', pattern: '*' }] },
      { defaultCwd: PB_CRM },
    );
    assert.equal(search.text.includes('pb_data/'), false, `batch_search leaked pb_data:\n${search.text}`);
  });

  it('falls back cleanly from pb_data/data.db -> pb_schema.json -> pb_migrations/*.js', async () => {
    const { env, dir } = makeTempEnv();
    const repo = path.join(dir, 'pb-fallback');
    copyDir(PB_CRM, repo);

    // Tier 2: remove pb_data/data.db -> reads pb_schema.json
    fs.rmSync(path.join(repo, 'pb_data'), { recursive: true, force: true });
    const tier2Card = await runArchMapTool({ mode: 'entity', target: 'Deal', cwd: repo }, { env });
    assert.ok(tier2Card.text.includes('tier=pb_schema.json'), tier2Card.text);

    // Tier 3: remove pb_schema.json and add pb_migrations/001_deals.js
    closeAllStores();
    invalidateSyncCache();
    fs.unlinkSync(path.join(repo, 'pb_schema.json'));
    fs.mkdirSync(path.join(repo, 'pb_migrations'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'pb_migrations', '001_deals.js'),
      `migrate((app) => {\n  const collection = new Collection({\n    id: "pb_deals_mig",\n    name: "deals",\n    type: "base",\n    listRule: "@request.auth.id != ''",\n    viewRule: "@request.auth.id != ''",\n    fields: [{ name: "title", type: "text", required: true }]\n  });\n});\n`,
      'utf8',
    );
    const store = openRepoStore(repo, { env });
    store.db.exec('DELETE FROM files; DELETE FROM symbols_fts;');
    const tier3Card = await runArchMapTool({ mode: 'entity', target: 'Deal', cwd: repo }, { env });
    assert.ok(tier3Card.text.includes('tier=pb_migrations'), tier3Card.text);
  });

  it('catches pb_schema_drift, pb_expand_rule_risk, and pb_loop_io with 0 false positives on clean client', async () => {
    const { env } = makeTempEnv();
    const clean = await runArchCheck(PB_CRM, {
      scope: 'changed',
      changedFiles: ['src/client/clean-deals.ts'],
      env,
    });
    assert.equal(clean.ok, true, `Unexpected false positive on clean-deals.ts:\n${clean.formatted}`);
    assert.ok(clean.activeProviders.includes('pocketbase'));

    const risky = await runArchCheck(PB_CRM, {
      scope: 'changed',
      changedFiles: ['src/client/deals-risky.ts'],
      env,
    });
    assert.ok(risky.findings.some((f) => f.rule === 'pb_schema_drift'), risky.formatted);
    assert.ok(risky.findings.some((f) => f.rule === 'pb_expand_rule_risk'), risky.formatted);
    assert.ok(risky.findings.some((f) => f.rule === 'pb_loop_io'), risky.formatted);
  });
});
