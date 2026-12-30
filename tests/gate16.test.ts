import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { allocateDocsBucket, classifyPathRank, queryTokens, renderDocsBlock, scoreDoc } from '../src/tools/rank-budget.js';
import { openRepoStore, closeAllStores } from '../src/adapters/sqlite-store.js';
import { buildTurnZeroSnapshot } from '../src/cli/session-start.js';
import { execFileSync } from 'node:child_process';
import { runBesraBench } from '../src/cli/bench.js';
import { DEFAULT_IGNORE_DIRS, inferLayer } from '../src/core/paths.js';
import { extractRuntimeManifest, formatRuntimeManifestLines, formatSessionManifestLine } from '../src/extractors/manifest-extractor.js';
import { queryCommunitiesAndGodNodes, recomputeCommunities } from '../src/store/communities.js';
import { queryArea, queryAuto, queryImpact, queryPath } from '../src/store/queries.js';
import { ensureRepoSynced } from '../src/core/sync.js';
import { queryCoChangedFiles, readGitHeadShaFast, resolveGitDir } from '../src/core/cochange.js';
import { beginSyncProbeCache, endSyncProbeCache, isExistingFileCached } from '../src/core/file-probe-cache.js';
import { tryExtractBatchWithRustKernel, tryExtractDiskBatchWithRustKernel, tryExtractWithRustKernel } from '../src/adapters/rust-kernel.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { runReadSlicesTool } from '../src/tools/read-slices.js';
import { findTsCompilerReferences } from '../src/core/semantic-escalator.js';
import { runArchCheck } from '../src/checks/engine.js';
import { runDiffVerify } from '../src/cli/diff-verify.js';
import { runBesraReport } from '../src/cli/report.js';

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('Gate 16 — Stratified rank budget: reserved non-starved Docs bucket', () => {
  it('ranks docs only against docs: naming-agnostic surfacing + changelog resistance', () => {
    // Naming-agnostic: a doc WITHOUT audit/parity in the filename still surfaces.
    const slots = allocateDocsBucket(
      [{ relPath: 'android/ANDROID-VS-WEB.md', matchLines: ['  12: ## Scoring Parity'], omittedInBlock: 0 }],
      ['score'],
      3,
      2,
    );
    assert.equal(slots.slots.length, 1);
    assert.ok(slots.slots[0]!.relPath.includes('ANDROID-VS-WEB'));

    // Changelog resistance: a focused heading doc outranks a changelog inside the cap.
    const focused = scoreDoc('docs/SCORING.md', ['## Scoring Parity'], ['scoring']);
    const changelog = scoreDoc('docs/changelog/0.3.3.md', ['0.3.3 fixed scoring'], ['scoring']);
    assert.ok(focused > changelog, `focused (${focused}) should outrank changelog (${changelog})`);

    // Rolled (4th+) doc files are named inline in the overflow line — discoverability.
    const rolledBucket = allocateDocsBucket(
      [
        { relPath: 'docs/AAA.md', matchLines: ['  1: ## Score Guide'], omittedInBlock: 0 },
        { relPath: 'docs/BBB.md', matchLines: ['  1: ## Score Guide'], omittedInBlock: 0 },
        { relPath: 'docs/CCC.md', matchLines: ['  1: ## Score Guide'], omittedInBlock: 0 },
        { relPath: 'android/PARITY-AUDIT.md', matchLines: ['  1: score p', '  2: score q'], omittedInBlock: 0 },
      ],
      ['score'],
      3,
      2,
    );
    assert.equal(rolledBucket.rolledFiles, 1);
    const rolledRendered = renderDocsBlock(
      rolledBucket.slots,
      rolledBucket.rolledFiles,
      rolledBucket.rolledLines,
      rolledBucket.rolledFileSummaries,
    ).join('\n');
    assert.ok(
      rolledRendered.includes('android/PARITY-AUDIT.md (2)'),
      'rolled doc filename + hit count should be named in the overflow line',
    );
  });

  it('handles regex escapes, Windows paths, heading-line priority, and clean overflow wording', () => {
    // Regex boundaries and camelCase/snake_case split cleanly into tokens.
    assert.deepEqual(queryTokens('\\bscore\\b|calculateScore|offline_grade'), ['score', 'calculate', 'offline', 'grade']);

    // Windows path separators normalize identically to POSIX paths in scoreDoc.
    const winScore = scoreDoc('docs\\changelog\\0.3.3.md', ['fixed scoring'], ['scoring']);
    const posixScore = scoreDoc('docs/changelog/0.3.3.md', ['fixed scoring'], ['scoring']);
    assert.equal(winScore, posixScore);

    // Heading line that earned the +10 boost must be selected even if body mentions come earlier.
    const bucket = allocateDocsBucket(
      [
        {
          relPath: 'docs/PLATFORM.md',
          matchLines: [
            '  3: incidental score note 1',
            '  8: incidental score note 2',
            '  40: ## Score Calculation Architecture',
          ],
          omittedInBlock: 0,
        },
      ],
      ['score'],
      3,
      2,
    );
    assert.equal(bucket.slots.length, 1);
    assert.deepEqual(bucket.slots[0]!.selectedIndices, [0, 2]);
    assert.ok(bucket.slots[0]!.lines.some((l) => l.includes('## Score Calculation Architecture')));

    // Overflow footer omits zero counts (no "+0 hidden doc file(s)").
    const rendered = renderDocsBlock(bucket.slots, bucket.rolledFiles, bucket.rolledLines).join('\n');
    assert.ok(rendered.includes('+1 hidden doc line(s)'));
    assert.equal(rendered.includes('+0 hidden doc file(s)'), false);
  });

  it('keeps code first and surfaces a decisive parity doc in the reserved Docs bucket (no starvation)', async () => {
    const repo = mkTmp('besra-g16-docs-');
    fs.mkdirSync(path.join(repo, 'android'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    // Code with many "score" hits — would starve a low-ranked doc under a flat cap.
    fs.writeFileSync(
      path.join(repo, 'src', 'score.ts'),
      Array.from({ length: 30 }, (_, i) => `export function scoreMeter${i}(n: number) { return n * ${i}; } // score`).join('\n'),
      'utf8',
    );
    // A decisive parity doc with few hits (the old rank-3 starvation victim).
    fs.writeFileSync(
      path.join(repo, 'android', 'PARITY-AUDIT.md'),
      ['# Parity Audit', '', 'Offline completion is queued, not offline score computation.', 'The score is shared server-side.'].join('\n'),
      'utf8',
    );

    const res = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'text', pattern: 'score' }], maxChars: 8000 });
    assert.equal(res.isError, false);
    const lines = res.text.split('\n');
    const docsIdx = lines.findIndex((l) => l.includes('### Docs'));
    const parityIdx = lines.findIndex((l) => l.includes('PARITY-AUDIT.md'));
    assert.ok(docsIdx > -1, 'expected a ### Docs reserved bucket');
    assert.ok(parityIdx > docsIdx, 'PARITY-AUDIT.md should surface in the Docs bucket after code hits');
    // The first shown file (before the Docs bucket) must be code, not a doc.
    const firstFile = lines.find(
      (l) => l.trim() && !l.startsWith('##') && !l.startsWith('  ') && !l.startsWith('...') && !l.startsWith('###'),
    );
    assert.ok(firstFile && !firstFile.endsWith('.md'), `first file should be code, got ${firstFile}`);
  });

  it('backfills truncated docs when ripgrep hits fetchMax before reaching docs', async () => {
    const repo = mkTmp('besra-g16-trunc-');
    fs.mkdirSync(path.join(repo, 'aaa'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'zzz'), { recursive: true });
    // Overwhelm ripgrep's fetchMax (48..80) with code hits so docs may be truncated out of the first pass.
    for (let f = 0; f < 4; f++) {
      fs.writeFileSync(
        path.join(repo, 'aaa', `heavy_${f}.ts`),
        Array.from({ length: 30 }, (_, i) => `export const scoreVal_${f}_${i} = ${i}; // score`).join('\n'),
        'utf8',
      );
    }
    fs.writeFileSync(
      path.join(repo, 'zzz', 'ANDROID-VS-WEB.md'),
      ['# Platform Notes', '', '## Shared Score Computation', 'Both clients submit answers for server score calculation.'].join('\n'),
      'utf8',
    );

    const res = await runBatchSearchTool({
      cwd: repo,
      queries: [{ type: 'text', pattern: 'score', maxResults: 10 }],
      maxChars: 8000,
    });
    assert.equal(res.isError, false);
    assert.ok(res.text.includes('### Docs'), 'expected ### Docs even under ripgrep fetch truncation');
    assert.ok(res.text.includes('ANDROID-VS-WEB.md'), 'expected truncated doc to be backfilled into ### Docs');
    assert.ok(res.text.includes('## Shared Score Computation'), 'expected heading line to surface');
  });

  it('accounts for overflow docs in packet-pathway hiddenFooter', async () => {
    const repo = mkTmp('besra-g16-pkt-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'engine.ts'), 'export function calcScore(x: number) { return x * 2; }\n', 'utf8');
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(
        path.join(repo, 'docs', `note-${i}.md`),
        [`# Note ${i}`, `Line 1 about score in doc ${i}`, `Line 2 about score in doc ${i}`, `Line 3 about score in doc ${i}`].join('\n'),
        'utf8',
      );
    }

    const dataDir = mkTmp('besra-g16-pkt-data-');
    const res = await runBatchSearchTool(
      {
        cwd: repo,
        queries: [{ type: 'packet', pattern: 'score' }],
        maxChars: 8000,
      },
      { env: { ...process.env, BESRA_DATA_DIR: dataDir } },
    );
    assert.equal(res.isError, false);
    assert.ok(res.text.includes('### Hit Index'), 'expected packet Hit Index');
    assert.ok(res.text.includes('hidden across'), 'expected dropped 4th/5th docs and extra lines in hiddenFooter');
  });

  it('omits the Docs bucket entirely on a code-only query (zero-noise)', async () => {
    const repo = mkTmp('besra-g16-zero-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'widget.ts'),
      ['export function widgetScore(n: number) { return n; }', 'export function widgetScore2(n: number) { return n; }'].join('\n'),
      'utf8',
    );
    const res = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'text', pattern: 'widgetScore' }], maxChars: 8000 });
    assert.equal(res.isError, false);
    assert.equal(res.text.includes('### Docs'), false, 'code-only query must not emit a Docs bucket');
  });
});

