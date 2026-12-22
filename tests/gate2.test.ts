import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, it } from 'node:test';
import { closeAllStores, openRepoStore } from '../src/adapters/sqlite-store.js';
import { ARCH_MAP_DEFAULT_BYTES, utf8Bytes } from '../src/core/budget.js';
import { invalidateSyncCache } from '../src/core/sync.js';
import { runArchMapTool } from '../src/tools/arch-map.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const FIXTURE_ROOT = path.join(REPO_ROOT, 'fixtures', 'mini-crm');

const tempDirs: string[] = [];

function makeTempEnv(): NodeJS.ProcessEnv {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'besra-g2-'));
  tempDirs.push(dir);
  return { ...process.env, BESRA_DATA_DIR: dir };
}

afterEach(() => {
  closeAllStores();
  invalidateSyncCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Gate 2 — Polyglot mini-CRM vertical slice & entity card', () => {
  it('returns the full Deal slice across SQL, PHP, TS, Android & AI in one <= 3.0 KB card in < 100 ms', async () => {
    const env = makeTempEnv();

    // Cold index build first
    const cold = await runArchMapTool({ mode: 'compact', cwd: FIXTURE_ROOT }, { env });
    assert.equal(cold.isError, false);

    // Warmed entity card query
    const t0 = performance.now();
    const res = await runArchMapTool({ mode: 'entity', target: 'Deal', cwd: FIXTURE_ROOT }, { env });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.isError, false);
    const bytes = utf8Bytes(res.text);
    assert.ok(bytes <= ARCH_MAP_DEFAULT_BYTES, `Entity card exceeded 3.0 KB: ${bytes} B\n${res.text}`);
    assert.ok(elapsedMs < 100, `Entity card took ${elapsedMs.toFixed(1)} ms (>= 100 ms)\n${res.text}`);

    // Verify all 5 vertical-slice layers are present in the single card
    assert.ok(res.text.includes('deals'), `Missing SQL deals table:\n${res.text}`);
    assert.ok(res.text.toLowerCase().includes('customer'), `Missing FK to customers:\n${res.text}`);
    assert.ok(res.text.includes('Deal.php'), `Missing PHP Deal model:\n${res.text}`);
    assert.ok(res.text.includes('DealService.php'), `Missing PHP DealService:\n${res.text}`);
    assert.ok(res.text.includes('DealDto'), `Missing TS/Android DealDto:\n${res.text}`);
    assert.ok(res.text.includes('DealDto.kt'), `Missing Android DealDto.kt:\n${res.text}`);
    assert.ok(
      res.text.includes('UPDATE_DEAL_TOOL') || res.text.includes('DEAL_ANALYSIS_OUTPUT_SCHEMA'),
      `Missing AI schema/tool:\n${res.text}`,
    );
    assert.ok(res.text.includes('/api/deals'), `Missing API route:\n${res.text}`);
  });

  it('flags PHP N+1 loop_io in arch_map(mode="flow") for loadOpenDealSummaries', async () => {
    const env = makeTempEnv();
    const res = await runArchMapTool(
      { mode: 'flow', target: 'loadOpenDealSummaries', cwd: FIXTURE_ROOT },
      { env },
    );
    assert.equal(res.isError, false);
    assert.ok(res.text.includes('LOOP_IO'), `Expected LOOP_IO warning in flow card:\n${res.text}`);
    assert.ok(res.text.includes('DealService.php'), `Expected DealService.php in flow card:\n${res.text}`);
  });

  it('returns cross-stack reuse matches for Deal via FTS5 + entities', async () => {
    const env = makeTempEnv();
    const res = await runArchMapTool({ mode: 'reuse', target: 'Deal', cwd: FIXTURE_ROOT }, { env });
    assert.equal(res.isError, false);
    assert.ok(res.text.includes('Existing Entities'), res.text);
    assert.ok(res.text.includes('001_init_crm.sql'), res.text);
    assert.ok(res.text.includes('deal.ts'), res.text);
    assert.ok(res.text.includes('DealDto.kt'), res.text);
  });

  it('resolves PHP PSR-4 imports and produces matching norm_ast_hash for cloned helpers', async () => {
    const env = makeTempEnv();
    await runArchMapTool({ mode: 'compact', cwd: FIXTURE_ROOT }, { env });
    const store = openRepoStore(FIXTURE_ROOT, { env });

    const psr4Edges = store.db
      .prepare(
        `SELECT src.rel_path AS src_path, dst.rel_path AS dst_path
         FROM edges e
         JOIN files src ON src.id = e.from_file_id
         JOIN files dst ON dst.id = e.to_file_id
         WHERE e.kind = 'imports' AND src.rel_path = 'php/src/Services/DealService.php'
         ORDER BY dst.rel_path`,
      )
      .all() as Array<{ src_path: string; dst_path: string }>;

    assert.deepEqual(
      psr4Edges.map((r) => r.dst_path),
      ['php/src/Models/Deal.php', 'php/src/Models/DealActivity.php'],
    );

    const scoreFns = store.db
      .prepare(
        `SELECT f.rel_path, s.name, s.norm_ast_hash, s.loc
         FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE s.name IN ('calculateWeightedDealScore', 'computePipelineDealScore')
         ORDER BY s.name`,
      )
      .all() as Array<{ rel_path: string; name: string; norm_ast_hash: string | null; loc: number }>;

    assert.equal(scoreFns.length, 2);
    assert.ok(scoreFns[0]!.norm_ast_hash, 'Expected norm_ast_hash on calculateWeightedDealScore');
    assert.equal(
      scoreFns[0]!.norm_ast_hash,
      scoreFns[1]!.norm_ast_hash,
      'Expected identical norm_ast_hash for cloned PHP scoring helpers',
    );
  });
});