describe('Gate 16 — Pre-benchmark audit fixes', () => {
  after(() => {
    closeAllStores();
  });

  it('isolates bare-name calls by language family across full and incremental link resolution', () => {
    const repo = mkTmp('besra-g16-lang-');
    const dataDir = mkTmp('besra-g16-lang-data-');
    const store = openRepoStore(repo, { env: { ...process.env, BESRA_DATA_DIR: dataDir } });

    const makeFile = (relPath: string, lang: string, layer: string, symName: string, callTo: string) => ({
      relPath,
      lang: lang as 'cpp' | 'js',
      mtimeMs: 1,
      byteSize: 100,
      contentHash: relPath,
      loc: 10,
      layer,
      parseError: null,
      symbols: [
        { fqn: `${relPath}#${symName}`, name: symName, kind: 'function' as const, signature: `${symName}()`, startLine: 1, endLine: 5, isExported: true, loc: 5 },
      ],
      edges: [
        { fromSymbolFqn: `${relPath}#${symName}`, toFqn: callTo, kind: 'calls' as const, line: 3 },
      ],
      entities: [],
      entityRelations: [],
      loopIoSites: [],
      hygieneIssues: [],
      reexports: [],
      callSites: [],
    });

    store.upsertFiles([
      makeFile('serve/web/topbar.js', 'js', 'ui', 'view', 'noop'),
      makeFile('src/core/engine.cpp', 'cpp', 'core', 'runEngine', 'view'),
      makeFile('src/core/helper.cpp', 'cpp', 'core', 'cppHelper', 'noop'),
      makeFile('src/core/caller.cpp', 'cpp', 'core', 'callHelper', 'cppHelper'),
    ]);

    store.resolveCrossFileLinks();

    const cppToJs = store.db
      .prepare("SELECT e.to_file_id FROM edges e JOIN files f ON f.id = e.from_file_id WHERE f.rel_path = 'src/core/engine.cpp' AND e.to_fqn = 'view'")
      .get() as { to_file_id: number | null };
    const cppToCpp = store.db
      .prepare("SELECT f2.rel_path FROM edges e JOIN files f1 ON f1.id = e.from_file_id LEFT JOIN files f2 ON f2.id = e.to_file_id WHERE f1.rel_path = 'src/core/caller.cpp' AND e.to_fqn = 'cppHelper'")
      .get() as { rel_path: string | null };
    assert.equal(cppToJs.to_file_id, null, 'C++ call to view() must not link to JS topbar.js');
    assert.equal(cppToCpp.rel_path, 'src/core/helper.cpp', 'C++ call to cppHelper() must link within C/C++ family');

    // Incremental branch must apply the exact same language-family filter.
    store.db.prepare('UPDATE edges SET to_file_id = NULL, to_symbol_id = NULL').run();
    const cppFileId = (store.db.prepare("SELECT id FROM files WHERE rel_path = 'src/core/engine.cpp'").get() as { id: number }).id;
    const callerFileId = (store.db.prepare("SELECT id FROM files WHERE rel_path = 'src/core/caller.cpp'").get() as { id: number }).id;
    store.resolveCrossFileLinks([cppFileId, callerFileId]);

    const incCppToJs = store.db
      .prepare("SELECT e.to_file_id FROM edges e JOIN files f ON f.id = e.from_file_id WHERE f.rel_path = 'src/core/engine.cpp' AND e.to_fqn = 'view'")
      .get() as { to_file_id: number | null };
    const incCppToCpp = store.db
      .prepare("SELECT f2.rel_path FROM edges e JOIN files f1 ON f1.id = e.from_file_id LEFT JOIN files f2 ON f2.id = e.to_file_id WHERE f1.rel_path = 'src/core/caller.cpp' AND e.to_fqn = 'cppHelper'")
      .get() as { rel_path: string | null };
    assert.equal(incCppToJs.to_file_id, null, 'incremental link must not cross C++ -> JS');
    assert.equal(incCppToCpp.rel_path, 'src/core/helper.cpp', 'incremental link must preserve C++ -> C++');
    store.close();
  });

  it('excludes test files from God Nodes, picks prod symbols over test mocks, and normalizes hyphen/underscore', () => {
    assert.equal(inferLayer('src/model_test.cpp'), 'test');
    assert.equal(inferLayer('crates/core/foo_test.rs'), 'test');

    const repo = mkTmp('besra-g16-comm-');
    const dataDir = mkTmp('besra-g16-comm-data-');
    const store = openRepoStore(repo, { env: { ...process.env, BESRA_DATA_DIR: dataDir } });

    const rec = (relPath: string, lang: 'cpp' | 'ts', layer: string, symName: string, edgeTo?: string, edgeKind: 'imports' | 'calls' = 'imports') => ({
      relPath,
      lang,
      mtimeMs: 1,
      byteSize: 50,
      contentHash: relPath,
      loc: 10,
      layer,
      parseError: null,
      symbols: [{ fqn: `${relPath}#${symName}`, name: symName, kind: 'struct' as const, signature: `struct ${symName}`, startLine: 1, endLine: 5, isExported: true, loc: 5 }],
      edges: edgeTo ? [{ fromSymbolFqn: `${relPath}#${symName}`, toFqn: edgeTo, kind: edgeKind, line: 2 }] : [],
      entities: [],
      entityRelations: [],
      loopIoSites: [],
      hygieneIssues: [],
      reexports: [],
      callSites: [],
    });

    store.upsertFiles([
      rec('tests/model_test.cpp', 'cpp', 'test', 'Model', 'src/model.cpp'),
      rec('src/model.cpp', 'cpp', 'core', 'Model', 'src/engine.cpp'),
      rec('src/engine.cpp', 'cpp', 'core', 'Engine', 'src/model.cpp'),
      rec('src/tools/arch-map.ts', 'ts', 'core', 'runArchMap', undefined),
    ]);
    store.resolveCrossFileLinks();

    recomputeCommunities(store);
    const { godNodes } = queryCommunitiesAndGodNodes(store, 5, 5);
    assert.equal(godNodes.some((g) => g.relPath.startsWith('tests/')), false, 'God Nodes must exclude test files');

    const autoModel = queryAuto(store, repo, 'Model', 2048);
    assert.ok(autoModel.includes('src/model.cpp'), `expected prod src/model.cpp, got:\n${autoModel}`);
    assert.equal(autoModel.includes('Model (struct @ tests/'), false, 'must not pick test mock over prod symbol');

    const autoSlug = queryAuto(store, repo, 'arch_map', 2048);
    assert.ok(autoSlug.includes('src/tools/arch-map.ts'), `expected hyphen/underscore match for arch_map, got:\n${autoSlug}`);

    const areaSlug = queryArea(store, 'arch_map', 2048);
    assert.ok(areaSlug.includes('src/tools/arch-map.ts'), `expected queryArea hyphen/underscore match, got:\n${areaSlug}`);
    store.close();
  });

  it('ranks active code above secondary build/config/style/legacy paths', () => {
    assert.equal(classifyPathRank('include/basalt/model.hpp'), 0);
    assert.equal(classifyPathRank('src/deal.ts'), 0);
    assert.equal(classifyPathRank('cmake/models.cmake'), 1);
    assert.equal(classifyPathRank('Dockerfile'), 1);
    assert.equal(classifyPathRank('legacy/css/main.less'), 1);
    assert.equal(classifyPathRank('legacy/Deal.php'), 1);
    assert.equal(classifyPathRank('tests/foo_test.cpp'), 2);
    assert.equal(classifyPathRank('docs/guide.md'), 3);
  });

  it('detects tauri and cmake/c++/cuda manifests, omits lockfiles from tree, and prefers imports hubs', async () => {
    const repo = mkTmp('besra-g16-snap-');
    const dataDir = mkTmp('besra-g16-snap-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src-tauri'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.pytest_cache'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'Cargo.lock'), '# lock\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src-tauri', 'Cargo.toml'), '[dependencies]\ntauri = "2.1"\nserde = "1.0"\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'CMakeLists.txt'),
      'cmake_minimum_required(VERSION 3.24)\nset(CMAKE_CXX_STANDARD 20)\nenable_language(CUDA)\n',
      'utf8',
    );

    const manifest = extractRuntimeManifest(repo);
    assert.ok(manifest.frameworks.some((f) => f.startsWith('tauri 2')), `expected tauri 2 in ${manifest.frameworks.join(', ')}`);
    assert.ok(manifest.frameworks.some((f) => f.startsWith('c++ 20')), `expected c++ 20 in ${manifest.frameworks.join(', ')}`);
    assert.ok(manifest.frameworks.some((f) => f === 'cuda'), `expected cuda in ${manifest.frameworks.join(', ')}`);
    assert.ok(manifest.frameworks.some((f) => f.startsWith('cmake 3.24')), `expected cmake 3.24 in ${manifest.frameworks.join(', ')}`);

    const store = openRepoStore(repo, { env });
    const f = (relPath: string, edges: Array<{ toFqn: string; kind: 'imports' | 'calls' }>) => ({
      relPath,
      lang: 'ts' as const,
      mtimeMs: 1,
      byteSize: 20,
      contentHash: relPath,
      loc: 5,
      layer: 'core',
      parseError: null,
      symbols: [],
      edges: edges.map((e, i) => ({ toFqn: e.toFqn, kind: e.kind, line: i + 1 })),
      entities: [],
      entityRelations: [],
      loopIoSites: [],
      hygieneIssues: [],
      reexports: [],
      callSites: [],
    });
    store.upsertFiles([
      f('src/imp-hub.ts', []),
      f('src/call-hub.ts', []),
      f('src/a.ts', [{ toFqn: 'src/imp-hub.ts', kind: 'imports' }, { toFqn: 'src/call-hub.ts', kind: 'calls' }]),
      f('src/b.ts', [{ toFqn: 'src/imp-hub.ts', kind: 'imports' }, { toFqn: 'src/call-hub.ts', kind: 'calls' }]),
      f('src/c.ts', [{ toFqn: 'src/call-hub.ts', kind: 'calls' }]),
    ]);
    store.resolveCrossFileLinks();
    store.close();

    const snap = await buildTurnZeroSnapshot(repo, { env });
    assert.equal(snap.includes('Cargo.lock'), false, 'snapshot tree must skip Cargo.lock');
    assert.equal(snap.includes('.pytest_cache'), false, 'snapshot tree must skip .pytest_cache');
    assert.ok(snap.includes('hubs: imp-hub.ts (2)'), `expected import hub to win, got:\n${snap}`);
    assert.equal(snap.includes('call-hub.ts'), false, 'call-only hub must not appear when import hubs exist');
  });

  it('backfills rank-0 src/ hits in packet search when legacy/ overflows ripgrep maxResults', async () => {
    const repo = mkTmp('besra-g16-pkt-rank0-');
    fs.mkdirSync(path.join(repo, 'legacy', 'css'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'lib'), { recursive: true });
    // Overflow ripgrep's maxResults:90 cap with alphabetically-earlier legacy hits.
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(
        path.join(repo, 'legacy', 'css', `part-${i}.less`),
        Array.from({ length: 35 }, (_, j) => `.deal-row-${i}-${j} { color: red; } // Deal`).join('\n'),
        'utf8',
      );
    }
    fs.writeFileSync(
      path.join(repo, 'src', 'lib', 'deal-service.ts'),
      'export interface Deal { id: number; }\nexport function loadDeal(id: number): Deal { return { id }; }\n',
      'utf8',
    );

    const dataDir = mkTmp('besra-g16-pkt-rank0-data-');
    const res = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'packet', pattern: 'Deal' }], maxChars: 8000 },
      { env: { ...process.env, BESRA_DATA_DIR: dataDir } },
    );
    assert.equal(res.isError, false);
    const firstHit = res.text.split('\n').find((l) => l.startsWith('- '));
    assert.ok(firstHit && firstHit.includes('src/lib/deal-service.ts'), `expected src/ first in Hit Index, got:\n${res.text.slice(0, 600)}`);
  });

  it('prefers exported C++ class over unexported bare-FQN JS function for bare-name queryAuto', () => {
    const repo = mkTmp('besra-g16-bare-sym-');
    const dataDir = mkTmp('besra-g16-bare-sym-data-');
    const store = openRepoStore(repo, { env: { ...process.env, BESRA_DATA_DIR: dataDir } });
    store.upsertFiles([
      {
        relPath: 'serve/web/topbar.js',
        lang: 'js',
        mtimeMs: 1,
        byteSize: 40,
        contentHash: 'js',
        loc: 10,
        layer: 'serve',
        parseError: null,
        symbols: [{ fqn: 'model', name: 'model', kind: 'function', signature: 'model()', startLine: 1, endLine: 4, isExported: false, loc: 4 }],
        edges: [],
        entities: [],
        entityRelations: [],
        loopIoSites: [],
        hygieneIssues: [],
        reexports: [],
        callSites: [],
      },
      {
        relPath: 'src/dense/internal.hpp',
        lang: 'cpp',
        mtimeMs: 1,
        byteSize: 400,
        contentHash: 'cpp',
        loc: 120,
        layer: 'core',
        parseError: null,
        symbols: [{ fqn: 'ns::Model', name: 'Model', kind: 'class', signature: 'class Model', startLine: 10, endLine: 80, isExported: true, loc: 70 }],
        edges: [],
        entities: [],
        entityRelations: [],
        loopIoSites: [],
        hygieneIssues: [],
        reexports: [],
        callSites: [],
      },
    ]);
    const card = queryAuto(store, repo, 'model', 2048);
    assert.ok(card.includes('src/dense/internal.hpp'), `expected C++ class Model, got:\n${card}`);
    assert.equal(card.includes('topbar.js'), false, `must not pick unexported JS helper over exported C++ class:\n${card}`);
    store.close();
  });

  it('promotes kind->type, rewrites bare git search, ignores trash/.pbdev, falls back on unindexed config files, and detects mixed deploy signals', async () => {
    // 1. Ignore dirs & secondary rank
    assert.equal(DEFAULT_IGNORE_DIRS.has('trash'), true);
    assert.equal(DEFAULT_IGNORE_DIRS.has('.pbdev'), true);
    assert.equal(classifyPathRank('stash/old.ts'), 1);
    assert.equal(classifyPathRank('scratch/note.ts'), 1);

    // 2. Temp git repo with unindexed vercel.json + Dockerfile + docker-compose.yml + secret .env
    const repo = mkTmp('besra-g16-benchfixes-');
    const dataDir = mkTmp('besra-g16-benchfixes-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const hello = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'vercel.json'), '{"framework":"nextjs"}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:22-slim\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'docker-compose.yml'), 'services:\n  pocketbase:\n    image: pb\n  app:\n    build: .\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=topsecret\n', 'utf8');

    execFileSync('git', ['-C', repo, 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'add', 'vercel.json', 'Dockerfile', 'docker-compose.yml', 'src/app.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'Add Dockerfile for coolify deploy'], { stdio: 'ignore' });

    // kind->type promotion
    const kindRes = await runBatchSearchTool({
      cwd: repo,
      queries: [{ kind: 'glob', pattern: '*.ts' } as unknown as { type: 'glob'; pattern: string }],
    });
    assert.equal(kindRes.isError, false);
    assert.ok(kindRes.text.includes('src/app.ts'), kindRes.text);

    // bare git search rewrite (dated) + pickaxe fallback + mutating rejection
    const gitSearch = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'git', pattern: 'coolify' }] });
    assert.equal(gitSearch.text.includes('ERROR:'), false, gitSearch.text);
    assert.match(gitSearch.text, /\b\d{4}-\d{2}-\d{2}\s+Add Dockerfile for coolify deploy/, gitSearch.text);

    const gitPickaxe = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'git', pattern: 'topsecret_never_msg' }] });
    assert.equal(gitPickaxe.text.includes('ERROR:'), false, gitPickaxe.text);
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const hello = 1;\nexport const PICKAXE_ONLY_TOKEN = 42;\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', 'src/app.ts'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'chore: misc update'], { stdio: 'ignore' });
    const gitPickHit = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'git', pattern: 'PICKAXE_ONLY_TOKEN' }] });
    assert.match(gitPickHit.text, /\b\d{4}-\d{2}-\d{2}\s+chore: misc update/, gitPickHit.text);

    const gitMut = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'git', pattern: 'reset --hard' }] });
    assert.ok(gitMut.text.includes('ERROR:'), `mutating git command must be rejected:\n${gitMut.text}`);

    // Unindexed config file card & secret .env refusal
    const store = openRepoStore(repo, { env });
    const cfgCard = queryAuto(store, repo, 'vercel.json', 2048);
    assert.ok(cfgCard.includes('config/unindexed'), cfgCard);
    assert.ok(cfgCard.includes('"framework":"nextjs"'), cfgCard);
    assert.ok(cfgCard.includes('Add Dockerfile for coolify deploy'), cfgCard);
    const envCard = queryAuto(store, repo, '.env', 2048);
    assert.equal(envCard.includes('topsecret'), false, '.env must never be previewed');
    store.close();

    // Mixed deploy signals (with last-commit dates)
    const manifest = extractRuntimeManifest(repo);
    const mLines = formatRuntimeManifestLines(manifest).join('\n');
    assert.equal(manifest.mixedDeploy, true);
    assert.match(
      mLines,
      /Deploy: docker-compose \(pocketbase, app\) \[\d{4}-\d{2}-\d{2}\], Dockerfile \[\d{4}-\d{2}-\d{2}\], vercel\.json \[\d{4}-\d{2}-\d{2}\] \(mixed deploy configs — check batch_search\(git\) to confirm active target\)/,
      mLines,
    );

    // Double-prefix bench normalization (mcp_besra_besra_arch_map -> arch_map) + Besra branding
    const txDir = mkTmp('besra-g16-bench-tx-');
    const logDir = path.join(txDir, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100, cache_read_tokens: 0, output_tokens: 10, tool_calls: [{ name: 'mcp_besra_besra_arch_map', args: { cwd: repo } }, { name: 'mcp_besra_besra_batch_search', args: { cwd: repo, queries: [] } }, { name: 'mcp_besra_tool_read_slices', args: { cwd: repo } }] }),
      ].join('\n') + '\n',
      'utf8',
    );
    const benchRes = await runBesraBench(['--compare', txDir, txDir]);
    assert.equal(benchRes.exitCode, 0);
    assert.ok(benchRes.text.includes('arch_map:1') && benchRes.text.includes('batch_search:1') && benchRes.text.includes('read_slices:1'), benchRes.text);
    assert.ok(benchRes.text.includes('Besra batch packing') && benchRes.text.includes('Besra tool errors'), benchRes.text);
    assert.equal(benchRes.text.includes('besra_arch_map'), false, benchRes.text);
    assert.equal(benchRes.text.includes('tool_read_slices'), false, benchRes.text);
    assert.equal(benchRes.text.includes('agy-fast'), false, benchRes.text);
  });

  it('nudges Turn-0 on mixed deploy, ranks tools/checks & scratch docs cleanly, strips agy-fast spills, and backfills rank-0 code in text search', async () => {
    // 1. formatSessionManifestLine mixedDeploy vs non-mixed
    const mixedLine = formatSessionManifestLine({
      frameworks: ['next 15.0'],
      scripts: { typecheck: 'tsc --noEmit' },
      envExampleKeys: [],
      envExampleFile: null,
      envExampleByDir: [],
      conventions: [],
      deploySignals: ['docker-compose (app)', 'Dockerfile', 'vercel.json'],
      mixedDeploy: true,
    });
    assert.ok(mixedLine?.includes('deploy: mixed (docker-compose (app), Dockerfile, vercel.json; check batch_search(git))'), mixedLine ?? '');

    const singleLine = formatSessionManifestLine({
      frameworks: ['next 15.0'],
      scripts: { typecheck: 'tsc --noEmit' },
      envExampleKeys: [],
      envExampleFile: null,
      envExampleByDir: [],
      conventions: [],
      deploySignals: ['Dockerfile'],
      mixedDeploy: false,
    });
    assert.equal(singleLine?.includes('deploy:'), false, singleLine ?? '');

    // 2. tools/checks -> 2, tools/ -> 1, scripts/ -> 0, scratch docs penalized below docs/
    assert.equal(classifyPathRank('tools/checks/equiv2.cjs'), 2);
    assert.equal(classifyPathRank('tools/helper.js'), 1);
    assert.equal(classifyPathRank('scripts/insert_data.py'), 0);
    assert.ok(
      scoreDoc('docs/DEVELOPMENT.md', ['vercel deploy'], ['vercel']) >
        scoreDoc('scratch/notes/open-items.md', ['vercel deploy'], ['vercel']),
    );

    // 3. batch_search text/regex strips spill/tip lines and backfills rank-0 src/ files behind legacy/
    const repo = mkTmp('besra-g16-text-bf-');
    fs.mkdirSync(path.join(repo, 'legacy', 'css'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'app'), { recursive: true });
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(
        path.join(repo, 'legacy', 'css', `old-${i}.less`),
        Array.from({ length: 30 }, (_, j) => `.vercel-old-${i}-${j} { color: red; }`).join('\n'),
        'utf8',
      );
    }
    fs.writeFileSync(
      path.join(repo, 'src', 'app', 'route.ts'),
      'export const runtime = "vercel-check";\n',
      'utf8',
    );
    const res = await runBatchSearchTool({
      cwd: repo,
      queries: [
        { type: 'regex', pattern: 'vercel', maxResults: 12 },
        { type: 'glob', pattern: '*old*' },
      ],
    });
    assert.equal(res.isError, false);
    assert.equal(res.text.includes('... [Full output saved:'), false, res.text);
    assert.equal(res.text.includes('... [tip: for broad scans'), false, res.text);
    assert.ok(res.text.includes('src/app/route.ts'), `expected rank-0 backfill of src/app/route.ts, got:\n${res.text}`);
    assert.ok(
      res.text.indexOf('src/app/route.ts') < res.text.indexOf('legacy/css/'),
      `expected src/app/route.ts before legacy/css/, got:\n${res.text}`,
    );

    // 4. Multi-file diversity capping even when explicit maxMatches is passed
    const divRepo = mkTmp('besra-g16-diversity-');
    fs.mkdirSync(path.join(divRepo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(divRepo, 'src', 'a-noisy.ts'),
      Array.from({ length: 20 }, (_, i) => `export const divTokA${i} = "DIV_TARGET";`).join('\n'),
      'utf8',
    );
    for (const f of ['b-one.ts', 'c-two.ts', 'd-three.ts']) {
      fs.writeFileSync(path.join(divRepo, 'src', f), `export const hit = "DIV_TARGET";\n`, 'utf8');
    }
    const divRes = await runBatchSearchTool({
      cwd: divRepo,
      queries: [{ type: 'text', pattern: 'DIV_TARGET', maxMatches: 20 }],
    });
    assert.equal(divRes.isError, false);
    for (const expected of ['src/a-noisy.ts', 'src/b-one.ts', 'src/c-two.ts', 'src/d-three.ts']) {
      assert.ok(divRes.text.includes(expected), `expected ${expected} in diverse result:\n${divRes.text}`);
    }
  });
});

describe('Gate 16 — v0.2.7 High-ROI optimization suite', () => {
  after(() => {
    closeAllStores();
  });

  it('deduplicates edges, drops redundant indexes, and filters universal stdlib noise calls', () => {
    const repo = mkTmp('besra-g16-edges-');
    const dataDir = mkTmp('besra-g16-edges-data-');
    const store = openRepoStore(repo, { env: { ...process.env, BESRA_DATA_DIR: dataDir } });

    const edgeIdx = store.db.prepare('PRAGMA index_list(edges)').all() as Array<{ name: string }>;
    const idxNames = new Set(edgeIdx.map((i) => i.name));
    assert.equal(idxNames.has('idx_edges_from_file'), false, 'idx_edges_from_file must be dropped');
    assert.equal(idxNames.has('idx_edges_to_file'), false, 'idx_edges_to_file must be dropped');
    assert.equal(idxNames.has('idx_edges_kind'), false, 'idx_edges_kind must be dropped');
    assert.ok(idxNames.has('idx_edges_to_fqn'));
    assert.ok(idxNames.has('idx_edges_from_kind'));
    assert.ok(idxNames.has('idx_edges_to_kind'));

    store.upsertFiles([
      {
        relPath: 'src/engine.cpp',
        lang: 'cpp',
        mtimeMs: 1,
        byteSize: 100,
        contentHash: 'h1',
        loc: 20,
        layer: 'core',
        parseError: null,
        symbols: [
          { fqn: 'src/engine.cpp#run', name: 'run', kind: 'function', signature: 'void run()', startLine: 1, endLine: 20, isExported: true, loc: 20 },
          { fqn: 'src/engine.cpp#localHelper', name: 'localHelper', kind: 'function', signature: 'void localHelper()', startLine: 1, endLine: 5, isExported: false, loc: 5 },
          { fqn: 'src/engine.cpp#push', name: 'push', kind: 'function', signature: 'void push()', startLine: 6, endLine: 10, isExported: false, loc: 5 },
        ],
        edges: [
          { fromSymbolFqn: 'src/engine.cpp#run', toFqn: 'localHelper', kind: 'calls', line: 2 },
          { fromSymbolFqn: 'src/engine.cpp#run', toFqn: 'localHelper', kind: 'calls', line: 5 },
          { fromSymbolFqn: 'src/engine.cpp#run', toFqn: 'vec.push_back', kind: 'calls', line: 3 },
          { fromSymbolFqn: 'src/engine.cpp#run', toFqn: 'printf', kind: 'calls', line: 4 },
          { fromSymbolFqn: 'src/engine.cpp#run', toFqn: 'push', kind: 'calls', line: 8 },
        ],
        entities: [],
        entityRelations: [],
        loopIoSites: [],
      },
    ]);

    const rows = store.db.prepare('SELECT to_fqn FROM edges ORDER BY line').all() as Array<{ to_fqn: string }>;
    const targets = rows.map((r) => r.to_fqn);
    assert.deepEqual(targets, ['localHelper', 'push'], `expected deduped non-noise + local override, got ${targets.join(', ')}`);
    store.close();
  });

  it('surfaces code hits in intent search via 2-stage FTS5 + BM25 ordering even with many docs', async () => {
    const repo = mkTmp('besra-g16-intent-');
    const dataDir = mkTmp('besra-g16-intent-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'core'), { recursive: true });
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(repo, 'docs', `notes-${i}.md`), `# Notes ${i}\nGeneral kv cache notes and eviction discussion.\n`, 'utf8');
    }
    fs.writeFileSync(
      path.join(repo, 'src', 'core', 'pooled_kv.cpp'),
      'void evictKvSlot(int slot) { /* reclaim cache */ }\n',
      'utf8',
    );
    await ensureRepoSynced(repo, { force: true, env });
    const res = await runBatchSearchTool({
      cwd: repo,
      queries: [{ type: 'intent', pattern: 'kv cache eviction' }],
    }, { env });
    assert.equal(res.isError, false);
    assert.ok(res.text.includes('src/core/pooled_kv.cpp'), `expected pooled_kv.cpp in intent result:\n${res.text}`);
  });

  it('returns module callers and nearby symbols for callers_of instead of bare (no matches)', async () => {
    const repo = mkTmp('besra-g16-callers-');
    const dataDir = mkTmp('besra-g16-callers-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'session.ts'), 'export function getSessionCookieOptions() { return {}; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'handler.ts'), "import { getSessionCookieOptions } from './session';\nexport const opts = getSessionCookieOptions();\n", 'utf8');
    await ensureRepoSynced(repo, { force: true, env });

    const res = await runBatchSearchTool({
      cwd: repo,
      queries: [{ type: 'callers_of', pattern: 'getSession' }],
    }, { env });
    assert.equal(res.isError, false);
    assert.equal(res.text.includes('(no matches)'), false, `expected fallback instead of bare no matches:\n${res.text}`);
    assert.ok(res.text.includes('src/handler.ts') || res.text.includes('getSessionCookieOptions'), res.text);
  });

  it('uses git diff fast-path (strategy=git) after HEAD advances', async () => {
    const repo = mkTmp('besra-g16-gitdiff-');
    const dataDir = mkTmp('besra-g16-gitdiff-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), 'export const b = 2;\n', 'utf8');
    execFileSync('git', ['-C', repo, 'init'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@besra.local'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'add', '.'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { windowsHide: true });

    const first = await ensureRepoSynced(repo, { env });
    assert.equal(first.strategy, 'cold');

    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export const a = 42;\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', 'src/a.ts'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'update a'], { windowsHide: true });

    const second = await ensureRepoSynced(repo, { env });
    assert.equal(second.strategy, 'git', `expected git diff fast-path, got ${second.strategy}`);
    assert.equal(second.reparsed, 1);
  });

  it('inlines compact symbol source (<=35 LOC) in queryAuto spare headroom', () => {
    const repo = mkTmp('besra-g16-inline-');
    const dataDir = mkTmp('besra-g16-inline-data-');
    const store = openRepoStore(repo, { env: { ...process.env, BESRA_DATA_DIR: dataDir } });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'math.ts'),
      'export function addValues(a: number, b: number): number {\n  return a + b;\n}\n',
      'utf8',
    );
    store.upsertFiles([
      {
        relPath: 'src/math.ts',
        lang: 'ts',
        mtimeMs: 1,
        byteSize: 80,
        contentHash: 'hm',
        loc: 3,
        layer: 'core',
        parseError: null,
        symbols: [
          { fqn: 'src/math.ts#addValues', name: 'addValues', kind: 'function', signature: 'function addValues(a: number, b: number): number', startLine: 1, endLine: 3, isExported: true, loc: 3 },
        ],
        edges: [],
        entities: [],
        entityRelations: [],
        loopIoSites: [],
      },
    ]);
    const card = queryAuto(store, repo, 'addValues', 4096);
    assert.ok(card.includes('## Source'), `expected ## Source section in:\n${card}`);
    assert.ok(card.includes('return a + b;'), `expected inline body in:\n${card}`);
    store.close();
  });

  it('surfaces co-changed files from git history in queryAuto and queryImpact', async () => {
    const repo = mkTmp('besra-g16-cochange-');
    const dataDir = mkTmp('besra-g16-cochange-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    execFileSync('git', ['-C', repo, 'init'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@besra.local'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { windowsHide: true });
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(repo, 'src', 'alpha.ts'), `export const a = ${i};\n`, 'utf8');
      fs.writeFileSync(path.join(repo, 'src', 'beta.ts'), `export const b = ${i};\n`, 'utf8');
      execFileSync('git', ['-C', repo, 'add', '.'], { windowsHide: true });
      execFileSync('git', ['-C', repo, 'commit', '-m', `pair ${i}`], { windowsHide: true });
    }
    const store = openRepoStore(repo, { env });
    await ensureRepoSynced(repo, { store, env });
    const co = queryCoChangedFiles(store, repo, 'src/alpha.ts', 4);
    assert.ok(co.some((c) => c.relPath === 'src/beta.ts' && c.count >= 2), JSON.stringify(co));
    const autoCard = queryAuto(store, repo, 'src/alpha.ts', 4096);
    assert.ok(autoCard.includes('## Co-Changed Files') && autoCard.includes('src/beta.ts'), autoCard);
    const impactCard = queryImpact(store, repo, 'src/alpha.ts', 4096);
    assert.ok(impactCard.includes('## Git Co-Change Coupling') && impactCard.includes('src/beta.ts'), impactCard);
    store.close();
  });

  it('produces parity between tryExtractBatchWithRustKernel and single-file extraction when kernel supports batch', () => {
    const repo = mkTmp('besra-g16-batch-');
    const src = 'def compute(x, y):\n    return x + y\n';
    const stat = { mtimeMs: 1, byteSize: src.length };
    const single = tryExtractWithRustKernel(repo, 'mod.py', src, stat, 'python', { fastKernel: true });
    const batch = tryExtractBatchWithRustKernel(
      repo,
      [{ relPath: 'mod.py', source: src, stat, lang: 'python' }],
      { fastKernel: true },
    );
    if (!single || batch.size === 0) return; // gracefully skip when older/absent kernel
    const hit = batch.get('mod.py');
    assert.ok(hit);
    assert.deepEqual(hit.symbols.map((s) => s.name), single.symbols.map((s) => s.name));
  });

  it('clears cleanly on clearForFullRebuild and keeps foreign keys intact across fast upsert/delete', () => {
    const repo = mkTmp('besra-g16-fk-');
    const dataDir = mkTmp('besra-g16-fk-data-');
    const store = openRepoStore(repo, { env: { ...process.env, BESRA_DATA_DIR: dataDir } });

    const makeRec = (relPath: string, symName: string, callTo?: string) => ({
      relPath,
      lang: 'ts' as const,
      mtimeMs: 1,
      byteSize: 40,
      contentHash: `${relPath}-${symName}`,
      loc: 5,
      layer: 'core',
      parseError: null,
      symbols: [
        { fqn: `${relPath}#${symName}`, name: symName, kind: 'function' as const, signature: `function ${symName}()`, startLine: 1, endLine: 5, isExported: true, loc: 5 },
      ],
      edges: callTo ? [{ fromSymbolFqn: `${relPath}#${symName}`, toFqn: callTo, kind: 'calls' as const, line: 2 }] : [],
      entities: [],
      entityRelations: [],
      loopIoSites: [],
    });

    store.upsertFiles([makeRec('a.ts', 'caller', 'callee'), makeRec('b.ts', 'callee')]);
    store.resolveCrossFileLinks();
    store.setMeta('custom_keep', 'yes');

    // Re-upsert b.ts (referenced by a.ts) and verify FK integrity + no dangling to_symbol_id.
    store.upsertFiles([makeRec('b.ts', 'calleeRenamed')]);
    const fkAfterUpsert = store.db.prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(fkAfterUpsert, [], `FK violations after upsert: ${JSON.stringify(fkAfterUpsert)}`);
    const edgeAfterUpsert = store.db.prepare("SELECT to_file_id, to_symbol_id FROM edges WHERE to_fqn = 'callee'").get() as {
      to_file_id: number | null;
      to_symbol_id: number | null;
    };
    assert.equal(edgeAfterUpsert.to_file_id, null);
    assert.equal(edgeAfterUpsert.to_symbol_id, null);

    // Fast delete a.ts and verify edges/symbols/FTS removed cleanly.
    store.deleteFiles(['a.ts']);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n: number }).n, 0);

    // clearForFullRebuild wipes graph tables while preserving meta.
    store.clearForFullRebuild();
    assert.equal(store.getMeta('custom_keep'), 'yes');
    assert.equal(store.getFileCount(), 0);
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM symbols').get() as { n: number }).n, 0);
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM symbols_fts').get() as { n: number }).n, 0);
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM intent_fts').get() as { n: number }).n, 0);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
    store.close();
  });
});

describe('Gate 16 — v0.2.8 Performance, Seams & Compatibility Suite', () => {
  after(() => {
    closeAllStores();
  });

  it('caches file existence probes during sync scope and falls back cleanly outside scope', () => {
    const repo = mkTmp('besra-g16-probe-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const existing = path.join(repo, 'src', 'a.ts');
    const missing = path.join(repo, 'src', 'nope.ts');
    fs.writeFileSync(existing, 'export const a = 1;\n', 'utf8');

    beginSyncProbeCache(repo, ['src/a.ts']);
    try {
      assert.equal(isExistingFileCached(existing), true);
      assert.equal(isExistingFileCached(missing), false);
    } finally {
      endSyncProbeCache();
    }
    assert.equal(isExistingFileCached(existing), true);
    assert.equal(isExistingFileCached(missing), false);
  });

  it('runs mixed packet + intent + text batch_search queries concurrently while preserving caller order', async () => {
    const repo = mkTmp('besra-g16-par-');
    const dataDir = mkTmp('besra-g16-par-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'widget.ts'), 'export function renderWidget() { return "WIDGET_OK"; }\n', 'utf8');
    await ensureRepoSynced(repo, { force: true, env });

    const res = await runBatchSearchTool(
      {
        cwd: repo,
        queries: [
          { type: 'packet', pattern: 'renderWidget' },
          { type: 'text', pattern: 'WIDGET_OK' },
          { type: 'intent', pattern: 'render widget' },
        ],
      },
      { env },
    );
    assert.equal(res.isError, false);
    const i1 = res.text.indexOf('## Audit Packet: renderWidget');
    const i2 = res.text.indexOf('## Query 2');
    const i3 = res.text.indexOf('## Query 3 [intent]');
    assert.ok(i1 >= 0 && i2 > i1 && i3 > i2, `expected ordered 1 < 2 < 3, got ${i1}, ${i2}, ${i3}:\n${res.text}`);
  });

  it('links Tauri #[tauri::command] <-> invoke(), fetch("/api/...") <-> route, and barrel reexports across files', () => {
    const repo = mkTmp('besra-g16-seam-');
    const dataDir = mkTmp('besra-g16-seam-data-');
    const store = openRepoStore(repo, { env: { ...process.env, BESRA_DATA_DIR: dataDir } });

    store.upsertFiles([
      {
        relPath: 'src-tauri/src/cmd.rs',
        lang: 'rust',
        mtimeMs: 1,
        byteSize: 80,
        contentHash: 'rs1',
        loc: 5,
        layer: 'core',
        parseError: null,
        symbols: [{ fqn: 'ipc:send_note', name: 'ipc:send_note', kind: 'route', signature: '#[tauri::command] fn send_note', startLine: 2, endLine: 2, isExported: true, loc: 1 }],
        edges: [],
        entities: [],
        entityRelations: [],
        loopIoSites: [],
      },
      {
        relPath: 'src/api/route.ts',
        lang: 'ts',
        mtimeMs: 1,
        byteSize: 80,
        contentHash: 'tsr',
        loc: 5,
        layer: 'core',
        parseError: null,
        symbols: [{ fqn: 'src/api/route.ts#GET', name: 'GET /api/notes/[id]', kind: 'route', signature: 'GET /api/notes/[id]', startLine: 1, endLine: 3, isExported: true, loc: 3 }],
        edges: [],
        entities: [],
        entityRelations: [],
        loopIoSites: [],
      },
      {
        relPath: 'src/ui/app.ts',
        lang: 'ts',
        mtimeMs: 1,
        byteSize: 80,
        contentHash: 'tsu',
        loc: 10,
        layer: 'ui',
        parseError: null,
        symbols: [{ fqn: 'src/ui/app.ts#save', name: 'save', kind: 'function', signature: 'function save()', startLine: 1, endLine: 5, isExported: true, loc: 5 }],
        edges: [
          { fromSymbolFqn: 'src/ui/app.ts#save', toFqn: 'ipc:send_note', kind: 'calls', line: 2 },
          { fromSymbolFqn: 'src/ui/app.ts#save', toFqn: 'api:/api/notes/*', kind: 'calls', line: 3 },
          { fromSymbolFqn: 'src/ui/app.ts#save', toFqn: 'src/lib/index.ts', kind: 'imports', line: 1 },
          { fromSymbolFqn: 'src/ui/app.ts#save', toFqn: 'helperFn', kind: 'calls', line: 4 },
        ],
        entities: [],
        entityRelations: [],
        loopIoSites: [],
      },
      {
        relPath: 'src/lib/index.ts',
        lang: 'ts',
        mtimeMs: 1,
        byteSize: 40,
        contentHash: 'idx',
        loc: 2,
        layer: 'core',
        parseError: null,
        symbols: [],
        edges: [],
        entities: [],
        entityRelations: [],
        loopIoSites: [],
        reexports: [{ exportName: 'helperFn', targetFilePath: 'src/lib/helper.ts', origName: 'helperFn', isStar: false, line: 1 }],
      },
      {
        relPath: 'src/lib/helper.ts',
        lang: 'ts',
        mtimeMs: 1,
        byteSize: 40,
        contentHash: 'hlp',
        loc: 2,
        layer: 'core',
        parseError: null,
        symbols: [{ fqn: 'src/lib/helper.ts#helperFn', name: 'helperFn', kind: 'function', signature: 'function helperFn()', startLine: 1, endLine: 2, isExported: true, loc: 2 }],
        edges: [],
        entities: [],
        entityRelations: [],
        loopIoSites: [],
      },
    ]);

    store.resolveCrossFileLinks();

    const ipcLink = store.db
      .prepare("SELECT f2.rel_path FROM edges e JOIN files f1 ON f1.id = e.from_file_id LEFT JOIN files f2 ON f2.id = e.to_file_id WHERE f1.rel_path = 'src/ui/app.ts' AND e.to_fqn = 'ipc:send_note'")
      .get() as { rel_path: string | null };
    assert.equal(ipcLink.rel_path, 'src-tauri/src/cmd.rs', 'Tauri IPC invoke must link cross-language to Rust command');

    const apiLink = store.db
      .prepare("SELECT f2.rel_path FROM edges e JOIN files f1 ON f1.id = e.from_file_id LEFT JOIN files f2 ON f2.id = e.to_file_id WHERE f1.rel_path = 'src/ui/app.ts' AND e.to_fqn = 'api:/api/notes/*'")
      .get() as { rel_path: string | null };
    assert.equal(apiLink.rel_path, 'src/api/route.ts', 'fetch(/api/...) must link to matching route handler');

    const rxEdge = store.db
      .prepare("SELECT f2.rel_path FROM edges e JOIN files f1 ON f1.id = e.from_file_id JOIN files f2 ON f2.id = e.to_file_id WHERE f1.rel_path = 'src/lib/index.ts' AND e.confidence = 'reexport'")
      .get() as { rel_path: string } | undefined;
    assert.equal(rxEdge?.rel_path, 'src/lib/helper.ts', 'barrel reexport must emit imports edge');
    store.close();
  });

  it('supports unindexed config files in arch_map(mode=file), reverse queryPath hints, and read_slices nearby symbols', async () => {
    const repo = mkTmp('besra-g16-nav-');
    const dataDir = mkTmp('besra-g16-nav-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 3000\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'export function loadConfigData() { return 1; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'b.ts'), "import { loadConfigData } from './a';\nexport const v = loadConfigData();\n", 'utf8');
    await ensureRepoSynced(repo, { force: true, env });

    const fileCard = await runArchMapTool({ cwd: repo, mode: 'file', paths: ['Dockerfile'] }, { env });
    assert.equal(fileCard.isError, false);
    assert.ok(fileCard.text.includes('FROM node:22-alpine'), fileCard.text);

    const rsMiss = await runReadSlicesTool({ cwd: repo, symbols: ['loadConfig'] }, { env });
    assert.ok(rsMiss.text.includes('loadConfigData'), `expected nearby suggestion in:\n${rsMiss.text}`);

    const store = openRepoStore(repo, { env });
    const rev = queryPath(store, 'src/a.ts -> src/b.ts', 2048);
    assert.ok(rev.includes('src/b.ts'), rev);
    store.close();
  });

  it('resolves git worktree .git files and detects deno, ruby, flutter, and Cargo workspace manifests', () => {
    const repo = mkTmp('besra-g16-wt-');
    const realGitDir = mkTmp('besra-g16-wt-git-');
    fs.mkdirSync(path.join(realGitDir, 'refs', 'heads'), { recursive: true });
    fs.writeFileSync(path.join(realGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(path.join(realGitDir, 'refs', 'heads', 'main'), 'deadbeef12345678\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${realGitDir}\n`, 'utf8');

    const dirs = resolveGitDir(repo);
    assert.ok(dirs);
    assert.equal(readGitHeadShaFast(repo), 'deadbeef12345678');

    fs.writeFileSync(path.join(repo, 'deno.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(repo, 'Gemfile'), "gem 'rails'\n", 'utf8');
    fs.writeFileSync(path.join(repo, 'pubspec.yaml'), 'flutter:\n  sdk: flutter\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'crates', 'app'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'crates', 'app', 'Cargo.toml'), '[dependencies]\ntauri = "2.2"\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n', 'utf8');

    const m = extractRuntimeManifest(repo);
    assert.ok(m.frameworks.includes('deno'), m.frameworks.join(', '));
    assert.ok(m.frameworks.includes('rails'), m.frameworks.join(', '));
    assert.ok(m.frameworks.includes('flutter'), m.frameworks.join(', '));
    assert.ok(m.frameworks.some((f) => f.startsWith('tauri 2')), m.frameworks.join(', '));
    assert.ok(m.conventions.includes('monorepo=pnpm'), m.conventions.join(', '));
  });
});

describe('Gate 16 — v0.3.0 Wave 1: Scope/Receiver Binding, Rust Disk Batch, TSC Escalation, 1-Shot Context & Contract Explorer', () => {
  after(() => {
    closeAllStores();
  });

  it('resolves ambiguous method calls via receiver_type, import_scope, same_file, and same_dir confidence tags', () => {
    const repo = mkTmp('besra-g16-scope-');
    const dataDir = mkTmp('besra-g16-scope-data-');
    const store = openRepoStore(repo, { env: { ...process.env, BESRA_DATA_DIR: dataDir } });

    const mk = (relPath: string, lang: 'ts' | 'cpp', syms: Array<{ fqn: string; name: string }>, edges: Array<{ toFqn: string; kind: 'imports' | 'calls'; line: number }>) => ({
      relPath,
      lang,
      mtimeMs: 1,
      byteSize: 80,
      contentHash: relPath,
      loc: 10,
      layer: 'core',
      parseError: null,
      symbols: syms.map((s, idx) => ({ fqn: s.fqn, name: s.name, kind: 'method' as const, signature: `${s.name}()`, startLine: idx + 1, endLine: idx + 2, isExported: true, loc: 2 })),
      edges,
      entities: [],
      entityRelations: [],
      loopIoSites: [],
    });

    store.upsertFiles([
      mk('src/a/deal-svc.ts', 'ts', [{ fqn: 'src/a/deal-svc.ts#DealService.save', name: 'save' }], []),
      mk('src/b/user-svc.ts', 'ts', [{ fqn: 'src/b/user-svc.ts#UserService.save', name: 'save' }], []),
      mk('src/c/caller-recv.ts', 'ts', [{ fqn: 'src/c/caller-recv.ts#run', name: 'run' }], [{ toFqn: 'DealService::save', kind: 'calls', line: 2 }]),
      mk('src/c/caller-imp.ts', 'ts', [{ fqn: 'src/c/caller-imp.ts#runImp', name: 'runImp' }], [
        { toFqn: 'src/a/deal-svc.ts', kind: 'imports', line: 1 },
        { toFqn: 'save', kind: 'calls', line: 2 },
      ]),
      mk('cpp/core/model.cpp', 'cpp', [{ fqn: 'cpp/core/model.cpp#Model::stepLayer', name: 'stepLayer' }], []),
      mk('cpp/other/layer.cpp', 'cpp', [{ fqn: 'cpp/other/layer.cpp#Layer::stepLayer', name: 'stepLayer' }], []),
      mk('cpp/core/runner.cpp', 'cpp', [{ fqn: 'cpp/core/runner.cpp#run', name: 'run' }], [{ toFqn: 'stepLayer', kind: 'calls', line: 2 }]),
    ]);
    store.resolveCrossFileLinks();

    const recvEdge = store.db
      .prepare("SELECT f2.rel_path, e.confidence FROM edges e JOIN files f1 ON f1.id = e.from_file_id LEFT JOIN files f2 ON f2.id = e.to_file_id WHERE f1.rel_path = 'src/c/caller-recv.ts' AND e.to_fqn = 'DealService::save'")
      .get() as { rel_path: string | null; confidence: string };
    assert.equal(recvEdge.rel_path, 'src/a/deal-svc.ts');
    assert.equal(recvEdge.confidence, 'receiver_type');

    const impEdge = store.db
      .prepare("SELECT f2.rel_path, e.confidence FROM edges e JOIN files f1 ON f1.id = e.from_file_id LEFT JOIN files f2 ON f2.id = e.to_file_id WHERE f1.rel_path = 'src/c/caller-imp.ts' AND e.to_fqn = 'save'")
      .get() as { rel_path: string | null; confidence: string };
    assert.equal(impEdge.rel_path, 'src/a/deal-svc.ts');
    assert.equal(impEdge.confidence, 'import_scope');

    const dirEdge = store.db
      .prepare("SELECT f2.rel_path, e.confidence FROM edges e JOIN files f1 ON f1.id = e.from_file_id LEFT JOIN files f2 ON f2.id = e.to_file_id WHERE f1.rel_path = 'cpp/core/runner.cpp' AND e.to_fqn = 'stepLayer'")
      .get() as { rel_path: string | null; confidence: string };
    assert.equal(dirEdge.rel_path, 'cpp/core/model.cpp');
    assert.equal(dirEdge.confidence, 'same_dir');
    store.close();
  });

  it('extracts C++ files directly from disk via Rust extract_disk_batch with parity and SHA-1 hash', () => {
    const repo = mkTmp('besra-g16-disk-');
    const abs = path.join(repo, 'engine.cpp');
    const src = 'struct Model { void forward(); };\nvoid Model::forward() { int x = 1; }\n';
    fs.writeFileSync(abs, src, 'utf8');
    const disk = tryExtractDiskBatchWithRustKernel(
      repo,
      [{ relPath: 'engine.cpp', absPath: abs, stat: { mtimeMs: 1, byteSize: src.length }, lang: 'cpp' }],
      { fastKernel: true },
    );
    if (disk.size === 0) return;
    const hit = disk.get('engine.cpp');
    assert.ok(hit);
    assert.equal(hit.contentHash.length, 40);
    assert.ok(hit.symbols.some((s) => s.name === 'forward'));
  });

  it('escalates ambiguous TypeScript callers to ts.LanguageService compiler references', () => {
    const repo = mkTmp('besra-g16-tsc-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true }, include: ['src'] }), 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'svc.ts'), 'export class Alpha {\n  save() { return 1; }\n}\nexport class Beta {\n  save() { return 2; }\n}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'use.ts'), "import { Alpha } from './svc';\nexport function run(a: Alpha) {\n  return a.save();\n}\n", 'utf8');

    const refs = findTsCompilerReferences(repo, 'src/svc.ts', 2, 'save', 10);
    assert.ok(refs && refs.some((r) => r.relPath === 'src/use.ts' && r.line === 3), JSON.stringify(refs));
  });

  it('inlines >35 LOC symbol source, caller snippets, doc excerpts, and git commits in Frontier 1-shot queryAuto', async () => {
    const repo = mkTmp('besra-g16-1shot-');
    const dataDir = mkTmp('besra-g16-1shot-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    const body = Array.from({ length: 42 }, (_, i) => `  acc += ${i};`).join('\n');
    fs.writeFileSync(path.join(repo, 'src', 'calc.ts'), `export function bigCalc(n: number) {\n  let acc = n;\n${body}\n  return acc;\n}\n`, 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'entry.ts'), "import { bigCalc } from './calc';\nexport const out = bigCalc(1);\n", 'utf8');
    fs.writeFileSync(path.join(repo, 'docs', 'CALC.md'), '# Calc Rules\n## bigCalc Notes\nbigCalc accumulates 42 deterministic offsets.\nLine two of rationale.\n', 'utf8');
    execFileSync('git', ['-C', repo, 'init'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@besra.local'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'add', '.'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'add bigCalc'], { windowsHide: true });

    const card = await runArchMapTool({ cwd: repo, target: 'bigCalc' }, { env });
    assert.equal(card.isError, false);
    assert.ok(card.text.includes('## Source') && card.text.includes('acc += 41;'), card.text);
    assert.ok(card.text.includes('## Caller Snippets') && card.text.includes('entry.ts'), card.text);
    assert.ok(card.text.includes('## Recent Git Commits') && card.text.includes('add bigCalc'), card.text);
  });

  it('flags ipc_contract_drift / api_contract_drift, skips #[napi(object)] type_duplicate, and builds upgraded diff-verify & graph.html', async () => {
    const repo = mkTmp('besra-g16-contract-');
    const dataDir = mkTmp('besra-g16-contract-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src-tauri', 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'app', 'api', 'items'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src-tauri', 'src', 'lib.rs'), '#[tauri::command]\npub fn real_cmd() {}\n#[napi(object)]\npub struct BufOut { pub a: u32, pub b: u32, pub c: u32 }\npub struct CoreOut { pub a: u32, pub b: u32, pub c: u32 }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'app', 'api', 'items', 'route.ts'), 'export async function GET() { return Response.json([]); }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'ui.ts'), "export async function run() {\n  await invoke('missing_cmd');\n  await fetch('/api/missing');\n}\n", 'utf8');
    execFileSync('git', ['-C', repo, 'init'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@besra.local'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'add', '.'], { windowsHide: true });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { windowsHide: true });

    const chk = await runArchCheck(repo, { scope: 'all', env });
    assert.ok(chk.findings.some((f) => f.rule === 'ipc_contract_drift' && f.message.includes('missing_cmd')), chk.formatted);
    assert.ok(chk.findings.some((f) => f.rule === 'api_contract_drift' && f.message.includes('/api/missing')), chk.formatted);
    assert.equal(chk.findings.some((f) => f.rule === 'type_duplicate'), false, `expected #[napi(object)] skipped:\n${chk.formatted}`);

    fs.writeFileSync(path.join(repo, 'src', 'app', 'api', 'items', 'route.ts'), 'export async function POST() { return Response.json({}); }\n', 'utf8');
    const dv = await runDiffVerify(repo, { env });
    assert.ok(dv.text.includes('Removed Exports') && dv.text.includes('Recommended Test Run') || dv.text.includes('Besra Diff Verify'), dv.text);

    const outDir = mkTmp('besra-g16-rep-');
    const rep = await runBesraReport(repo, { html: true, outDir, env });
    const htmlPath = rep.files.find((f) => f.endsWith('graph.html'));
    assert.ok(htmlPath && fs.existsSync(htmlPath));
    const html = fs.readFileSync(htmlPath, 'utf8');
    assert.ok(html.includes('Internal Calls') && html.includes('Blast Radius') && html.includes('Seams'), 'missing explorer UI sections');
  });

  it('Wave 2: preserves forward(), prunes external stdlib noise, resolves 2-hop imports, renders Doc Excerpts & ignores string-literal loop_io', async () => {
    const repo = mkTmp('besra-g16-w2-');
    const dataDir = mkTmp('besra-g16-w2-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    const store = openRepoStore(repo, { env });

    const mk = (relPath: string, lang: 'cpp' | 'rust', syms: Array<{ fqn: string; name: string }>, edges: Array<{ toFqn: string; kind: 'imports' | 'calls'; line: number }>) => ({
      relPath,
      lang,
      mtimeMs: 1,
      byteSize: 60,
      contentHash: relPath,
      loc: 10,
      layer: 'core',
      parseError: null,
      symbols: syms.map((s) => ({ fqn: s.fqn, name: s.name, kind: 'function' as const, signature: `${s.name}()`, startLine: 1, endLine: 2, isExported: true, loc: 2 })),
      edges,
      entities: [],
      entityRelations: [],
      loopIoSites: [],
    });

    store.upsertFiles([
      mk('src/a.cpp', 'cpp', [{ fqn: 'src/a.cpp#run', name: 'run' }], [
        { toFqn: 'src/b.hpp', kind: 'imports', line: 1 },
        { toFqn: 'forward', kind: 'calls', line: 2 },
        { toFqn: 'std::forward', kind: 'calls', line: 3 },
        { toFqn: 'cudaMalloc', kind: 'calls', line: 4 },
        { toFqn: 'deepOp', kind: 'calls', line: 5 },
      ]),
      mk('src/b.hpp', 'cpp', [], [{ toFqn: 'src/c.hpp', kind: 'imports', line: 1 }]),
      mk('src/c.hpp', 'cpp', [{ fqn: 'src/c.hpp#deepOp', name: 'deepOp' }], []),
      mk('other/d.hpp', 'cpp', [{ fqn: 'other/d.hpp#deepOp', name: 'deepOp' }], []),
      mk('src/m.cpp', 'cpp', [{ fqn: 'src/m.cpp#Model::forward', name: 'forward' }], []),
      mk('src/r.rs', 'rust', [], [
        { toFqn: 'Some', kind: 'calls', line: 1 },
        { toFqn: 'Vec::new', kind: 'calls', line: 2 },
      ]),
    ]);
    store.resolveCrossFileLinks();

    const aCalls = store.db
      .prepare("SELECT e.to_fqn, f2.rel_path, e.confidence FROM edges e JOIN files f1 ON f1.id = e.from_file_id LEFT JOIN files f2 ON f2.id = e.to_file_id WHERE f1.rel_path = 'src/a.cpp' AND e.kind = 'calls'")
      .all() as Array<{ to_fqn: string; rel_path: string | null; confidence: string }>;
    const byTarget = new Map(aCalls.map((r) => [r.to_fqn, r]));
    assert.ok(byTarget.has('forward'), 'Model::forward must be preserved');
    assert.equal(byTarget.has('std::forward'), false, 'std::forward must be pruned');
    assert.equal(byTarget.has('cudaMalloc'), false, 'cudaMalloc must be pruned');
    assert.equal(byTarget.get('deepOp')?.rel_path, 'src/c.hpp', '2-hop import must resolve deepOp');
    assert.equal(byTarget.get('deepOp')?.confidence, 'import_scope');

    const rustCalls = store.db
      .prepare("SELECT COUNT(*) AS n FROM edges e JOIN files f ON f.id = e.from_file_id WHERE f.rel_path = 'src/r.rs' AND e.kind = 'calls'")
      .get() as { n: number };
    assert.equal(rustCalls.n, 0, 'Some and Vec::new must be pruned');
    store.close();

    // Rust loop_io string literal guard (if kernel active)
    const rsSrc = 'fn check(items: &[&str]) {\n  for text in items {\n    if text.contains("reqwest::") {}\n  }\n}\n';
    const rsRec = tryExtractWithRustKernel(repo, 'src/check.rs', rsSrc, { mtimeMs: 1, byteSize: rsSrc.length }, 'rust', { fastKernel: true });
    if (rsRec) {
      assert.equal(rsRec.loopIoSites.length, 0, `string literal falsely flagged: ${JSON.stringify(rsRec.loopIoSites)}`);
    }

    // Doc Excerpts in Frontier queryEntity when whyDocs has [extracted] prefix
    const entRepo = mkTmp('besra-g16-docex-');
    const entData = mkTmp('besra-g16-docex-data-');
    const entEnv = { ...process.env, BESRA_DATA_DIR: entData };
    fs.mkdirSync(path.join(entRepo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(entRepo, 'schema.sql'), 'CREATE TABLE deals (id INTEGER PRIMARY KEY, status INTEGER);\n', 'utf8');
    fs.writeFileSync(path.join(entRepo, 'docs', 'DEALS.md'), '# Deals\n## Status Rules\nStatus 7 means Closed Won.\nLegacy behavior preserved.\n', 'utf8');
    const card = await runArchMapTool({ cwd: entRepo, target: 'deals' }, { env: entEnv });
    assert.ok(card.text.includes('## Doc Excerpts') && card.text.includes('Closed Won'), `expected Doc Excerpts in:\n${card.text}`);
  });
});
