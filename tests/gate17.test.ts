import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { closeAllStores, openRepoStore } from '../src/adapters/sqlite-store.js';
import { tryExtractWithRustKernel } from '../src/adapters/rust-kernel.js';
import { runArchCheck } from '../src/checks/engine.js';
import { runDefaultChecks } from '../src/checks/rules-default.js';
import { buildTurnZeroSnapshot } from '../src/cli/session-start.js';
import { isAllowedDocPath, walkRepoSourceFiles } from '../src/core/paths.js';
import { ensureRepoSynced, INDEX_SCHEMA_VERSION } from '../src/core/sync.js';
import { extractSqlFile } from '../src/extractors/entities/sql-ddl.js';
import { extractApiCallPathsFromLine } from '../src/extractors/protocol.js';
import { extractTsFile } from '../src/extractors/ts-extractor.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { runArchMapTool } from '../src/tools/arch-map.js';

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  closeAllStores();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('Gate 17 — Zero-Tweak First-Run Hardening (v0.3.1)', () => {
  it('ignores build/deploy/archive dirs & lockfiles while allowing root project markdown docs', async () => {
    const repo = mkTmp('besra-g17-ignore-');
    const dataDir = mkTmp('besra-g17-ignore-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    for (const d of [
      '.vercel/output/functions',
      '.tanstack/start',
      'archive/old',
      'data.ARCHIVE',
      'backend-lib/routes.ARCHIVE',
      'artifacts',
      'src',
    ]) {
      fs.mkdirSync(path.join(repo, d), { recursive: true });
    }
    fs.writeFileSync(path.join(repo, '.vercel/output/functions/runtime.mjs'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.tanstack/start/entry.ts'), 'export const y = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'archive/old/legacy.ts'), 'export const z = 3;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'data.ARCHIVE/seed.ts'), 'export const w = 4;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'backend-lib/routes.ARCHIVE/old.ts'), 'export const r = 5;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'artifacts/report.md'), '# Artifact\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/index.ts'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'COOLIFY-DEPLOY.md'), '# Coolify\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'GEMINI.md'), '# Agent\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# Agent\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'bun.lock'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.node_modules.lock'), '', 'utf8');

    const walked = walkRepoSourceFiles(repo);
    assert.deepEqual(walked.sort(), ['COOLIFY-DEPLOY.md', 'src/index.ts']);
    assert.equal(isAllowedDocPath('COOLIFY-DEPLOY.md'), true);
    assert.equal(isAllowedDocPath('MIGRATION-HANDOFF.md'), true);
    assert.equal(isAllowedDocPath('GEMINI.md'), false);
    assert.equal(isAllowedDocPath('AGENTS.md'), false);
    assert.equal(isAllowedDocPath('archive/notes.md'), false);
    assert.equal(isAllowedDocPath('artifacts/report.md'), false);

    await ensureRepoSynced(repo, { env });
    const snap = await buildTurnZeroSnapshot(repo, { env });
    assert.ok(snap.includes('COOLIFY-DEPLOY.md'), snap);
    assert.ok(!snap.includes('.vercel/'), snap);
    assert.ok(!snap.includes('.tanstack/'), snap);
    assert.ok(!snap.includes('data.ARCHIVE/'), snap);
    assert.ok(!snap.includes('bun.lock'), snap);
    assert.ok(!snap.includes('.node_modules.lock'), snap);
  });

  it('extracts template-literal API paths cleanly, indexes Hono app.all, and matches prefix wildcards', async () => {
    const repo = mkTmp('besra-g17-api-');
    const dataDir = mkTmp('besra-g17-api-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });

    const calls = [
      "fetch(`/api/dashboard/stats${params.size ? `?${params}` : ''}`)",
      'fetch(`/api/storyforge/stories/${story.id}/history`)',
      'fetch(`/api/storyforge/stories/${story',
      "fetch('/api/storyforge/images/chars/hero.png?v=2')",
      "axios.get(`/api/items${qs}`)",
    ];
    assert.deepEqual(calls.flatMap(extractApiCallPathsFromLine), [
      '/api/dashboard/stats',
      '/api/storyforge/stories/*/history',
      '/api/storyforge/stories/*',
      '/api/storyforge/images/chars/hero.png',
      '/api/items',
    ]);

    const serverSrc = [
      "app.all('/api/storyforge/family-trees', handler);",
      "app.get('/api/storyforge/images/*', serveImg);",
      "app.get('/api/dashboard/stats', stats);",
    ].join('\n');
    const uiSrc = [
      "export async function load(params: URLSearchParams) {",
      "  await fetch(`/api/dashboard/stats${params.size ? `?${params}` : ''}`);",
      "  await fetch('/api/storyforge/family-trees');",
      "  await fetch('/api/storyforge/images/chars/hero.png');",
      "}",
    ].join('\n');
    const srvRec = extractTsFile(repo, 'server.ts', serverSrc, { mtimeMs: 1, byteSize: serverSrc.length }, 'ts');
    assert.ok(srvRec.symbols.some((s) => s.kind === 'route' && s.name === 'ALL /api/storyforge/family-trees'));

    fs.writeFileSync(path.join(repo, 'server.ts'), serverSrc, 'utf8');
    fs.writeFileSync(path.join(repo, 'src/ui.ts'), uiSrc, 'utf8');
    const chk = await runArchCheck(repo, { scope: 'all', env });
    const apiDrift = chk.findings.filter((f) => f.rule === 'api_contract_drift');
    assert.equal(apiDrift.length, 0, `expected 0 api_contract_drift:\n${chk.formatted}`);
  });

  it('suppresses SQL parse_error on valid Postgres/Prisma migrations while keeping broken SQL flagged', async () => {
    const repo = mkTmp('besra-g17-sql-');
    const pgMig = [
      'create table if not exists site_settings (id integer primary key default 1, note text not null);',
      'insert into site_settings (id, note) select 1, \'hi\' where not exists (select 1 from site_settings where id = 1);',
    ].join('\n');
    const r1 = await extractSqlFile(repo, 'migrations/0002.sql', pgMig, { mtimeMs: 1, byteSize: pgMig.length });
    assert.equal(r1.parseError, null, `unexpected parseError: ${r1.parseError}`);

    const prismaMig = [
      'CREATE TYPE "InstagramProvider" AS ENUM (\'META\', \'ZERNIO\');',
      'CREATE TABLE "ZernioConnection" ("workspaceId" TEXT NOT NULL, CONSTRAINT "fk" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE);',
      'CREATE UNIQUE INDEX "idx" ON "ZernioConnection"("workspaceId" COLLATE "C");',
    ].join('\n');
    const r2 = await extractSqlFile(repo, 'prisma/migrations/001/migration.sql', prismaMig, { mtimeMs: 1, byteSize: prismaMig.length });
    assert.equal(r2.parseError, null, `unexpected prisma parseError: ${r2.parseError}`);

    const broken = 'CREATE TABLE broken (id INT, ;\n';
    const r3 = await extractSqlFile(repo, 'migrations/broken.sql', broken, { mtimeMs: 1, byteSize: broken.length });
    assert.equal(r3.parseError, 'SQL syntax error detected');
  });

  it('ignores Python docstring imports so __init__.py does not trigger fake cycles', () => {
    const repo = mkTmp('besra-g17-py-');
    const pkg = path.join(repo, 'pkg');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, '__init__.py'), 'from . import audit\n', 'utf8');
    const auditSrc = [
      '"""Audit module.',
      'Usage:',
      '    from pkg import audit',
      '    import pkg',
      '"""',
      'def record():',
      '    return True',
    ].join('\n');
    fs.writeFileSync(path.join(pkg, 'audit.py'), auditSrc, 'utf8');

    const rec = tryExtractWithRustKernel(repo, 'pkg/audit.py', auditSrc, { mtimeMs: 1, byteSize: auditSrc.length }, 'python', { fastKernel: true });
    if (rec) {
      const imps = rec.edges.filter((e) => e.kind === 'imports');
      assert.equal(imps.length, 0, `expected 0 docstring imports, got ${JSON.stringify(imps)}`);
    }
  });

  it('scopes env_drift and schema_drift per sub-project and accepts existing dotfiles in doc_drift', async () => {
    const repo = mkTmp('besra-g17-mono-');
    const dataDir = mkTmp('besra-g17-mono-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'app-a'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'app-b'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Repo\nSee `.gitignore` for ignored files.\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app-a', 'package.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(repo, 'app-a', '.env.example'), 'APP_A_KEY=\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app-a', 'schema.sql'), 'CREATE TABLE item (id INT PRIMARY KEY, title TEXT);\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app-a', 'index.ts'), 'export const k = process.env.APP_A_KEY;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app-b', 'package.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(repo, 'app-b', 'models.py'), 'from django.db import models\nclass Item(models.Model):\n    only_in_b = models.TextField()\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'app-b', 'index.ts'), 'export const k = process.env.APP_B_ONLY;\n', 'utf8');

    const chk = await runArchCheck(repo, { scope: 'all', env });
    assert.equal(chk.findings.some((f) => f.rule === 'doc_drift' && f.message.includes('.gitignore')), false, chk.formatted);
    assert.equal(chk.findings.some((f) => f.rule === 'env_drift' && f.file.startsWith('app-b/')), false, chk.formatted);
    assert.equal(chk.findings.some((f) => f.rule === 'schema_drift' && f.file.startsWith('app-b/')), false, chk.formatted);
  });

  it('matches JSX component callers in callers_of and auto-honors existing Rust kernel signatures', async () => {
    const repo = mkTmp('besra-g17-jsx-');
    const dataDir = mkTmp('besra-g17-jsx-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'QuizStudio.tsx'), 'export function QuizStudio() { return <div />; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'Page.tsx'), "import { QuizStudio } from './QuizStudio';\nexport function Page() { return <QuizStudio />; }\n", 'utf8');

    const res = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'callers_of', pattern: 'QuizStudio' }] }, { env });
    assert.equal(res.isError, false);
    assert.ok(res.text.includes('Page.tsx:2'), res.text);

    // Seed an index with a Rust kernel signature and confirm ensureRepoSynced keeps it without warning.
    const rRepo = mkTmp('besra-g17-rk-');
    const rData = mkTmp('besra-g17-rk-data-');
    const rEnv = { ...process.env, BESRA_DATA_DIR: rData };
    fs.writeFileSync(path.join(rRepo, 'main.cpp'), 'int add(int a, int b) { return a + b; }\n', 'utf8');
    const first = await ensureRepoSynced(rRepo, { fastKernel: true, env: rEnv });
    closeAllStores();
    const second = await ensureRepoSynced(rRepo, { env: rEnv });
    if (first.engine.startsWith('Rust kernel')) {
      assert.equal(second.engine, first.engine);
      assert.equal(second.kernelChanged, undefined);
    }
    const store = openRepoStore(rRepo, { env: rEnv });
    assert.ok(store.getFileCount() >= 1);
    store.close();
  });

  it('v0.3.2: preserves mixed batch_search queries, enforces word-boundary queryArea + entity fallback, scopes queryDocs links, and indexes PowerShell + PocketBase hooks', async () => {
    const repo = mkTmp('besra-g17-v032-');
    const dataDir = mkTmp('besra-g17-v032-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src/ai'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src/pages'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'migrations'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'engine/lib'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'pocketbase/pb_hooks'), { recursive: true });

    fs.writeFileSync(path.join(repo, 'src/ai/client.ts'), 'export function runAiClient() { return 1; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/pages/LeadDetailPage.ts'), 'export function LeadDetailPage() { return 2; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/pages/campaign.ts'), 'export function CampaignView() { return 3; }\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'migrations/001.sql'),
      'CREATE TABLE bookings (id INTEGER PRIMARY KEY, payment_method TEXT NOT NULL, payment_url TEXT);\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'README.md'),
      [
        '# App',
        '## Unrelated Images',
        'See `src/pages/campaign.ts` for images.',
        '',
        '## Character Canon',
        'Character facts live in `src/ai/client.ts` and stay consistent.',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'engine/bridge.ps1'),
      [
        '. (Join-Path $EngineDir "lib\\contact_manager.ps1")',
        'function Start-Bridge {',
        '  if ($path -eq "/api/contacts/sync-outlook" -and $req.HttpMethod -eq "POST") {',
        '    Invoke-OutlookContactsTwoWaySync',
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'engine/lib/contact_manager.ps1'),
      [
        'function Invoke-OutlookContactsTwoWaySync {',
        '  $plan = Invoke-PbApi -Method "GET" -Path "/api/cbre/contacts/sync-plan"',
        '  return $plan',
        '}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'pocketbase/pb_hooks/01_schema.pb.js'),
      'ensureCollection("contacts", [ T("contact_id", 240), B("sync_to_outlook") ]);\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'pocketbase/pb_hooks/06_contacts_api.pb.js'),
      'routerAdd("GET", "/api/cbre/contacts/sync-plan", (e) => { return e.json(200, { ok: true }); });\n',
      'utf8',
    );

    // 1. Word-boundary queryArea("ai") must not pull LeadDetailPage or campaign.
    const aiArea = await runArchMapTool({ cwd: repo, target: 'ai' }, { env });
    assert.ok(aiArea.text.includes('src/ai/client.ts'), aiArea.text);
    assert.equal(aiArea.text.includes('LeadDetailPage.ts'), false, aiArea.text);
    assert.equal(aiArea.text.includes('campaign.ts'), false, aiArea.text);

    // 2. Entity-field fallback when queryArea("payment") has no file path containing "payment".
    const payArea = await runArchMapTool({ cwd: repo, target: 'payment' }, { env });
    assert.ok(payArea.text.includes('bookings') && payArea.text.includes('payment_method'), payArea.text);

    // 3. queryDocs("character") must scope Document Links to matched sections (not Unrelated Images).
    const charDocs = await runArchMapTool({ cwd: repo, mode: 'docs', target: 'character' }, { env });
    assert.ok(charDocs.text.includes('Character Canon'), charDocs.text);
    assert.equal(charDocs.text.includes('src/pages/campaign.ts'), false, charDocs.text);

    // 4. PowerShell + PocketBase indexing & cross-layer api_route linking + FTS5 symbol fallback.
    const syncArea = await runArchMapTool({ cwd: repo, target: 'contact_manager' }, { env });
    assert.ok(syncArea.text.includes('Invoke-OutlookContactsTwoWaySync'), syncArea.text);
    const outlookArea = await runArchMapTool({ cwd: repo, target: 'outlook' }, { env });
    assert.ok(outlookArea.text.includes('Invoke-OutlookContactsTwoWaySync'), outlookArea.text);
    assert.ok(outlookArea.text.includes('contacts'), outlookArea.text);
    const store = openRepoStore(repo, { env });
    const pbEnt = store.db.prepare("SELECT name, source_kind FROM entities WHERE name = 'contacts'").get() as { name: string; source_kind: string } | undefined;
    assert.equal(pbEnt?.source_kind, 'pocketbase_collection');
    const apiLink = store.db
      .prepare("SELECT e.confidence, dst.rel_path FROM edges e JOIN files dst ON dst.id = e.to_file_id WHERE e.to_fqn = 'api:/api/cbre/contacts/sync-plan'")
      .get() as { confidence: string; rel_path: string } | undefined;
    assert.equal(apiLink?.confidence, 'api_route');
    assert.equal(apiLink?.rel_path, 'pocketbase/pb_hooks/06_contacts_api.pb.js');
    store.close();

    // 5. Mixed batch_search (regex + packet + glob) must NOT duplicate Query 1 or drop Query 3.
    const mixed = await runBatchSearchTool(
      {
        cwd: repo,
        queries: [
          { type: 'regex', path: 'src', pattern: 'runAiClient' },
          { type: 'packet', pattern: 'runAiClient' },
          { type: 'glob', path: 'engine', pattern: '**/*.ps1' },
        ],
      },
      { env },
    );
    assert.equal(mixed.isError, false);
    assert.equal((mixed.text.match(/^## Query 1 \[regex\]/gm) ?? []).length, 1, mixed.text);
    assert.ok(mixed.text.includes('## Query 3 [glob]'), mixed.text);
    assert.ok(mixed.text.includes('bridge.ps1'), mixed.text);
  });

  it('v0.3.3: ignores build-* / third_party / .tectum, suppresses C++20 [[nodiscard]] false parse_error, and resolves Kotlin dotted imports to :: FQNs', async () => {
    const repo = mkTmp('besra-g17-v033-');
    const dataDir = mkTmp('besra-g17-v033-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'build-ninja-120a'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'third_party/nlohmann'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.tectum'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'app/src/main/java/com/demo/core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'app/src/main/java/com/demo/ui'), { recursive: true });

    fs.writeFileSync(path.join(repo, 'build-ninja-120a/gen.cpp'), 'int gen() { return 0; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'third_party/nlohmann/json.hpp'), 'struct Json {};\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.tectum/cache.ts'), 'export const c = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src/binder.h'),
      [
        '#pragma once',
        'class Binder {',
        'public:',
        '  [[nodiscard]] int count() const noexcept { return 1; }',
        '  [[nodiscard]] bool contains(int x = {}) const;',
        '};',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'app/src/main/java/com/demo/core/TagProbe.kt'),
      'package com.demo.core\ndata class TagReport(val uid: String)\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'app/src/main/java/com/demo/ui/Screen.kt'),
      'package com.demo.ui\nimport com.demo.core.TagReport\nclass Screen { fun show(r: TagReport) = r.uid }\n',
      'utf8',
    );

    const walked = walkRepoSourceFiles(repo);
    assert.ok(!walked.some((f) => f.startsWith('build-ninja-120a/')), walked.join(','));
    assert.ok(!walked.some((f) => f.startsWith('third_party/')), walked.join(','));
    assert.ok(!walked.some((f) => f.startsWith('.tectum/')), walked.join(','));

    await ensureRepoSynced(repo, { fastKernel: true, env });
    const store = openRepoStore(repo, { env });
    const binderRow = store.db
      .prepare("SELECT parse_error FROM files WHERE rel_path = 'src/binder.h'")
      .get() as { parse_error: string | null } | undefined;
    assert.equal(binderRow?.parse_error, null, `unexpected C++20 parse_error: ${binderRow?.parse_error}`);

    const ktImp = store.db
      .prepare("SELECT dst.rel_path FROM edges e JOIN files src ON src.id = e.from_file_id JOIN files dst ON dst.id = e.to_file_id WHERE src.rel_path LIKE '%Screen.kt' AND e.kind = 'imports'")
      .get() as { rel_path: string } | undefined;
    assert.equal(ktImp?.rel_path, 'app/src/main/java/com/demo/core/TagProbe.kt');
    store.close();
  });

  it('v0.3.4: scopes auto/flow to symbol span, aggregates class method callers, filters TYPE_CHECKING cycles, balances cross-stack area, and skips i18n sibling docs', async () => {
    const repo = mkTmp('besra-g17-v034-');
    const dataDir = mkTmp('besra-g17-v034-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'frontend/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs/en'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs/de'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs/zh'), { recursive: true });

    // 1. Two unrelated functions in pkg/helpers.py to ensure auto(send_file) never leaks url_for callers/callees
    fs.writeFileSync(
      path.join(repo, 'pkg/helpers.py'),
      [
        'def _helper_a():',
        '    return 1',
        '',
        'def url_for(name):',
        '    return _helper_a()',
        '',
        'def _prepare_kwargs():',
        '    return {}',
        '',
        'def send_file(path):',
        '    return _prepare_kwargs()',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'pkg/auth.py'),
      'from pkg.helpers import url_for\ndef login():\n    return url_for("login")\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'pkg/views.py'),
      'from pkg.helpers import send_file\ndef download():\n    return send_file("a.txt")\n',
      'utf8',
    );

    // 2. Class with methods + receiver-stem call (`inventory.add_child` vs Group.add_child)
    fs.writeFileSync(
      path.join(repo, 'pkg/inventory.py'),
      [
        'class InventoryData:',
        '    def add_child(self, g, c):',
        '        return (g, c)',
        'class Group:',
        '    def add_child(self, c):',
        '        return c',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'pkg/loader.py'),
      'class Plugin:\n    def parse(self):\n        self.inventory.add_child("all", "web")\n',
      'utf8',
    );

    // 3. Python if TYPE_CHECKING cycle must NOT be flagged as a runtime cycle
    fs.writeFileSync(
      path.join(repo, 'pkg/mod_a.py'),
      'from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from pkg.mod_b import ModB\nclass ModA:\n    pass\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'pkg/mod_b.py'),
      'from pkg.mod_a import ModA\nclass ModB(ModA):\n    pass\n',
      'utf8',
    );

    // 4. Cross-stack files matching "session" (Python backend + TS frontend)
    for (let i = 0; i < 15; i++) {
      fs.writeFileSync(path.join(repo, `pkg/session_py_${i}.py`), `def handle_${i}():\n    return ${i}\n`, 'utf8');
    }
    fs.writeFileSync(
      path.join(repo, 'frontend/src/session_panel.tsx'),
      'export function SessionPanel() { return null; }\n',
      'utf8',
    );

    // 5. Localized docs alongside docs/en
    fs.writeFileSync(path.join(repo, 'docs/en/guide.md'), '# Guide\nCanonical docs.\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'docs/de/guide.md'), '# Anleitung\nTranslated.\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'docs/zh/guide.md'), '# 指南\nTranslated.\n', 'utf8');

    const walked = walkRepoSourceFiles(repo);
    assert.ok(walked.includes('docs/en/guide.md'), walked.join(','));
    assert.ok(!walked.includes('docs/de/guide.md'), walked.join(','));
    assert.ok(!walked.includes('docs/zh/guide.md'), walked.join(','));

    await ensureRepoSynced(repo, { fastKernel: true, env });
    const store = openRepoStore(repo, { env });

    const autoSend = await runArchMapTool({ mode: 'auto', target: 'send_file', cwd: repo }, { env });
    assert.ok(autoSend.text.includes('pkg/views.py'), autoSend.text);
    assert.ok(autoSend.text.includes('_prepare_kwargs'), autoSend.text);
    assert.ok(!autoSend.text.includes('pkg/auth.py'), `leaked file-level caller: ${autoSend.text}`);
    assert.ok(!autoSend.text.includes('_helper_a'), `leaked file-level callee: ${autoSend.text}`);

    const autoInv = await runArchMapTool({ mode: 'auto', target: 'InventoryData', cwd: repo }, { env });
    assert.ok(autoInv.text.includes('pkg/loader.py'), `missing class-method receiver caller: ${autoInv.text}`);

    const areaSess = await runArchMapTool({ mode: 'area', target: 'session', cwd: repo }, { env });
    assert.ok(areaSess.text.includes('frontend/src/session_panel.tsx'), `missing TS frontend in cross-stack area: ${areaSess.text}`);

    const findings = runDefaultChecks(store, null);
    const tcCycles = findings.filter((f) => f.rule === 'cycle' && (f.message.includes('mod_a.py') || f.message.includes('mod_b.py')));
    assert.equal(tcCycles.length, 0, `TYPE_CHECKING import flagged as cycle: ${JSON.stringify(tcCycles)}`);
    store.close();
  });

  it('v0.3.5: excludes Fake/Mock test doubles for prod callers, matches trailing snake_case stems, and binds constructor-assigned attributes', async () => {
    const repo = mkTmp('besra-g17-v035-');
    const dataDir = mkTmp('besra-g17-v035-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'app/core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'app/core/agent_controller.py'),
      [
        'class AgentController:',
        '    def get_state(self):',
        '        return "ok"',
        '    def _on_event(self, ev):',
        '        return ev',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'tests/fakes.py'),
      [
        'class FakeController:',
        '    def get_state(self):',
        '        return "fake"',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'app/core/main.py'),
      [
        'def run(controller, delegate_controller):',
        '    s = controller.get_state()',
        '    delegate_controller._on_event(s)',
        '    return s',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'app/core/inv_data.py'),
      'class InventoryData:\n    def add_host(self, h):\n        return h\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'app/core/inv_manager.py'),
      'class InventoryManager:\n    def add_host(self, h):\n        return h\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'tests/test_inv.py'),
      [
        'def make_holder():',
        '    holder = object()',
        '    holder.inventory = InventoryData()',
        '    return holder',
        'def test_add(holder):',
        '    holder.inventory.add_host("web1")',
      ].join('\n'),
      'utf8',
    );

    await ensureRepoSynced(repo, { fastKernel: true, env });
    const acCard = await runArchMapTool({ mode: 'flow', target: 'AgentController', cwd: repo }, { env });
    assert.ok(acCard.text.includes('app/core/main.py:2'), `missing prod controller.get_state caller: ${acCard.text}`);
    assert.ok(acCard.text.includes('app/core/main.py:3'), `missing delegate_controller._on_event caller: ${acCard.text}`);

    const invCard = await runArchMapTool({ mode: 'flow', target: 'InventoryData', cwd: repo }, { env });
    assert.ok(invCard.text.includes('tests/test_inv.py:6'), `missing constructor-bound holder.inventory.add_host caller: ${invCard.text}`);
  });

  it('v0.4.0: preserves external Python call prefixes, resolves lib/ & multiline Python imports, and binds Rust/Python receiver constructors in kernel v0.4.0', async () => {
    const repo = mkTmp('besra-g17-v040-');
    const dataDir = mkTmp('besra-g17-v040-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'lib/mypkg/inventory'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'test/units'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src/web'), { recursive: true });

    // 1. External module prefix must NOT falsely self-resolve to local wrapper function
    fs.writeFileSync(
      path.join(repo, 'src/web/helpers.py'),
      [
        'import werkzeug.utils',
        'def _prep():',
        '    return {}',
        'def send_from_directory(directory, path):',
        '    return werkzeug.utils.send_from_directory(directory, path, **_prep())',
      ].join('\n'),
      'utf8',
    );

    // 2. lib/-layout Python package + multiline parenthesized import from test/units/
    fs.writeFileSync(path.join(repo, 'lib/mypkg/__init__.py'), '', 'utf8');
    fs.writeFileSync(path.join(repo, 'lib/mypkg/inventory/__init__.py'), '', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'lib/mypkg/inventory/data.py'),
      'class InventoryData:\n    def add_child(self, g, c):\n        return (g, c)\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'test/units/test_inv.py'),
      [
        'from mypkg.inventory.data import (',
        '    InventoryData,',
        ')',
        'def test_it():',
        '    inv = InventoryData()',
        '    inv.add_child("all", "web")',
      ].join('\n'),
      'utf8',
    );

    await ensureRepoSynced(repo, { fastKernel: true, env });
    const store = openRepoStore(repo, { env });

    // Verify lib/ + multiline import resolved to lib/mypkg/inventory/data.py
    const impRow = store.db
      .prepare("SELECT dst.rel_path FROM edges e JOIN files src ON src.id = e.from_file_id JOIN files dst ON dst.id = e.to_file_id WHERE src.rel_path = 'test/units/test_inv.py' AND e.kind = 'imports'")
      .get() as { rel_path: string } | undefined;
    assert.equal(impRow?.rel_path, 'lib/mypkg/inventory/data.py');

    // Verify send_from_directory has NO fake self-recursion callee to src/web/helpers.py:4
    const sendCard = await runArchMapTool({ mode: 'auto', target: 'send_from_directory', cwd: repo }, { env });
    assert.ok(sendCard.text.includes('_prep'), sendCard.text);
    assert.ok(!sendCard.text.includes('calls -> send_from_directory (src/web/helpers.py:'), `false external self-call: ${sendCard.text}`);

    // Verify InventoryData shows multiline Symbol Importer + local constructor call
    const invCard = await runArchMapTool({ mode: 'flow', target: 'InventoryData', cwd: repo }, { env });
    assert.ok(invCard.text.includes('test/units/test_inv.py:2'), `missing multiline symbol importer: ${invCard.text}`);
    assert.ok(invCard.text.includes('test/units/test_inv.py:6'), `missing inv.add_child caller: ${invCard.text}`);
    store.close();
  });

  it('v0.4.1: preserves symbol-level call targets in TS/WASM Python and avoids PEP-328 stdlib shadowing cycles', async () => {
    const repo = mkTmp('besra-g17-v041-');
    const dataDir = mkTmp('besra-g17-v041-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src/pkg/json'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'web'), { recursive: true });

    // 1. PEP 328: `import json` inside `src/pkg/json/provider.py` must NOT resolve to `src/pkg/json/__init__.py`
    fs.writeFileSync(path.join(repo, 'src/pkg/__init__.py'), '', 'utf8');
    fs.writeFileSync(path.join(repo, 'src/pkg/json/__init__.py'), 'from .provider import DefaultProvider\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src/pkg/json/provider.py'),
      'import json\nclass DefaultProvider:\n    def dumps(self, obj):\n        return json.dumps(obj)\n',
      'utf8',
    );

    // 2. TypeScript imported call must preserve target symbol ID (not smash to file path)
    fs.writeFileSync(
      path.join(repo, 'web/auth.ts'),
      'export function verifyToken(t: string): boolean { return t.length > 0; }\nexport function signToken(u: string): string { return u; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'web/handler.ts'),
      'import { verifyToken, signToken } from "./auth";\nexport function handle(t: string) { return verifyToken(t) ? signToken(t) : ""; }\n',
      'utf8',
    );

    await ensureRepoSynced(repo, { fastKernel: false, env });
    const store = openRepoStore(repo, { env });

    // No circular import from provider.py -> src/pkg/json/__init__.py
    const cycleEdge = store.db
      .prepare("SELECT dst.rel_path FROM edges e JOIN files src ON src.id = e.from_file_id JOIN files dst ON dst.id = e.to_file_id WHERE src.rel_path = 'src/pkg/json/provider.py' AND e.kind = 'imports'")
      .all() as Array<{ rel_path: string }>;
    assert.equal(cycleEdge.some((r) => r.rel_path === 'src/pkg/json/__init__.py'), false, JSON.stringify(cycleEdge));

    // Both TS calls (`verifyToken` and `signToken`) must resolve to their distinct symbol IDs
    const verifyCard = await runArchMapTool({ mode: 'auto', target: 'verifyToken', cwd: repo }, { env });
    assert.ok(verifyCard.text.includes('web/handler.ts:2'), `missing TS verifyToken caller: ${verifyCard.text}`);
    const signCard = await runArchMapTool({ mode: 'auto', target: 'signToken', cwd: repo }, { env });
    assert.ok(signCard.text.includes('web/handler.ts:2'), `missing TS signToken caller: ${signCard.text}`);
    store.close();
  });

  it('v0.4.2: accepts flat hunk objects in apply_edits and merges repeated paths cleanly', async () => {
    const repo = mkTmp('besra-g17-v042-');
    const dataDir = mkTmp('besra-g17-v042-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.writeFileSync(path.join(repo, 'a.py'), 'def foo():\n    return 1\n\ndef bar():\n    return 2\n', 'utf8');
    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');
    const res = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [
          { path: 'a.py', target: 'return 1', replacement: 'return 10' } as unknown as never,
          { path: 'a.py', target: 'return 2', replacement: 'return 20' } as unknown as never,
        ],
      },
      { env },
    );
    assert.equal(res.isError, false, res.text);
    const updated = fs.readFileSync(path.join(repo, 'a.py'), 'utf8');
    assert.ok(updated.includes('return 10') && updated.includes('return 20'), updated);
  });

  it('v0.4.3: supports paths[] wholeWord bulk rename in apply_edits, object ranges in read_slices, and path-affinity generic test filtering', async () => {
    const repo = mkTmp('besra-g17-v043-');
    const dataDir = mkTmp('besra-g17-v043-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src/handlers'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests/handlers'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests/storage'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'src/handlers/base.py'),
      'def old_fn():\n    my_old_fn = 1\n    return old_fn\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'tests/handlers/test_base.py'),
      'def test_it():\n    assert old_fn() is not None\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'tests/storage/test_base.py'),
      'def test_storage():\n    assert True\n',
      'utf8',
    );

    // 1. Multi-file wholeWord rename must rename `old_fn` across both files without touching `my_old_fn`
    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');
    const editRes = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [
          {
            paths: ['src/handlers/base.py', 'tests/handlers/test_base.py'],
            target: 'old_fn',
            replacement: 'new_fn',
            replaceAll: true,
            wholeWord: true,
          } as unknown as never,
        ],
      },
      { env },
    );
    assert.equal(editRes.isError, false, editRes.text);
    const f1 = fs.readFileSync(path.join(repo, 'src/handlers/base.py'), 'utf8');
    const f2 = fs.readFileSync(path.join(repo, 'tests/handlers/test_base.py'), 'utf8');
    assert.ok(f1.includes('def new_fn():') && f1.includes('my_old_fn = 1') && f1.includes('return new_fn'), f1);
    assert.ok(f2.includes('assert new_fn()'), f2);

    // 2. read_slices must accept object ranges ({ start, end }) without throwing "object is not iterable"
    const { runReadSlicesTool } = await import('../src/tools/read-slices.js');
    const slRes = await runReadSlicesTool(
      {
        cwd: repo,
        slices: [{ path: 'src/handlers/base.py', ranges: [{ start: 1, end: 3 }] }],
      },
      { env },
    );
    assert.equal(slRes.isError, false, slRes.text);
    assert.ok(slRes.text.includes('def new_fn():'), slRes.text);

    // 3. Generic stem `base.py` in `src/handlers/base.py` must link `tests/handlers/test_base.py` NOT `tests/storage/test_base.py`
    await ensureRepoSynced(repo, { fastKernel: false, env });
    const store = openRepoStore(repo, { env });
    const { queryLinkedTests } = await import('../src/store/queries.js');
    const linked = queryLinkedTests(store, [], ['src/handlers/base.py'], [], [], 6);
    assert.ok(linked.some((l) => l.includes('tests/handlers/test_base.py')), linked.join('\n'));
    assert.equal(linked.some((l) => l.includes('tests/storage/test_base.py')), false, linked.join('\n'));
    store.close();
  });

  it('v0.5.0: refactor_plan separates code calls from field/local noise, apply_edits honors excludePattern, and subprojects surface in compact & SessionStart', async () => {
    const repo = mkTmp('besra-g17-v050-');
    const dataDir = mkTmp('besra-g17-v050-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'crates/core/src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'frontend/src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core"]\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'crates/core/Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'frontend/package.json'), '{"name":"fe","devDependencies":{"vitest":"^3.0.0"}}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'frontend/tsconfig.json'), '{}\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'crates/core/src/timer.rs'),
      'pub fn elapsed_ms(t: u64) -> u64 { t }\npub fn caller() -> u64 { elapsed_ms(5) }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'crates/core/src/metrics.rs'),
      'pub struct Stat { pub elapsed_ms: u64 }\npub fn show(s: &Stat) -> u64 { let elapsed_ms = s.elapsed_ms; elapsed_ms }\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'frontend/src/app.ts'), 'export const app = 1;\n', 'utf8');

    await ensureRepoSynced(repo, { fastKernel: false, env });

    // 1. refactor_plan separates timer.rs (edit target) from metrics.rs (field/local-only noise)
    const { runBatchSearchTool } = await import('../src/tools/batch-search.js');
    const plan = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'refactor_plan', pattern: 'elapsed_ms' }] },
      { env },
    );
    assert.equal(plan.isError, false, plan.text);
    assert.ok(plan.text.includes('crates/core/src/timer.rs'), plan.text);
    assert.ok(plan.text.includes('Field / Local-Only Noise') && plan.text.includes('crates/core/src/metrics.rs'), plan.text);

    // 2. apply_edits excludePattern skips struct fields/locals while renaming fn def & calls cleanly
    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');
    const ed = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [
          {
            paths: ['crates/core/src/timer.rs', 'crates/core/src/metrics.rs'],
            target: 'elapsed_ms',
            replacement: 'duration_since_ms',
            replaceAll: true,
            wholeWord: true,
            excludePattern: '(?:let|pub)\\s+elapsed_ms\\b|\\.elapsed_ms\\b',
          } as unknown as never,
        ],
      },
      { env },
    );
    assert.equal(ed.isError, false, ed.text);
    const timerAfter = fs.readFileSync(path.join(repo, 'crates/core/src/timer.rs'), 'utf8');
    const metricsAfter = fs.readFileSync(path.join(repo, 'crates/core/src/metrics.rs'), 'utf8');
    assert.ok(timerAfter.includes('pub fn duration_since_ms') && timerAfter.includes('duration_since_ms(5)'), timerAfter);
    assert.ok(metricsAfter.includes('pub elapsed_ms: u64') && metricsAfter.includes('s.elapsed_ms'), metricsAfter);

    // 3. Subprojects detected in compact map & SessionStart snapshot
    const compact = await runArchMapTool({ mode: 'compact', cwd: repo }, { env });
    assert.ok(compact.text.includes('frontend(ts/vitest)'), compact.text);
    const { buildTurnZeroSnapshot } = await import('../src/cli/session-start.js');
    const snap = await buildTurnZeroSnapshot(repo, { env, disableShadowSync: true });
    assert.ok(snap.includes('subprojects:') && snap.includes('frontend(ts)'), snap);
  });

  it('v0.5.1: tags transitive [LOOP->IO] callers in flow/auto with zero noise on pure helpers and preserves MCP/handoff under tight SessionStart budgets', async () => {
    const repo = mkTmp('besra-g17-v051-');
    const dataDir = mkTmp('besra-g17-v051-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.besra'), { recursive: true });

    // 1. I/O helper vs pure helper in Python + callers inside and outside a loop
    fs.writeFileSync(
      path.join(repo, 'src/repo.py'),
      [
        'def fetch_user(db, uid):',
        '    return db.execute("SELECT * FROM users WHERE id = ?", (uid,))',
        '',
        'def format_name(name):',
        '    return name.strip().title()',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/service.py'),
      [
        'from src.repo import fetch_user, format_name',
        'def load_all(db, ids):',
        '    out = []',
        '    for uid in ids:',
        '        u = fetch_user(db, uid)',
        '        out.append(format_name(u))',
        '    return out',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/single.py'),
      [
        'from src.repo import fetch_user',
        'def load_one(db, uid):',
        '    return fetch_user(db, uid)',
      ].join('\n'),
      'utf8',
    );

    // 2. TypeScript I/O helper called inside .forEach / for loop
    fs.writeFileSync(
      path.join(repo, 'src/api.ts'),
      'export async function syncContact(id: string) { return fetch(`/api/contacts/${id}`); }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/batch.ts'),
      [
        'import { syncContact } from "./api";',
        'export async function syncMany(ids: string[]) {',
        '  for (const id of ids) {',
        '    await syncContact(id);',
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );

    // 3. Long tree + community boilerplate + handoff to test boilerplate filtering & tight SessionStart priority clamping
    fs.writeFileSync(path.join(repo, 'LICENSE'), 'MIT\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'CODE_OF_CONDUCT.md'), 'be nice\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.DS_Store'), 'junk\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"demo"}\n', 'utf8');
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(repo, `extra_file_${i}_with_long_name.txt`), 'x\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.besra/handoff.md'), '- Goal: Verify safe clamping\n- Next: Run tests\n', 'utf8');

    await ensureRepoSynced(repo, { fastKernel: false, env });

    const pyIoFlow = await runArchMapTool({ mode: 'flow', target: 'fetch_user', cwd: repo }, { env });
    assert.ok(pyIoFlow.text.includes('src/service.py:5') && pyIoFlow.text.includes('[LOOP->IO]'), pyIoFlow.text);
    const loadOneLine = pyIoFlow.text.split('\n').find((l) => l.includes('src/single.py:3'));
    assert.ok(loadOneLine && !loadOneLine.includes('[LOOP->IO]'), `outside-loop call falsely tagged: ${loadOneLine}`);

    const pureFlow = await runArchMapTool({ mode: 'flow', target: 'format_name', cwd: repo }, { env });
    assert.equal(pureFlow.text.includes('[LOOP->IO]'), false, `pure helper must never get [LOOP->IO]: ${pureFlow.text}`);

    const tsIoAuto = await runArchMapTool({ mode: 'auto', target: 'syncContact', cwd: repo }, { env });
    assert.ok(tsIoAuto.text.includes('src/batch.ts:4') && tsIoAuto.text.includes('[LOOP->IO]'), tsIoAuto.text);

    const { buildTurnZeroSnapshot } = await import('../src/cli/session-start.js');
    const fullSnap = await buildTurnZeroSnapshot(repo, { env, disableShadowSync: true });
    assert.ok(fullSnap.includes('package.json'), `real manifest missing: ${fullSnap}`);
    assert.equal(/\b(?:LICENSE|CODE_OF_CONDUCT\.md|\.DS_Store)\b/.test(fullSnap), false, `boilerplate leaked: ${fullSnap}`);
    const tightSnap = await buildTurnZeroSnapshot(repo, { env, disableShadowSync: true, maxBytes: 380 });
    assert.ok(tightSnap.includes('handoff:'), `handoff was truncated: ${tightSnap}`);
    assert.ok(tightSnap.includes('MCP: pass cwd='), `MCP instruction was truncated: ${tightSnap}`);
  });

  it('v0.6.0: auto-rebuilds stale schema v9 DBs, propagates 1-hop cross-file return_type calls, and performs AST-backed astRename across Rust/TS/Python', async () => {
    const repo = mkTmp('besra-g17-v060-');
    const dataDir = mkTmp('besra-g17-v060-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'py'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'ts'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'rs'), { recursive: true });

    // --- 1. 1-hop cross-file return_type propagation (Python + TS + Rust) ---
    // Two distinct classes both implement `process` / `charge` / `run` so bare name or stem heuristics cannot guess.
    fs.writeFileSync(
      path.join(repo, 'py/models.py'),
      [
        'class BillingEngine:',
        '    def execute(self, amount: int) -> bool:',
        '        return amount > 0',
        '',
        'class DummyEngine:',
        '    def execute(self, amount: int) -> bool:',
        '        return False',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'py/factory.py'),
      [
        'from py.models import BillingEngine',
        'def acquire_worker() -> BillingEngine:',
        '    return BillingEngine()',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'py/caller.py'),
      [
        'from py.factory import acquire_worker',
        'def handle():',
        '    handle_obj = acquire_worker()',
        '    handle_obj.execute(42)',
        '    acquire_worker().execute(7)',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      path.join(repo, 'ts/clients.ts'),
      [
        'export class StripeGateway { charge(cents: number): boolean { return cents > 0; } }',
        'export class MockGateway { charge(cents: number): boolean { return false; } }',
        'export async function createPaymentGateway(): Promise<StripeGateway> { return new StripeGateway(); }',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'ts/checkout.ts'),
      [
        'import { createPaymentGateway } from "./clients";',
        'export async function pay() {',
        '  const gw = await createPaymentGateway();',
        '  return gw.charge(999);',
        '}',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      path.join(repo, 'rs/engine.rs'),
      [
        'pub struct QueryPlanner;',
        'impl QueryPlanner { pub fn dispatch(&self) -> u64 { 1 } }',
        'pub struct NoopPlanner;',
        'impl NoopPlanner { pub fn dispatch(&self) -> u64 { 0 } }',
        'pub fn build_planner() -> Result<QueryPlanner, String> { Ok(QueryPlanner) }',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'rs/runner.rs'),
      [
        'use crate::engine::build_planner;',
        'pub fn go() -> u64 {',
        '    let p = build_planner();',
        '    p.dispatch()',
        '}',
      ].join('\n'),
      'utf8',
    );

    await ensureRepoSynced(repo, { fastKernel: false, env });
    const store = openRepoStore(repo, { env });

    // Verify return_type column populated for Python, TS, and Rust factory functions.
    const retRows = store.db
      .prepare("SELECT name, return_type FROM symbols WHERE name IN ('acquire_worker', 'createPaymentGateway', 'build_planner')")
      .all() as Array<{ name: string; return_type: string | null }>;
    const retByName = new Map(retRows.map((r) => [r.name, r.return_type]));
    assert.equal(retByName.get('acquire_worker'), 'BillingEngine');
    assert.equal(retByName.get('createPaymentGateway'), 'StripeGateway');
    assert.equal(retByName.get('build_planner'), 'QueryPlanner');

    // Verify cross-file calls resolved to the exact return-type class methods with confidence = 'return_type'.
    const pyEdges = store.db
      .prepare(
        `SELECT s.fqn, e.confidence, e.line FROM edges e
         JOIN files sf ON sf.id = e.from_file_id
         JOIN symbols s ON s.id = e.to_symbol_id
         WHERE sf.rel_path = 'py/caller.py' AND e.kind = 'calls' AND e.confidence = 'return_type'`,
      )
      .all() as Array<{ fqn: string; confidence: string; line: number }>;
    assert.ok(pyEdges.length >= 2, `expected >=2 Python return_type edges, got ${JSON.stringify(pyEdges)}`);
    assert.ok(pyEdges.every((e) => e.fqn.includes('BillingEngine') && e.fqn.endsWith('execute')), JSON.stringify(pyEdges));

    const tsEdge = store.db
      .prepare(
        `SELECT s.fqn, e.confidence FROM edges e
         JOIN files sf ON sf.id = e.from_file_id
         JOIN symbols s ON s.id = e.to_symbol_id
         WHERE sf.rel_path = 'ts/checkout.ts' AND e.kind = 'calls' AND e.confidence = 'return_type'`,
      )
      .get() as { fqn: string; confidence: string } | undefined;
    assert.ok(tsEdge && tsEdge.fqn.includes('StripeGateway') && tsEdge.fqn.endsWith('charge'), JSON.stringify(tsEdge));

    const rsEdge = store.db
      .prepare(
        `SELECT s.fqn, e.confidence FROM edges e
         JOIN files sf ON sf.id = e.from_file_id
         JOIN symbols s ON s.id = e.to_symbol_id
         WHERE sf.rel_path = 'rs/runner.rs' AND e.kind = 'calls' AND e.confidence = 'return_type'`,
      )
      .get() as { fqn: string; confidence: string } | undefined;
    assert.ok(rsEdge && rsEdge.fqn.includes('QueryPlanner') && rsEdge.fqn.endsWith('dispatch'), JSON.stringify(rsEdge));

    // --- 2. Stale INDEX_SCHEMA_VERSION ('9') auto-invalidates & rebuilds cleanly ---
    store.setMeta('index_schema_version', '9');
    store.close();
    closeAllStores();
    const rebuilt = await ensureRepoSynced(repo, { fastKernel: false, env });
    assert.equal(rebuilt.strategy, 'cold');
    const store2 = openRepoStore(repo, { env });
    assert.equal(store2.getMeta('index_schema_version'), INDEX_SCHEMA_VERSION);
    store2.close();

    // --- 3. True AST-backed astRename across Rust, TypeScript, and Python ---
    fs.writeFileSync(
      path.join(repo, 'rs/timer.rs'),
      [
        '// elapsed_ms measures wall time',
        'pub struct Metric { pub elapsed_ms: u64 }',
        'pub fn elapsed_ms(t: u64) -> u64 { t }',
        'pub fn report(s: &Metric, start: u64) -> Metric {',
        '    let label = "elapsed_ms";',
        '    let elapsed_ms = crate::timer::elapsed_ms(start);',
        '    let _ = (label, s.elapsed_ms, elapsed_ms);',
        '    let _m1 = format!("{} ms", s.elapsed_ms);',
        '    let _m2 = format!("{} ms", obj.elapsed_ms(start));',
        '    let _m3 = json!({ "duration_ms": elapsed_ms(start) });',
        '    let _m4 = emit!(Metric { elapsed_ms: elapsed_ms(start) });',
        '    Metric { elapsed_ms: elapsed_ms(start) }',
        '}',
        'pub fn show(elapsed_ms: u64) -> u64 { elapsed_ms }',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'rs/use_timer.rs'),
      [
        'use crate::timer::elapsed_ms;',
        'pub fn bench(t: u64) -> u64 { elapsed_ms(t) }',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'ts/api.ts'),
      [
        '// fetchUser helper',
        'export interface ApiShape { fetchUser: string }',
        'export function fetchUser(id: string): string { return id; }',
        'export function wrap(fetchUser: string): string { return fetchUser; }',
        'export function run(res: ApiShape, api: { fetchUser: (id: string) => string }) {',
        '  const tag = "fetchUser";',
        '  const obj = { fetchUser: fetchUser("1") };',
        '  return [tag, res.fetchUser, obj.fetchUser, api.fetchUser("2")];',
        '}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'py/inv.py'),
      [
        '# get_host lookup',
        'def get_host(name: str, get_host: str = "") -> str:',
        '    return name or get_host',
        'def call_it(obj, inv):',
        '    tag = "get_host"',
        '    a = get_host("a", get_host="kw")',
        '    b = inv.get_host("b")',
        '    return (tag, obj.get_host, a, b)',
      ].join('\n'),
      'utf8',
    );

    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');

    // Rust AST rename: no excludePattern needed, handles same-line field+call & let-shadow+call!
    const rsEd = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [
          {
            paths: ['rs/timer.rs', 'rs/use_timer.rs'],
            target: 'elapsed_ms',
            replacement: 'elapsed_millis',
            astRename: true,
          } as unknown as never,
        ],
      },
      { env },
    );
    assert.equal(rsEd.isError, false, rsEd.text);
    const rsTimer = fs.readFileSync(path.join(repo, 'rs/timer.rs'), 'utf8');
    const rsUse = fs.readFileSync(path.join(repo, 'rs/use_timer.rs'), 'utf8');
    assert.ok(rsTimer.includes('// elapsed_ms measures wall time'), rsTimer);
    assert.ok(rsTimer.includes('pub struct Metric { pub elapsed_ms: u64 }'), rsTimer);
    assert.ok(rsTimer.includes('pub fn elapsed_millis(t: u64) -> u64 { t }'), rsTimer);
    assert.ok(rsTimer.includes('let label = "elapsed_ms";'), rsTimer);
    assert.ok(rsTimer.includes('let elapsed_ms = crate::timer::elapsed_millis(start);'), rsTimer);
    assert.ok(rsTimer.includes('let _ = (label, s.elapsed_ms, elapsed_ms);'), rsTimer);
    assert.ok(rsTimer.includes('let _m1 = format!("{} ms", s.elapsed_ms);'), rsTimer);
    assert.ok(rsTimer.includes('let _m2 = format!("{} ms", obj.elapsed_millis(start));'), rsTimer);
    assert.ok(rsTimer.includes('let _m3 = json!({ "duration_ms": elapsed_millis(start) });'), rsTimer);
    assert.ok(rsTimer.includes('let _m4 = emit!(Metric { elapsed_ms: elapsed_millis(start) });'), rsTimer);
    assert.ok(rsTimer.includes('Metric { elapsed_ms: elapsed_millis(start) }'), rsTimer);
    assert.ok(rsTimer.includes('pub fn show(elapsed_ms: u64) -> u64 { elapsed_ms }'), rsTimer);
    assert.ok(rsUse.includes('use crate::timer::elapsed_millis;'), rsUse);
    assert.ok(rsUse.includes('elapsed_millis(t)'), rsUse);

    // TS AST rename
    const tsEd = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [{ path: 'ts/api.ts', target: 'fetchUser', replacement: 'loadUser', astRename: true } as unknown as never],
      },
      { env },
    );
    assert.equal(tsEd.isError, false, tsEd.text);
    const tsApi = fs.readFileSync(path.join(repo, 'ts/api.ts'), 'utf8');
    assert.ok(tsApi.includes('// fetchUser helper'), tsApi);
    assert.ok(tsApi.includes('export interface ApiShape { fetchUser: string }'), tsApi);
    assert.ok(tsApi.includes('export function loadUser(id: string): string'), tsApi);
    assert.ok(tsApi.includes('export function wrap(fetchUser: string): string { return fetchUser; }'), tsApi);
    assert.ok(tsApi.includes('const tag = "fetchUser";'), tsApi);
    assert.ok(tsApi.includes('const obj = { fetchUser: loadUser("1") };'), tsApi);
    assert.ok(tsApi.includes('res.fetchUser, obj.fetchUser, api.loadUser("2")'), tsApi);

    // Python AST rename
    const pyEd = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [{ path: 'py/inv.py', target: 'get_host', replacement: 'fetch_host', astRename: true } as unknown as never],
      },
      { env },
    );
    assert.equal(pyEd.isError, false, pyEd.text);
    const pyInv = fs.readFileSync(path.join(repo, 'py/inv.py'), 'utf8');
    assert.ok(pyInv.includes('# get_host lookup'), pyInv);
    assert.ok(pyInv.includes('def fetch_host(name: str, get_host: str = "") -> str:'), pyInv);
    assert.ok(pyInv.includes('return name or get_host'), pyInv);
    assert.ok(pyInv.includes('tag = "get_host"'), pyInv);
    assert.ok(pyInv.includes('a = fetch_host("a", get_host="kw")'), pyInv);
    assert.ok(pyInv.includes('b = inv.fetch_host("b")'), pyInv);
    assert.ok(pyInv.includes('obj.get_host'), pyInv);
  });

  it('v0.6.3: detects Django/lib Python runners, emits read_slices symbol deps:, exhaustive refactor_plan, apply_edits verify hint, and routes plain TS to Rust disk batch', async () => {
    const repo = mkTmp('besra-g17-v063-');
    const dataDir = mkTmp('besra-g17-v063-data-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'tests/handlers'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'django/core/handlers'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });

    // 1. Django runtests.py detection
    fs.writeFileSync(path.join(repo, 'tests/runtests.py'), 'import sys; print("ok")\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'django/core/handlers/base.py'), 'def handle(): return 1\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'tests/handlers/tests.py'), 'def test_ok(): pass\n', 'utf8');
    const { detectProjectCheckProviders } = await import('../src/tools/run-checks.js');
    const djProvs = detectProjectCheckProviders(repo);
    assert.ok(djProvs.some((p) => p.id === 'django-runtests' && p.command.includes('tests/runtests.py')), JSON.stringify(djProvs));

    // Ansible-style lib/ + test/ PYTHONPATH prefix detection
    const ansRepo = mkTmp('besra-g17-v063-ans-');
    fs.mkdirSync(path.join(ansRepo, 'lib/ansible'), { recursive: true });
    fs.mkdirSync(path.join(ansRepo, 'test/units'), { recursive: true });
    fs.writeFileSync(path.join(ansRepo, 'test/units/test_inv.py'), 'def test_x(): pass\n', 'utf8');
    const ansProvs = detectProjectCheckProviders(ansRepo);
    const pyProv = ansProvs.find((p) => p.id === 'pytest');
    if (pyProv) {
      assert.ok(pyProv.command.includes('PYTHONPATH='), pyProv.command);
    }

    // 2. read_slices({ symbols }) emits deps: with (unique) vs (shared) tags on Python & TS
    fs.writeFileSync(
      path.join(repo, 'src/move_me.py'),
      [
        'import itertools',
        'import os',
        'from typing import Optional',
        '',
        'def order_patterns(p: Optional[str]):',
        '    return list(itertools.chain([p]))',
        '',
        'def other_fn(p: Optional[str]):',
        '    return os.path.join("a", p or "")',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src/plain_helper.ts'),
      [
        'import { fmtValue } from "./fmt";',
        'export function computeTotal(a: number, b: number): string {',
        '  return fmtValue(a + b);',
        '}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'src/fmt.ts'), 'export function fmtValue(n: number): string { return String(n); }\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src/complex_types.ts'),
      [
        'export interface WidgetMeta { id: string }',
        'export function makeWidget(id: string): WidgetMeta { return { id }; }',
      ].join('\n'),
      'utf8',
    );

    await ensureRepoSynced(repo, { fastKernel: true, env });
    const { runReadSlicesTool } = await import('../src/tools/read-slices.js');
    const pySl = await runReadSlicesTool({ cwd: repo, symbols: ['order_patterns'] }, { env });
    assert.equal(pySl.isError, false, pySl.text);
    assert.ok(pySl.text.includes('deps:') && pySl.text.includes('itertools (unique)') && pySl.text.includes('Optional (shared)'), pySl.text);

    // 3. refactor_plan emits exhaustive header + direct astRename tip; apply_edits emits verify: hint
    const { runBatchSearchTool } = await import('../src/tools/batch-search.js');
    const rp = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'refactor_plan', pattern: 'computeTotal' }] }, { env });
    assert.ok(rp.text.includes('exhaustive, no follow-up grep needed'), rp.text);
    assert.ok(rp.text.includes('skip dryRun'), rp.text);

    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');
    const ed = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [{ path: 'src/fmt.ts', hunks: [{ target: 'String(n)', replacement: '`${n}`' }] }],
      },
      { env },
    );
    assert.equal(ed.isError, false, ed.text);
    assert.ok(ed.text.includes('verify: run_checks({affectedTests:true})'), ed.text);

    // 4. Plain TS import resolution + symbol indexing works cleanly on fastKernel
    const store = openRepoStore(repo, { env });
    const plainEdge = store.db
      .prepare(
        `SELECT dst.rel_path FROM edges e
         JOIN files sf ON sf.id = e.from_file_id
         JOIN files dst ON dst.id = e.to_file_id
         WHERE sf.rel_path = 'src/plain_helper.ts' AND e.kind = 'imports'`,
      )
      .get() as { rel_path: string } | undefined;
    assert.equal(plainEdge?.rel_path, 'src/fmt.ts');
    const complexSym = store.db
      .prepare("SELECT name, kind FROM symbols WHERE name = 'WidgetMeta'")
      .get() as { name: string; kind: string } | undefined;
    assert.equal(complexSym?.kind, 'interface');
    store.close();
  });

  it('v0.6.4: run_checks cmd alias + compile/test split + py_compile fallback, read_slices lineRanges deps:, refactor_plan non-truncating paths, and astRename clean footer', async () => {
    const repo = mkTmp('besra-g17-v064-');
    const dataDir = mkTmp('besra-g17-v064-db-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    execFileSync('git', ['init', '-q'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@besra.local'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Besra Test'], { cwd: repo, windowsHide: true });

    // 1. run_checks accepts `cmd` alias and string entries without crashing
    const { runChecksTool } = await import('../src/tools/run-checks.js');
    const aliasRes = await runChecksTool(
      {
        cwd: repo,
        commands: [
          { name: 'alias-cmd', cmd: 'node -e "console.log(42)"' },
          'node -e "console.log(99)"',
        ],
      },
      { env },
    );
    assert.equal(aliasRes.isError, false, aliasRes.text);
    assert.ok(aliasRes.text.includes('42') && aliasRes.text.includes('99'), aliasRes.text);

    // 2. Python repo: compile:true runs py_compile (NOT pytest), and affectedTests excludes examples/ + falls back on external ModuleNotFoundError
    fs.mkdirSync(path.join(repo, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'examples', 'demo', 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'pkg', 'mod.py'),
      [
        'import itertools',
        'from typing import Optional',
        '',
        'def extract_me(items):',
        '    return list(itertools.chain.from_iterable(items))',
        '',
        'def keep_here(x: Optional[str]) -> str:',
        '    return x or ""',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'tests', 'test_mod.py'),
      'import nonexistent_ext_dep_xyz_987\nfrom pkg.mod import extract_me\ndef test_ok(): assert extract_me([[1]]) == [1]\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'examples', 'demo', 'tests', 'test_demo.py'),
      'from pkg.mod import extract_me\ndef test_demo(): assert True\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'pyproject.toml'), '[project]\nname = "demo"\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, windowsHide: true });
    // Dirty pkg/mod.py so affectedTests/compile detect it
    fs.writeFileSync(
      path.join(repo, 'pkg', 'mod.py'),
      fs.readFileSync(path.join(repo, 'pkg', 'mod.py'), 'utf8') + '# touch\n',
      'utf8',
    );

    await ensureRepoSynced(repo, { env });
    const compileOnly = await runChecksTool({ cwd: repo, compile: true }, { env });
    assert.equal(compileOnly.isError, false, compileOnly.text);
    assert.ok(compileOnly.text.includes('py_compile'), compileOnly.text);
    assert.ok(!compileOnly.text.includes('affected-pytest'), compileOnly.text);

    const affFallback = await runChecksTool({ cwd: repo, affectedTests: true }, { env });
    assert.equal(affFallback.isError, false, affFallback.text);
    assert.ok(affFallback.text.includes('env-unavailable'), affFallback.text);
    assert.ok(affFallback.text.includes('fallback py_compile PASS'), affFallback.text);
    assert.ok(!affFallback.text.includes('examples/demo/tests/test_demo.py'), affFallback.text);

    // 3. read_slices lineRanges emits deps: (unique vs shared) while skipping import lines; omits deps: on full-file read
    const { runReadSlicesTool } = await import('../src/tools/read-slices.js');
    const partialSlice = await runReadSlicesTool({ cwd: repo, lineRanges: ['pkg/mod.py:1-6'] }, { env });
    assert.equal(partialSlice.isError, false, partialSlice.text);
    assert.ok(partialSlice.text.includes('deps:') && partialSlice.text.includes('itertools (unique)'), partialSlice.text);
    assert.ok(!partialSlice.text.includes('Optional ('), `import line should not count as usage: ${partialSlice.text}`);

    const fullSlice = await runReadSlicesTool({ cwd: repo, lineRanges: ['pkg/mod.py:1-20'] }, { env });
    assert.equal(fullSlice.isError, false, fullSlice.text);
    assert.ok(!fullSlice.text.includes('deps:'), `full-file read should omit deps:: ${fullSlice.text}`);

    // 4. refactor_plan bundled with 3 sibling text queries over 28 files NEVER truncates `### apply_edits Ready` paths
    fs.mkdirSync(path.join(repo, 'src', 'many'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'many', 'def.ts'),
      'export interface LegacyStatusCard { id: string; ok: boolean; }\n',
      'utf8',
    );
    const createdPaths = ['src/many/def.ts'];
    for (let i = 1; i <= 27; i++) {
      const rel = `src/many/component_module_feature_panel_entry_${String(i).padStart(2, '0')}.ts`;
      createdPaths.push(rel);
      fs.writeFileSync(
        path.join(repo, rel),
        `import { LegacyStatusCard } from './def';\nexport function render${i}(s: LegacyStatusCard): boolean { return s.ok; }\n`,
        'utf8',
      );
    }
    await ensureRepoSynced(repo, { env });
    const { runBatchSearchTool } = await import('../src/tools/batch-search.js');
    const rpRes = await runBatchSearchTool(
      {
        cwd: repo,
        queries: [
          { type: 'refactor_plan', pattern: 'LegacyStatusCard' },
          { type: 'text', pattern: 'LegacyStatusCard', path: 'src/many' },
          { type: 'text', pattern: 'render1', path: 'src/many' },
          { type: 'text', pattern: 'render2', path: 'src/many' },
        ],
      },
      { env },
    );
    assert.equal(rpRes.isError, false, rpRes.text);
    assert.ok(rpRes.text.includes('### apply_edits Ready'), rpRes.text);
    const pathsMatch = /paths: (\[[^\n]+\])/.exec(rpRes.text);
    assert.ok(pathsMatch?.[1], `expected intact paths JSON in refactor_plan:\n${rpRes.text}`);
    const parsedPaths = JSON.parse(pathsMatch[1]) as string[];
    assert.equal(parsedPaths.length, 28, `expected all 28 files in paths, got ${parsedPaths.length}`);

    // 5. apply_edits astRename emits 0 remaining defs footer + suppresses pre-existing non-parse noise on pure rename
    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');
    const renRes = await runApplyEditsTool(
      {
        cwd: repo,
        edits: JSON.stringify([{ paths: createdPaths, target: 'LegacyStatusCard', replacement: 'NextStatusCard', astRename: true }]),
      },
      { env },
    );
    assert.equal(renRes.isError, false, renRes.text);
    assert.ok(renRes.text.includes('astRename(LegacyStatusCard->NextStatusCard): 0 remaining defs (skip re-grep)'), renRes.text);
    assert.ok(renRes.text.includes('| clean |'), `expected clean delta on pure rename:\n${renRes.text}`);
    assert.ok(renRes.text.includes('[runs ') && renRes.text.includes('; skip shell]'), `expected explicit provider skip-shell verifyHint:\n${renRes.text}`);

    const agentsTpl = fs.readFileSync(path.join(process.cwd(), 'src', 'templates', 'AGENTS.md'), 'utf8');
    assert.ok(agentsTpl.includes('batched `read_slices`'), `expected AGENTS.md to prefer batched read_slices:\n${agentsTpl}`);
  });

  it('v0.6.6: suppresses benign C++20/CUDA/Win32/kernel parse errors, emits polyglot deps:@L<n>, and adds doctor version/fleet lines', async () => {
    const repo = mkTmp('besra-g17-v066-');
    const dataDir = mkTmp('besra-g17-v066-db-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };

    // 1. C++ modern/CUDA/Win32/kernel constructs yield parseError:null while truly broken C++ still errors
    const { extractCppFile } = await import('../src/extractors/cpp-extractor.js');
    const benignCpp = [
      'BOOL WINAPI handle_console_event(DWORD event) { return TRUE; }',
      'void CUDART_CB collect_cb(void* opaque) noexcept {}',
      '[[nodiscard]] friend constexpr bool operator==(const Key&, const Key&) = default;',
      'void f() { auto x = typename Core::Member{.a = 1}; }',
      'NINFER_GUARDED_TEST_MAIN(run)',
      '',
    ].join('\n');
    const okRec = await extractCppFile(repo, 'src/ok.cpp', benignCpp, { mtimeMs: 1, byteSize: benignCpp.length }, 'cpp');
    assert.equal(okRec.parseError, null, `expected null parseError for benign modern C++, got: ${okRec.parseError}`);

    const brokenCpp = 'int broken( { return;;;\n';
    const badRec = await extractCppFile(repo, 'src/bad.cpp', brokenCpp, { mtimeMs: 1, byteSize: brokenCpp.length }, 'cpp');
    assert.ok(badRec.parseError && badRec.parseError.includes('syntax error'), `expected parseError for broken C++, got: ${badRec.parseError}`);

    // 2. Polyglot read_slices deps: with @L<n> line pointers (Py, Go, PHP, Kotlin, C++)
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'a.py'),
      'import itertools\nfrom typing import Optional\n\ndef f(xs):\n    return list(itertools.chain.from_iterable(xs))\n\ndef g(x: Optional[str]):\n    return x\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'a.go'),
      'package main\n\nimport (\n    "fmt"\n    "strings"\n)\n\nfunc one() { fmt.Println(1) }\nfunc two() string { return strings.TrimSpace("x") }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'a.php'),
      '<?php\nuse App\\Http\\Router;\nuse App\\Log\\Logger;\nfunction one() { return new Router(); }\nfunction two() { return new Logger(); }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'a.kt'),
      'package app\nimport kotlinx.coroutines.CoroutineScope\nimport java.io.File\nfun one(s: CoroutineScope) = s\nfun two(f: File) = f\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'a.cpp'),
      '#include <string_view>\nusing std::string_view;\nusing std::size_t;\nvoid one(string_view s) {}\nvoid two(size_t n) {}\n',
      'utf8',
    );
    const { runReadSlicesTool } = await import('../src/tools/read-slices.js');
    const py = await runReadSlicesTool({ cwd: repo, lineRanges: ['src/a.py:1-5'] }, { env });
    assert.ok(py.text.includes('itertools (unique)@L1'), py.text);
    const go = await runReadSlicesTool({ cwd: repo, lineRanges: ['src/a.go:1-8'] }, { env });
    assert.ok(go.text.includes('fmt (unique)@L4'), go.text);
    const php = await runReadSlicesTool({ cwd: repo, lineRanges: ['src/a.php:1-4'] }, { env });
    assert.ok(php.text.includes('Router (unique)@L2'), php.text);
    const kt = await runReadSlicesTool({ cwd: repo, lineRanges: ['src/a.kt:1-4'] }, { env });
    assert.ok(kt.text.includes('CoroutineScope (unique)@L2'), kt.text);
    const cpp = await runReadSlicesTool({ cwd: repo, lineRanges: ['src/a.cpp:1-4'] }, { env });
    assert.ok(cpp.text.includes('string_view (unique)@L2'), cpp.text);

    // 3. runBesraDoctor reports version: line cleanly
    const { runBesraDoctor } = await import('../src/cli/doctor.js');
    const doc = await runBesraDoctor({ cwd: repo, env });
    assert.ok(doc.lines.some((l) => l.startsWith('version: besra v')), doc.lines.join('\n'));
  });

  it('v0.6.7: doctor --prune-dry-run and --prune remove deleted-repo & legacy orphan DBs while preserving live repos', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const liveRepo = mkTmp('besra-g17-v067-live-');
    const dataDir = mkTmp('besra-g17-v067-db-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    const reposDir = path.join(dataDir, 'repos');
    fs.mkdirSync(reposDir, { recursive: true });

    const makeDb = (name: string, meta: Record<string, string>): string => {
      const p = path.join(reposDir, name);
      const db = new DatabaseSync(p);
      db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE edges (id INTEGER);');
      const ins = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
      for (const [k, v] of Object.entries(meta)) ins.run(k, v);
      db.close();
      return p;
    };

    const liveDb = makeDb('live.db', { repo_root: liveRepo, index_schema_version: '10' });
    const deadDb = makeDb('dead.db', { repo_root: path.join(liveRepo, 'does-not-exist-xyz'), index_schema_version: '10' });
    const legacyDb = makeDb('legacy.db', { index_schema_version: '8' });

    const { runBesraDoctor } = await import('../src/cli/doctor.js');
    const dry = await runBesraDoctor({ cwd: liveRepo, env, pruneDryRun: true });
    assert.ok(dry.lines.some((l) => l.includes('[dry-run] would remove 2 orphan DB(s)') && l.includes('1 live repo(s) kept')), dry.lines.join('\n'));
    assert.ok(fs.existsSync(liveDb) && fs.existsSync(deadDb) && fs.existsSync(legacyDb));

    const real = await runBesraDoctor({ cwd: liveRepo, env, prune: true });
    assert.ok(real.lines.some((l) => l.includes('removed 2 orphan DB(s)') && l.includes('1 live repo(s) kept')), real.lines.join('\n'));
    assert.ok(fs.existsSync(liveDb), 'live DB must be preserved');
    assert.ok(!fs.existsSync(deadDb), 'deleted-repo DB must be removed');
    assert.ok(!fs.existsSync(legacyDb), 'legacy pre-repo_root DB must be removed');
  });

  it('v0.6.8: read_slices caps default output at 9.6KB, honors maxChars up to 36KB, never caches clipped/omitted slices, and slims AGENTS.md', async () => {
    const repo = mkTmp('besra-g17-v068-');
    const dataDir = mkTmp('besra-g17-v068-db-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    const mkLines = (tag: string, n: number, width: number): string =>
      Array.from({ length: n }, (_, i) => `const ${tag}_${i} = "${'x'.repeat(width)}";`).join('\n');

    // 1. Default multi-file batch caps cleanly <= 9,600 B (below Antigravity's 10 KiB middle-chop cliff),
    //    and explicit maxChars: 36864 still returns the full ~25 KB batch.
    fs.writeFileSync(path.join(repo, 'big1.ts'), mkLines('a', 90, 75), 'utf8');
    fs.writeFileSync(path.join(repo, 'big2.ts'), mkLines('b', 90, 75), 'utf8');
    fs.writeFileSync(path.join(repo, 'big3.ts'), mkLines('c', 90, 75), 'utf8');
    const { runReadSlicesTool } = await import('../src/tools/read-slices.js');
    const defaultBatch = await runReadSlicesTool(
      { cwd: repo, lineRanges: ['big1.ts:1-90', 'big2.ts:1-90', 'big3.ts:1-90'] },
      { env },
    );
    assert.equal(defaultBatch.isError, false);
    assert.ok(Buffer.byteLength(defaultBatch.text, 'utf8') <= 9600, `default batch exceeded 9600 B: ${Buffer.byteLength(defaultBatch.text, 'utf8')}`);
    assert.ok(defaultBatch.text.includes('truncated <= 9600 B') && defaultBatch.text.includes('continue at'), defaultBatch.text.slice(-300));

    const optInBatch = await runReadSlicesTool(
      { cwd: repo, lineRanges: ['big1.ts:1-90', 'big2.ts:1-90', 'big3.ts:1-90'], maxChars: 36864 },
      { env },
    );
    assert.equal(optInBatch.isError, false);
    assert.ok(!optInBatch.text.includes('truncated'), `25KB opt-in batch should fit in 36KB cap:\n${optInBatch.text.slice(-300)}`);
    assert.ok(optInBatch.text.includes('c_89'), 'expected tail of 3rd file intact');

    // 2. When a batch DOES truncate, intact 1st file is cached while clipped 2nd & omitted 3rd are NOT poisoned
    fs.writeFileSync(path.join(repo, 's1.ts'), mkLines('p', 6, 40), 'utf8');
    fs.writeFileSync(path.join(repo, 's2.ts'), mkLines('q', 15, 70), 'utf8');
    fs.writeFileSync(path.join(repo, 's3.ts'), mkLines('r', 15, 70), 'utf8');
    const truncRes = await runReadSlicesTool(
      { cwd: repo, lineRanges: ['s1.ts:1-6', 's2.ts:1-15', 's3.ts:1-15'], maxChars: 1200 },
      { env },
    );
    assert.ok(truncRes.text.includes('truncated'), truncRes.text);

    const retryRes = await runReadSlicesTool(
      { cwd: repo, lineRanges: ['s1.ts:1-6', 's2.ts:1-15', 's3.ts:1-15'] },
      { env },
    );
    assert.ok(retryRes.text.includes('unchanged since earlier read: s1.ts:1-6'), `intact s1 should be cached:\n${retryRes.text}`);
    assert.ok(retryRes.text.includes('q_14') && retryRes.text.includes('r_14'), `clipped s2 & omitted s3 must re-emit without force:true:\n${retryRes.text.slice(-300)}`);

    // 3. AGENTS.md skips mode:"file" on known / <=250L files while keeping batched read_slices
    const agentsTpl = fs.readFileSync(path.join(process.cwd(), 'src', 'templates', 'AGENTS.md'), 'utf8');
    assert.ok(agentsTpl.includes('Skip `mode:"file"`'), agentsTpl);
    assert.ok(agentsTpl.includes('batched `read_slices`'), agentsTpl);
  });

  it('v0.7.0: inline verify:"auto", intent query-aware symbol ranking, license header collapse, tiny-repo map/snapshot, py env cache, and resident diet', async () => {
    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');
    const { runBatchSearchTool } = await import('../src/tools/batch-search.js');
    const { runReadSlicesTool } = await import('../src/tools/read-slices.js');
    const { runChecksTool } = await import('../src/tools/run-checks.js');
    const { runArchMapTool } = await import('../src/tools/arch-map.js');
    const { openRepoStore } = await import('../src/adapters/sqlite-store.js');
    const { buildTurnZeroSnapshot } = await import('../src/cli/session-start.js');
    const { estimateTokens } = await import('../src/core/budget.js');
    const { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } = await import('../src/mcp/server.js');
    const { execFileSync } = await import('node:child_process');

    // 1. apply_edits({ edits, verify: "auto" }) runs inline verification in 1 call (PASS + FAIL keeps edits)
    const editRepo = mkTmp('besra-g17-v070-edit-');
    const editDb = mkTmp('besra-g17-v070-edit-db-');
    const editEnv = { ...process.env, BESRA_DATA_DIR: editDb };
    fs.writeFileSync(
      path.join(editRepo, 'package.json'),
      JSON.stringify({ name: 'v070-edit', version: '1.0.0', scripts: { test: 'node -e "const m=require(\'./calc.js\'); if(m.add(2,3)!==5) process.exit(1);"' } }),
      'utf8',
    );
    fs.writeFileSync(path.join(editRepo, 'calc.js'), 'module.exports = { add: (a, b) => a - b };\n', 'utf8');
    execFileSync('git', ['init'], { cwd: editRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: editRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: editRepo, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: editRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: editRepo, stdio: 'ignore' });
    const passEdit = await runApplyEditsTool(
      {
        cwd: editRepo,
        edits: [{ path: 'calc.js', hunks: [{ target: 'a - b', replacement: 'a + b' }] }],
        verify: 'auto',
      },
      { env: editEnv },
    );
    assert.equal(passEdit.isError, false, passEdit.text);
    assert.ok(passEdit.text.includes('[verify PASS]'), `expected inline [verify PASS]:\n${passEdit.text}`);
    assert.ok(!passEdit.text.includes('| verify: run_checks('), `should omit duplicate verify hint when verified inline:\n${passEdit.text}`);

    const failEdit = await runApplyEditsTool(
      {
        cwd: editRepo,
        edits: [{ path: 'calc.js', hunks: [{ target: 'a + b', replacement: 'a * b' }] }],
        verify: 'affectedTests',
      },
      { env: editEnv },
    );
    assert.equal(failEdit.isError, true, failEdit.text);
    assert.ok(failEdit.text.includes('[verify FAIL (edits kept on disk; undo: besra undo '), failEdit.text);
    assert.ok(fs.readFileSync(path.join(editRepo, 'calc.js'), 'utf8').includes('a * b'), 'edits must stay on disk on verify FAIL');

    // 2. intent query-aware symbol ranking surfaces late matching symbol over early boilerplate
    const intentRepo = mkTmp('besra-g17-v070-intent-');
    const intentDb = mkTmp('besra-g17-v070-intent-db-');
    const intentEnv = { ...process.env, BESRA_DATA_DIR: intentDb };
    fs.writeFileSync(
      path.join(intentRepo, 'engine.ts'),
      [
        'export function initA() { return 1; }',
        'export function initB() { return 2; }',
        'export function initC() { return 3; }',
        'export function helperD() { return 4; }',
        'export function helperE() { return 5; }',
        'export function helperF() { return 6; }',
        'export function processPrefillDecode(tokens: number) { return tokens > 0 ? "prefill" : "decode"; }',
      ].join('\n') + '\n',
      'utf8',
    );
    const intentRes = await runBatchSearchTool(
      { cwd: intentRepo, queries: [{ type: 'intent', pattern: 'prefill decode' }] },
      { env: intentEnv },
    );
    assert.equal(intentRes.isError, false, intentRes.text);
    assert.ok(
      intentRes.text.includes('processPrefillDecode'),
      `expected late matching symbol in intent syms:\n${intentRes.text}`,
    );

    // 3. read_slices lossless top-of-file license header auto-collapse (and never collapses C++ #include)
    const licRepo = mkTmp('besra-g17-v070-lic-');
    const licDb = mkTmp('besra-g17-v070-lic-db-');
    const licEnv = { ...process.env, BESRA_DATA_DIR: licDb };
    const pyHeader = [
      '#!/usr/bin/env python3',
      '# SPDX-License-Identifier: MIT',
      '# Copyright (c) 2026 Example Corp',
      '# Permission is hereby granted, free of charge, to any person obtaining a copy',
      '# of this software and associated documentation files (the "Software"), to deal',
      '# in the Software without restriction, including without limitation the rights',
      '# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
      '# copies of the Software, and to permit persons to whom the Software is',
      '# furnished to do so, subject to the following conditions:',
      '# All rights reserved.',
      '# WITHOUT WARRANTY OF ANY KIND, express or implied.',
      '# End license block.',
    ];
    const pyBody = Array.from({ length: 24 }, (_, i) => `def fn_${i}(x): return x + ${i}`);
    fs.writeFileSync(path.join(licRepo, 'mod.py'), [...pyHeader, ...pyBody].join('\n') + '\n', 'utf8');

    const cppLines = [
      '#include <iostream>',
      '#include <vector>',
      '#include <string>',
      '#include <map>',
      '#include <set>',
      '#include <algorithm>',
      '#include <memory>',
      '#include <cmath>',
      '#define FOO 1',
      '#pragma once',
      ...Array.from({ length: 20 }, (_, i) => `int val_${i}() { return ${i}; }`),
    ];
    fs.writeFileSync(path.join(licRepo, 'inc.cpp'), cppLines.join('\n') + '\n', 'utf8');

    const licCollapsed = await runReadSlicesTool(
      { cwd: licRepo, lineRanges: ['mod.py:1-36', 'inc.cpp:1-30'] },
      { env: licEnv },
    );
    assert.ok(
      licCollapsed.text.includes('2-12: /* [license header omitted: 11L; pass force:true to view] */'),
      `expected collapsed Python license header:\n${licCollapsed.text}`,
    );
    assert.ok(licCollapsed.text.includes('1: #!/usr/bin/env python3'), 'shebang must remain visible');
    assert.ok(licCollapsed.text.includes('13: def fn_0(x): return x + 0'), 'exact original line numbers must be preserved');
    assert.ok(licCollapsed.text.includes('1: #include <iostream>'), 'C++ #include must NEVER collapse');

    const licForce = await runReadSlicesTool({ cwd: licRepo, lineRanges: ['mod.py:1-36'], force: true }, { env: licEnv });
    assert.ok(licForce.text.includes('3: # Copyright (c) 2026 Example Corp'), 'force:true must show full header');

    const licNarrow = await runReadSlicesTool({ cwd: licRepo, lineRanges: ['mod.py:1-18'] }, { env: licEnv });
    assert.ok(licNarrow.text.includes('3: # Copyright (c) 2026 Example Corp'), 'narrow slice <25L must show verbatim');

    // 4. Adaptive tiny-repo complete map (arch_map compact + buildTurnZeroSnapshot key-files)
    const tinyRepo = mkTmp('besra-g17-v070-tiny-');
    const tinyDb = mkTmp('besra-g17-v070-tiny-db-');
    const tinyEnv = { ...process.env, BESRA_DATA_DIR: tinyDb };
    fs.writeFileSync(path.join(tinyRepo, 'alpha.ts'), 'export class AlphaEngine {\n  run() { return 1; }\n}\n', 'utf8');
    fs.writeFileSync(path.join(tinyRepo, 'beta.ts'), 'export function computeBeta(n: number) {\n  return n * 2;\n}\n'.repeat(4), 'utf8');
    fs.writeFileSync(path.join(tinyRepo, 'gamma.ts'), 'export interface GammaConfig { ok: boolean; }\n', 'utf8');
    const tinyMap = await runArchMapTool({ cwd: tinyRepo }, { env: tinyEnv });
    assert.ok(tinyMap.text.includes('## Files & Key Symbols'), `expected tiny-repo file map:\n${tinyMap.text}`);
    assert.ok(tinyMap.text.includes('alpha.ts') && tinyMap.text.includes('AlphaEngine'), tinyMap.text);
    assert.ok(tinyMap.text.includes('computeBeta'), tinyMap.text);
    assert.ok(!tinyMap.text.includes('## Subsystems') && !tinyMap.text.includes('## God Nodes'), tinyMap.text);

    const tinySnap = await buildTurnZeroSnapshot(tinyRepo, { env: tinyEnv, disableShadowSync: true });
    assert.ok(tinySnap.includes('key-files:'), `expected key-files in tiny snapshot:\n${tinySnap}`);
    assert.ok(tinySnap.includes('beta.ts'), tinySnap);
    assert.ok(Buffer.byteLength(tinySnap, 'utf8') <= 1100, `snapshot exceeded 1100B: ${Buffer.byteLength(tinySnap, 'utf8')}`);

    // 5. Deterministic Python env-capability cache in run_checks
    const pyRepo = mkTmp('besra-g17-v070-pycache-');
    const pyDb = mkTmp('besra-g17-v070-pycache-db-');
    const pyEnv = { ...process.env, BESRA_DATA_DIR: pyDb };
    fs.writeFileSync(path.join(pyRepo, 'pyproject.toml'), '[project]\nname = "pycache-demo"\n', 'utf8');
    fs.mkdirSync(path.join(pyRepo, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(pyRepo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(pyRepo, 'pkg', 'core.py'), 'def calc(x):\n    return x + 1\n', 'utf8');
    fs.writeFileSync(
      path.join(pyRepo, 'tests', 'test_core.py'),
      'import definitely_missing_os_dep_xyz\nfrom pkg.core import calc\ndef test_calc(): assert calc(1) == 2\n',
      'utf8',
    );
    execFileSync('git', ['init'], { cwd: pyRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: pyRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: pyRepo, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: pyRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: pyRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(pyRepo, 'pkg', 'core.py'), 'def calc(x):\n    return x + 2\n', 'utf8');

    const pyRun1 = await runChecksTool({ cwd: pyRepo, affectedTests: true }, { env: pyEnv });
    assert.equal(pyRun1.isError, false, pyRun1.text);
    const hasPytest = pyRun1.text.includes('env-unavailable:');
    if (hasPytest) {
      assert.ok(pyRun1.text.includes('definitely_missing_os_dep_xyz'), pyRun1.text);
      const pyStore = openRepoStore(pyRepo, { env: pyEnv });
      assert.ok((pyStore.getMeta('py_env_unavail_v1') ?? '').includes('definitely_missing_os_dep_xyz'), 'expected cache write');

      const pyRun2 = await runChecksTool({ cwd: pyRepo, affectedTests: true }, { env: pyEnv });
      assert.equal(pyRun2.isError, false, pyRun2.text);
      assert.ok(
        pyRun2.text.includes('cached missing external/OS dep: definitely_missing_os_dep_xyz'),
        `expected cached skip on 2nd run:\n${pyRun2.text}`,
      );

      // Mutating pyproject.toml must invalidate the cached fingerprint
      const future = new Date(Date.now() + 5000);
      fs.writeFileSync(path.join(pyRepo, 'pyproject.toml'), '[project]\nname = "pycache-demo"\nversion = "0.2.0"\n', 'utf8');
      fs.utimesSync(path.join(pyRepo, 'pyproject.toml'), future, future);
      const pyRun3 = await runChecksTool({ cwd: pyRepo, affectedTests: true }, { env: pyEnv });
      assert.equal(pyRun3.isError, false, pyRun3.text);
      assert.ok(
        !pyRun3.text.includes('cached missing external/OS dep'),
        `expected cache invalidation after pyproject.toml change:\n${pyRun3.text}`,
      );
    }

    // 6. Resident budget strict improvement over v0.6.8 (911 tokens)
    const agentsTpl = loadAgentsTemplate();
    assert.ok(agentsTpl.includes('verify:"auto"'), agentsTpl);
    const schemaTokens = estimateTokens(JSON.stringify(getBesraToolDefinitions({ readOnly: false })));
    const agentsTokens = estimateTokens(agentsTpl);
    const snapTokens = estimateTokens(buildSessionStartSnapshot(tinyRepo));
    const totalTokens = schemaTokens + agentsTokens + snapTokens;
    assert.ok(schemaTokens <= 600, `schemaTokens=${schemaTokens} > 600`);
    assert.ok(totalTokens < 911, `expected resident totalTokens < 911 (v0.6.8 baseline), got ${totalTokens} (schemas=${schemaTokens} agents=${agentsTokens} snap=${snapTokens})`);
  });

  it('v0.7.1: T1 docs/comment-only verify skip, T2 touched-file-first cascade condenser, and T3 shadow-sync race regression', async () => {
    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');
    const { condenseCheckOutput } = await import('../src/tools/check-condenser.js');
    const { runBatchSearchTool } = await import('../src/tools/batch-search.js');
    const { ensureRepoSynced, invalidateSyncCache } = await import('../src/core/sync.js');
    const { closeStore } = await import('../src/adapters/sqlite-store.js');
    const { estimateTokens } = await import('../src/core/budget.js');
    const { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } = await import('../src/mcp/server.js');
    const { execFileSync, spawn } = await import('node:child_process');

    // T1: docs/comment-only diffs skip code tests under verify:"auto", while code edits still run tests
    const docRepo = mkTmp('besra-g17-v071-doc-');
    const docDb = mkTmp('besra-g17-v071-doc-db-');
    const docEnv = { ...process.env, BESRA_DATA_DIR: docDb };
    fs.writeFileSync(path.join(docRepo, 'package.json'), JSON.stringify({ name: 't1-doc', version: '1.0.0', scripts: { test: 'node -e "process.exit(1)"' } }), 'utf8');
    fs.writeFileSync(path.join(docRepo, 'README.md'), '# Hello\n', 'utf8');
    fs.writeFileSync(path.join(docRepo, 'app.ts'), 'export const answer = 42;\n', 'utf8');
    execFileSync('git', ['init'], { cwd: docRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: docRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: docRepo, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: docRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: docRepo, stdio: 'ignore' });

    const mdRes = await runApplyEditsTool(
      { cwd: docRepo, edits: [{ path: 'README.md', hunks: [{ target: '# Hello', replacement: '# Hello World' }] }], verify: 'auto' },
      { env: docEnv },
    );
    assert.equal(mdRes.isError, false, mdRes.text);
    assert.ok(mdRes.text.includes('verify(auto): skipped (docs/comment-only diff)'), mdRes.text);

    const cmtRes = await runApplyEditsTool(
      { cwd: docRepo, edits: [{ path: 'app.ts', hunks: [{ target: 'export const answer = 42;', replacement: '// updated comment\nexport const answer = 42;' }] }], verify: 'auto' },
      { env: docEnv },
    );
    assert.equal(cmtRes.isError, false, cmtRes.text);
    assert.ok(cmtRes.text.includes('verify(auto): skipped (docs/comment-only diff)'), cmtRes.text);

    const codeRes = await runApplyEditsTool(
      { cwd: docRepo, edits: [{ path: 'app.ts', hunks: [{ target: 'export const answer = 42;', replacement: 'export const answer = 43;' }] }], verify: 'auto' },
      { env: docEnv },
    );
    assert.equal(codeRes.isError, true, codeRes.text);
    assert.ok(codeRes.text.includes('[verify FAIL'), codeRes.text);

    // T2: 50-error TypeScript, Rust, and Python cascades put touched file first and shrink >= 40%
    const tsErrors = [
      ...Array.from({ length: 49 }, (_, i) => `src/downstream/file_${i % 15}.ts(${i + 1},3): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.\n  Overload 1 of 2 gave the following error.`),
      `src/types.ts(12,5): error TS2322: Type 'number' is not assignable to type 'string'.\n  Root cause in touched file.`,
    ].join('\n');
    const tsCond = condenseCheckOutput(tsErrors, { touchedFiles: ['src/types.ts'] });
    assert.ok(tsCond.reductionPct >= 40, `TS reductionPct=${tsCond.reductionPct}% < 40%\n${tsCond.text}`);
    assert.ok(tsCond.text.indexOf('src/types.ts(12,5)') < tsCond.text.indexOf('src/downstream/'), `touched TS file must come first:\n${tsCond.text}`);
    assert.ok(tsCond.text.includes('downstream error') && tsCond.text.includes('untouched file'), tsCond.text);

    const rsErrors = [
      ...Array.from({ length: 49 }, (_, i) => `error[E0308]: mismatched types\n  --> crates/app/src/mod_${i % 12}.rs:${i + 1}:5\n   |\n${i + 1} |     expected_val\n   |     ^^^^^^^^^^^^ expected u32, found String`),
      `error[E0308]: mismatched types\n  --> crates/core/src/lib.rs:42:9\n   |\n42 |     return bad_id;\n   |            ^^^^^^ root cause`,
      'error: could not compile `app` (lib) due to 50 previous errors',
    ].join('\n');
    const rsCond = condenseCheckOutput(rsErrors, { touchedFiles: ['crates/core/src/lib.rs'] });
    assert.ok(rsCond.reductionPct >= 40, `Rust reductionPct=${rsCond.reductionPct}% < 40%\n${rsCond.text}`);
    assert.ok(rsCond.text.indexOf('crates/core/src/lib.rs:42:9') < rsCond.text.indexOf('crates/app/src/'), `touched Rust file must come first:\n${rsCond.text}`);

    const pyErrors = [
      ...Array.from({ length: 49 }, (_, i) => `  File "pkg/consumers/c_${i % 12}.py", line ${i + 1}, in call_fn\n    return core_fn(val)\nTypeError: missing arg ${i}`),
      `  File "pkg/core.py", line 7, in core_fn\n    return x + y\nTypeError: root cause signature mismatch`,
    ].join('\n');
    const pyCond = condenseCheckOutput(pyErrors, { touchedFiles: ['pkg/core.py'] });
    assert.ok(pyCond.reductionPct >= 40, `Python reductionPct=${pyCond.reductionPct}% < 40%\n${pyCond.text}`);
    assert.ok(pyCond.text.indexOf('pkg/core.py') < pyCond.text.indexOf('pkg/consumers/'), `touched Python file must come first:\n${pyCond.text}`);

    // Small (<5 error) failures preserve 100% of diagnostics
    const smallTs = [
      'src/a.ts(1,1): error TS2304: Cannot find name foo.',
      'src/b.ts(2,1): error TS2304: Cannot find name bar.',
      'src/c.ts(3,1): error TS2304: Cannot find name baz.',
    ].join('\n');
    const smallCond = condenseCheckOutput(smallTs, { touchedFiles: ['src/b.ts'] });
    assert.ok(smallCond.text.includes('src/a.ts') && smallCond.text.includes('src/b.ts') && smallCond.text.includes('src/c.ts'));
    assert.ok(!smallCond.text.includes('downstream error'));

    // T3: 5-iteration shadow-sync race regression test (0 SQLITE_BUSY, 0 stale misses)
    const besraCli = path.join(process.cwd(), 'dist', 'bin', 'besra.js');
    for (let iter = 0; iter < 5; iter++) {
      const rRepo = mkTmp(`besra-g17-t3-r${iter}-`);
      const rData = mkTmp(`besra-g17-t3-d${iter}-`);
      const rEnv = { ...process.env, BESRA_DATA_DIR: rData };
      fs.writeFileSync(path.join(rRepo, 'app.ts'), 'export function baseFn() { return 1; }\n', 'utf8');
      execFileSync('git', ['init'], { cwd: rRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: rRepo, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: rRepo, stdio: 'ignore' });
      execFileSync('git', ['add', '.'], { cwd: rRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'A'], { cwd: rRepo, stdio: 'ignore' });
      await ensureRepoSynced(rRepo, { env: rEnv });
      closeStore(rRepo, rEnv);
      invalidateSyncCache();

      fs.writeFileSync(path.join(rRepo, 'app.ts'), 'export function baseFn() { return 1; }\nexport function newly_added_symbol() { return 42; }\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: rRepo, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'B'], { cwd: rRepo, stdio: 'ignore' });

      const child = spawn(process.execPath, [besraCli, 'sync'], { cwd: rRepo, env: rEnv, detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      await new Promise((r) => setTimeout(r, 25));
      const searchRes = await runBatchSearchTool(
        { cwd: rRepo, queries: [{ type: 'definition_of', pattern: 'newly_added_symbol' }] },
        { env: rEnv },
      );
      assert.equal(searchRes.isError, false, searchRes.text);
      assert.ok(searchRes.text.includes('newly_added_symbol') && !searchRes.text.includes('(not found)'), `T3 iter ${iter} stale:\n${searchRes.text}`);
      await new Promise((r) => setTimeout(r, 200));
      closeStore(rRepo, rEnv);
    }

    // Hard-rail budget check
    const fullDefs = getBesraToolDefinitions({ readOnly: false });
    const roDefs = getBesraToolDefinitions({ readOnly: true });
    assert.equal(fullDefs.length, 5);
    assert.equal(roDefs.length, 4);
    const total = estimateTokens(JSON.stringify(fullDefs)) + estimateTokens(loadAgentsTemplate()) + estimateTokens(buildSessionStartSnapshot(docRepo));
    assert.ok(total <= 950, `total resident tokens ${total} > 950`);
  });

  it('v0.7.3: incremental route re-linking, wildcard prefix match, PowerShell subexpr/glued-query APIs, PocketBase built-ins, and loop_io callee scoping', async () => {
    const repo = mkTmp('besra-g17-v073-');
    const dataDir = mkTmp('besra-g17-v073-db-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    execFileSync('git', ['init', '-q'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@besra.local'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Besra Test'], { cwd: repo, windowsHide: true });

    fs.mkdirSync(path.join(repo, 'web'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'engine'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'pb_hooks'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'web/app.js'),
      [
        'export async function runActions(slug) {',
        "  await fetch('/api/outlook/open', { method: 'POST' });",
        "  await fetch('/api/reports/seller-activity/' + slug, { method: 'POST' });",
        '}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'engine/bridge.ps1'),
      [
        'function Invoke-BridgeStub {',
        '  return $true',
        '}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'pb_hooks/02_api.pb.js'),
      "routerAdd('GET', '/api/cbre/deliverability/check', (e) => { return e.json(200, { ok: true }); });\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'engine/db.ps1'),
      [
        'function Test-PbCalls {',
        '  param($rec, $qStr)',
        '  Invoke-PbApi -Method "GET" -Path "/api/cbre/deliverability/check$qStr"',
        '  Invoke-PbApi -Method "PATCH" -Path "/api/collections/campaign_contacts/records/$($rec.id)"',
        '  Invoke-PbApi -Method "GET" -Path "/api/cbre/does-not-exist"',
        '}',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'web/enrich.js'),
      [
        'async function flushBatches(batches) {',
        '  for (const batch of batches) {',
        '    await Promise.allSettled(',
        '      batch.map((payload) =>',
        "        fetch('/api/outlook/open', { method: 'POST', body: JSON.stringify(payload) }),",
        '      ),',
        '    );',
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );

    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, windowsHide: true });

    // Cold sync: /api/outlook/open and /api/reports/seller-activity are not defined yet
    await ensureRepoSynced(repo, { fastKernel: true, env });
    const coldReport = await runArchCheck(repo, { scope: 'all', fastKernel: true, env });
    const coldDrift = coldReport.findings.filter((f) => f.rule === 'api_contract_drift');
    assert.ok(coldDrift.some((f) => f.message.includes('/api/outlook/open')), `expected /api/outlook/open drift: ${JSON.stringify(coldDrift)}`);

    // Bug 1 & 2: edit ONLY engine/bridge.ps1 to add exact + wildcard routes
    fs.writeFileSync(
      path.join(repo, 'engine/bridge.ps1'),
      [
        'function Invoke-BridgeRoute {',
        '  param($path, $method)',
        "  if ($path -eq '/api/outlook/open' -and $method -eq 'POST') { return @{ ok = $true } }",
        "  if ($path -match '^/api/reports/seller-activity/(.+)$' -and $method -eq 'POST') { return @{ ok = $true } }",
        '}',
      ].join('\n'),
      'utf8',
    );
    execFileSync('git', ['add', 'engine/bridge.ps1'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-qm', 'add bridge routes'], { cwd: repo, windowsHide: true });

    const incSync = await ensureRepoSynced(repo, { fastKernel: true, env });
    assert.ok(
      incSync.strategy === 'git' || incSync.strategy === 'mtime' || incSync.strategy === 'touched',
      `expected incremental sync (git/mtime/touched), got ${incSync.strategy}`,
    );

    const store = openRepoStore(repo, { env });
    const appEdges = store.db
      .prepare(
        `SELECT e.to_fqn, e.to_file_id FROM edges e
         JOIN files f ON f.id = e.from_file_id
         WHERE f.rel_path = 'web/app.js' AND e.kind = 'calls' AND e.to_fqn LIKE 'api:%'
         ORDER BY e.to_fqn`,
      )
      .all() as Array<{ to_fqn: string; to_file_id: number | null }>;
    assert.equal(appEdges.length, 2, JSON.stringify(appEdges));
    assert.ok(appEdges.every((e) => e.to_file_id !== null), `expected all web/app.js api edges linked: ${JSON.stringify(appEdges)}`);

    // Bug 3: PowerShell $qStr and $($rec.id) normalization
    const dbEdges = store.db
      .prepare(
        `SELECT e.to_fqn, e.to_file_id FROM edges e
         JOIN files f ON f.id = e.from_file_id
         WHERE f.rel_path = 'engine/db.ps1' AND e.kind = 'calls' AND e.to_fqn LIKE 'api:%'
         ORDER BY e.to_fqn`,
      )
      .all() as Array<{ to_fqn: string; to_file_id: number | null }>;
    const dbTargets = dbEdges.map((e) => e.to_fqn);
    assert.ok(dbTargets.includes('api:/api/cbre/deliverability/check'), JSON.stringify(dbEdges));
    assert.ok(dbTargets.includes('api:/api/collections/campaign_contacts/records/*'), JSON.stringify(dbEdges));
    assert.ok(!dbTargets.some((t) => t.includes('**.id')), JSON.stringify(dbEdges));
    const checkEdge = dbEdges.find((e) => e.to_fqn === 'api:/api/cbre/deliverability/check');
    assert.ok(checkEdge && checkEdge.to_file_id !== null, `expected deliverability/check linked: ${JSON.stringify(dbEdges)}`);

    // Bug 5: Rust kernel loop_io callee-only matching on Promise.allSettled wrapper
    const enrichLoops = store.db
      .prepare(
        `SELECT l.line, l.io_kind, l.snippet FROM loop_io_sites l
         JOIN files f ON f.id = l.file_id
         WHERE f.rel_path = 'web/enrich.js'
         ORDER BY l.line`,
      )
      .all() as Array<{ line: number; io_kind: string; snippet: string }>;
    assert.equal(enrichLoops.length, 1, `expected only fetch() loop_io site, got ${JSON.stringify(enrichLoops)}`);
    assert.equal(enrichLoops[0]!.line, 5, JSON.stringify(enrichLoops));
    store.close();

    // Bug 4 + control: built-in PocketBase route suppressed, nonexistent route still flagged
    const finalReport = await runArchCheck(repo, { scope: 'all', fastKernel: true, env });
    const finalDrift = finalReport.findings.filter((f) => f.rule === 'api_contract_drift');
    assert.equal(finalDrift.length, 1, `expected only nonexistent route drift: ${JSON.stringify(finalDrift)}`);
    assert.ok(finalDrift[0]!.message.includes('/api/cbre/does-not-exist'), JSON.stringify(finalDrift));
    assert.ok(!finalDrift.some((f) => f.message.includes('/api/collections/')), JSON.stringify(finalDrift));

    closeAllStores();
  });

  it('v0.7.4: 9.6KB read_slices default cap, Rust loop_io Atomic/mpsc suppression, #[cfg(test)] clone exclusion, and true apply_edits delta', async () => {
    const repo = mkTmp('besra-g17-v074-');
    const dataDir = mkTmp('besra-g17-v074-db-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    execFileSync('git', ['init', '-q'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@besra.local'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Besra Test'], { cwd: repo, windowsHide: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'web'), { recursive: true });

    // 1. read_slices default cap <= 9,600 B, explicit maxChars: 20000 returns full ~14 KB
    const mkLines = (tag: string, n: number): string =>
      Array.from({ length: n }, (_, i) => `export const ${tag}_${i} = "${'z'.repeat(65)}";`).join('\n');
    fs.writeFileSync(path.join(repo, 'web/a.ts'), mkLines('a', 80), 'utf8');
    fs.writeFileSync(path.join(repo, 'web/b.ts'), mkLines('b', 80), 'utf8');
    const { runReadSlicesTool } = await import('../src/tools/read-slices.js');
    const defRead = await runReadSlicesTool({ cwd: repo, lineRanges: ['web/a.ts:1-80', 'web/b.ts:1-80'] }, { env });
    assert.ok(Buffer.byteLength(defRead.text, 'utf8') <= 9600, `got ${Buffer.byteLength(defRead.text, 'utf8')} B`);
    assert.ok(defRead.text.includes('continue at'), defRead.text.slice(-200));
    const fullRead = await runReadSlicesTool({ cwd: repo, lineRanges: ['web/a.ts:1-80', 'web/b.ts:1-80'], maxChars: 20000 }, { env });
    assert.ok(!fullRead.text.includes('truncated'), fullRead.text.slice(-200));
    assert.ok(fullRead.text.includes('b_79'));

    // 2. Rust loop_io suppresses Atomic*::load and mpsc::Sender::send while keeping sqlx & reqwest HTTP
    fs.writeFileSync(
      path.join(repo, 'src/worker.rs'),
      [
        'pub fn poll_and_sync(items: &[i32], stop: &AtomicBool, tx: &Sender<i32>, pool: &PgPool, client: &Client, url: &str) {',
        '    for item in items {',
        '        if stop.load(Ordering::Relaxed) { break; }',
        '        let _ = HUD_SEQ.load(SeqCst);',
        '        let _ = tx.send(*item);',
        '        let _ = tx_events.send(*item);',
        '        let _ = sqlx::query("SELECT 1").fetch_all(pool);',
        '        let _ = client.post(url).json(item).send();',
        '    }',
        '}',
      ].join('\n'),
      'utf8',
    );

    // 3. Rust #[cfg(test)] clone exclusion: production pair MUST flag, inline test pair MUST NOT
    const dupBody = (label: string, v: string): string =>
      [
        `    let mut acc = String::new();`,
        `    let s1 = "${label}";`,
        `    let s2 = format!("{}_{}", s1, ${v});`,
        `    if s2.len() > 3 {`,
        `        acc.push_str(&s2);`,
        `        acc.push(':');`,
        `    }`,
        `    let parts: Vec<&str> = acc.split(':').collect();`,
        `    let mut count = 0usize;`,
        `    for p in parts {`,
        `        if !p.is_empty() {`,
        `            count += p.len();`,
        `        }`,
        `    }`,
        `    if count > 10 {`,
        `        acc.push_str("hi");`,
        `    } else {`,
        `        acc.push_str("lo");`,
        `    }`,
        `    let res = format!("{}:{}", acc, count);`,
        `    res`,
      ].join('\n');
    fs.writeFileSync(
      path.join(repo, 'src/parser.rs'),
      [
        'pub fn parse_alpha(v: &str) -> String {',
        dupBody('alpha', 'v'),
        '}',
        '',
        'pub fn parse_beta(v: &str) -> String {',
        dupBody('beta', 'v'),
        '}',
        '',
        '#[cfg(test)]',
        'mod tests {',
        '    #[test]',
        '    fn test_case_one() {',
        dupBody('test1', '"a"').replace('    res', '        assert!(!res.is_empty());'),
        '    }',
        '',
        '    #[test]',
        '    fn test_case_two() {',
        dupBody('test2', '"b"').replace('    res', '        assert!(!res.is_empty());'),
        '    }',
        '}',
      ].join('\n'),
      'utf8',
    );

    // 4. File with 1 pre-existing loop_io for true apply_edits delta verification
    fs.writeFileSync(
      path.join(repo, 'web/legacy.js'),
      [
        'export async function loadAll(ids) {',
        '  for (const id of ids) {',
        "    await fetch('/api/item/' + id);",
        '  }',
        '  return ids.length;',
        '}',
      ].join('\n'),
      'utf8',
    );

    execFileSync('git', ['add', '.'], { cwd: repo, windowsHide: true });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, windowsHide: true });

    await ensureRepoSynced(repo, { fastKernel: true, env });
    const store = openRepoStore(repo, { env });
    const workerLoops = store.db
      .prepare(
        `SELECT l.line, l.io_kind, l.snippet FROM loop_io_sites l
         JOIN files f ON f.id = l.file_id
         WHERE f.rel_path = 'src/worker.rs'
         ORDER BY l.line`,
      )
      .all() as Array<{ line: number; io_kind: string; snippet: string }>;
    assert.equal(workerLoops.length, 2, `expected only sqlx + client.post loop_io, got ${JSON.stringify(workerLoops)}`);
    assert.equal(workerLoops[0]!.line, 7, JSON.stringify(workerLoops));
    assert.equal(workerLoops[0]!.io_kind, 'db_query', JSON.stringify(workerLoops));
    assert.equal(workerLoops[1]!.line, 8, JSON.stringify(workerLoops));
    assert.equal(workerLoops[1]!.io_kind, 'http', JSON.stringify(workerLoops));
    store.close();

    const report = await runArchCheck(repo, { scope: 'all', fastKernel: true, env });
    const rsClones = report.findings.filter((f) => f.rule === 'function_clone' && f.file === 'src/parser.rs');
    assert.equal(rsClones.length, 1, `expected only production clone pair, got ${JSON.stringify(rsClones)}`);
    assert.ok(rsClones[0]!.message.includes('parse_beta') && !rsClones[0]!.message.includes('test_case'), JSON.stringify(rsClones));

    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');
    const unrelatedEdit = await runApplyEditsTool(
      { cwd: repo, edits: [{ path: 'web/legacy.js', hunks: [{ target: 'return ids.length;', replacement: 'return ids.length + 0;' }] }] },
      { env },
    );
    assert.equal(unrelatedEdit.isError, false, unrelatedEdit.text);
    assert.ok(unrelatedEdit.text.includes('clean (0 new; 1 pre-existing)'), unrelatedEdit.text);

    const newIoEdit = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [
          {
            path: 'web/legacy.js',
            hunks: [{ target: 'return ids.length + 0;', replacement: "for (const id of ids) { await fetch('/api/extra/' + id); }\n  return ids.length + 0;" }],
          },
        ],
      },
      { env },
    );
    assert.equal(newIoEdit.isError, false, newIoEdit.text);
    assert.ok(newIoEdit.text.includes('+1 loop_io (1 pre-existing)'), newIoEdit.text);

    // Resident token budget check (0 delta, <= 950)
    const { getBesraToolDefinitions } = await import('../src/mcp/server.js');
    const { estimateTokens } = await import('../src/core/budget.js');
    const fullDefs = getBesraToolDefinitions({ readOnly: false });
    const agents = fs.readFileSync(path.join(process.cwd(), 'src', 'templates', 'AGENTS.md'), 'utf8');
    const toolTok = estimateTokens(JSON.stringify(fullDefs));
    const agentsTok = estimateTokens(agents);
    assert.ok(toolTok <= 599, `tool schemas grew: ${toolTok} > 599`);
    assert.ok(toolTok + agentsTok + estimateTokens(await buildTurnZeroSnapshot(repo)) <= 950);

    closeAllStores();
  });

  it('v0.7.5: CRLF single closest-match hint, clean-newline read_slices truncation with omitted list, and resident budget', async () => {
    const { runApplyEditsTool } = await import('../src/tools/apply-edits.js');
    const { runReadSlicesTool } = await import('../src/tools/read-slices.js');
    const { getBesraToolDefinitions } = await import('../src/mcp/server.js');
    const { estimateTokens } = await import('../src/core/budget.js');

    const repo = mkTmp('besra-g17-v075-');
    const dataDir = mkTmp('besra-g17-v075-db-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };

    // 1. Multi-hunk apply_edits on CRLF file: hunk #1 matches, hunk #2 fails -> single accurate [closest-match] for hunk #2
    const crlfLines = Array.from({ length: 40 }, (_, i) => `export const item_${i} = ${i};`);
    crlfLines[4] = 'export const firstMatch = true;';
    crlfLines[28] = 'export const secondReal = 42;';
    const crlfFile = path.join(repo, 'win.ts');
    fs.writeFileSync(crlfFile, crlfLines.join('\r\n') + '\r\n', 'utf8');

    const editFail = await runApplyEditsTool(
      {
        cwd: repo,
        edits: [
          {
            path: 'win.ts',
            hunks: [
              { target: 'export const firstMatch = true;', replacement: 'export const firstMatch = false;' },
              { target: 'export const secondReal = 999;', replacement: 'export const secondReal = 100;' },
            ],
          },
        ],
      },
      { defaultCwd: repo, env },
    );
    assert.equal(editFail.isError, true);
    assert.ok(!editFail.text.includes('Closest match near line'), `vendor duplicate closest-match should be stripped:\n${editFail.text}`);
    const matchHdr = /\[closest-match win\.ts:(\d+)-(\d+)\]/.exec(editFail.text);
    assert.ok(matchHdr, `expected [closest-match win.ts:a-b], got:\n${editFail.text}`);
    const startLine = Number(matchHdr![1]);
    const endLine = Number(matchHdr![2]);
    assert.ok(startLine <= 29 && endLine >= 29, `closest-match should point to hunk #2 (line 29), got ${startLine}-${endLine}:\n${editFail.text}`);
    assert.ok(!editFail.text.includes('firstMatch'), `must not falsely report hunk #1 as mismatched:\n${editFail.text}`);

    // 2. Multi-slice read_slices hitting 9,600 B default cap: clean newline snap + omitted list + uncached retry
    const bigBody = Array.from({ length: 220 }, (_, i) => `export const line_${String(i).padStart(3, '0')} = "${'x'.repeat(32)}_${i}";`).join('\n') + '\n';
    const tailBody = Array.from({ length: 20 }, (_, i) => `export const tail_${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'big.ts'), bigBody, 'utf8');
    fs.writeFileSync(path.join(repo, 'tail.ts'), tailBody, 'utf8');

    const truncRes = await runReadSlicesTool(
      { cwd: repo, lineRanges: ['big.ts:1-220', 'tail.ts:1-20'] },
      { env },
    );
    assert.equal(truncRes.isError, false);
    assert.ok(Buffer.byteLength(truncRes.text, 'utf8') <= 9600, `expected <= 9600 B, got ${Buffer.byteLength(truncRes.text, 'utf8')}`);
    assert.ok(truncRes.text.includes('continue at big.ts:'), `expected continue pointer:\n${truncRes.text.slice(-300)}`);
    assert.ok(truncRes.text.includes('omitted: tail.ts:1-20'), `expected omitted slice name in footer:\n${truncRes.text.slice(-300)}`);
    assert.ok(truncRes.text.includes('split >200L across parallel calls'), `expected parallel split hint in footer:\n${truncRes.text.slice(-300)}`);
    const footerIdx = truncRes.text.lastIndexOf('\n... [truncated');
    assert.ok(footerIdx > 0, `expected truncation footer:\n${truncRes.text.slice(-300)}`);
    const lineBeforeFooter = truncRes.text.slice(truncRes.text.lastIndexOf('\n', footerIdx - 1) + 1, footerIdx);
    assert.ok(/^\d+:\s+export const line_\d{3} = "x{32}_\d{3}";$/.test(lineBeforeFooter), `expected clean newline cut before footer, got line: ${JSON.stringify(lineBeforeFooter)}`);

    const retryTail = await runReadSlicesTool(
      { cwd: repo, lineRanges: ['tail.ts:1-20'] },
      { env },
    );
    assert.equal(retryTail.isError, false);
    assert.ok(retryTail.text.includes('tail_19'), `omitted slice must emit cleanly without force:true:\n${retryTail.text}`);

    // 2b. Rust/Cargo condenser shrinks >10 KB passing output while keeping all test result summaries
    const { condenseCheckOutput } = await import('../src/tools/check-condenser.js');
    const rustOutLines = [
      '   Compiling weaver-core v0.1.0 (C:\\Src\\elfish\\crates\\weaver-core)',
      '    Finished `test` profile [unoptimized + debuginfo] target(s) in 1.20s',
      '     Running unittests src\\lib.rs (target\\debug\\deps\\weaver_core-abc.exe)',
      'running 160 tests',
      ...Array.from({ length: 160 }, (_, i) => `test mod_a::case_${i}_very_long_deterministic_unit_test_name ... ok`),
      'test result: ok. 160 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.12s',
      '     Running unittests src\\lib.rs (target\\debug\\deps\\weaver_app-def.exe)',
      'running 12 tests',
      'test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.04s',
      '     Running unittests src\\main.rs (target\\debug\\deps\\ELFish-ghi.exe)',
      'running 147 tests',
      'test result: ok. 147 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 1.91s',
    ];
    const rustRaw = rustOutLines.join('\n');
    assert.ok(Buffer.byteLength(rustRaw, 'utf8') > 10_000, `expected >10KB fixture, got ${Buffer.byteLength(rustRaw, 'utf8')}`);
    const rustCond = condenseCheckOutput(rustRaw);
    assert.ok(rustCond.reductionPct >= 85, `expected >=85% reduction, got ${rustCond.reductionPct}%:\n${rustCond.text}`);
    assert.ok(!rustCond.text.includes('case_10_very_long_deterministic_unit_test_name ... ok'), 'passing Rust test line should be stripped');
    assert.equal((rustCond.text.match(/^test result: ok\./gm) ?? []).length, 3, `expected all 3 test result summaries:\n${rustCond.text}`);

    // 2c. Tauri-style Cargo workspace resolves excluded src-tauri + member crates and deduplicates redundant cargo check
    const { buildAffectedTestCommands, resolveTouchedCargoManifests, runChecksTool } = await import('../src/tools/run-checks.js');
    const wsRepo = mkTmp('besra-g17-tauri-');
    const wsDb = mkTmp('besra-g17-tauri-db-');
    const wsEnv = { ...process.env, BESRA_DATA_DIR: wsDb };
    fs.mkdirSync(path.join(wsRepo, 'crates', 'core', 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsRepo, 'src-tauri', 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsRepo, 'Cargo.toml'), '[workspace]\nmembers = ["crates/core"]\nexclude = ["src-tauri"]\n', 'utf8');
    fs.writeFileSync(path.join(wsRepo, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(path.join(wsRepo, 'crates', 'core', 'src', 'lib.rs'), 'pub fn a() -> i32 { 1 }\n', 'utf8');
    fs.writeFileSync(path.join(wsRepo, 'src-tauri', 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(path.join(wsRepo, 'src-tauri', 'src', 'main.rs'), 'fn main() {}\n', 'utf8');

    const resolved = resolveTouchedCargoManifests(wsRepo, ['crates/core/src/lib.rs', 'src-tauri/src/main.rs']);
    assert.deepEqual(
      resolved.map((r) => r.command).sort(),
      [
        'cargo test --manifest-path "crates/core/Cargo.toml" --lib',
        'cargo test --manifest-path "src-tauri/Cargo.toml" --bins',
      ],
    );
    const built = buildAffectedTestCommands(
      wsRepo,
      wsEnv,
      undefined,
      undefined,
      true,
      true,
      ['crates/core/src/lib.rs', 'src-tauri/src/main.rs'],
    );
    const builtCmds = built.commands.map((c) => c.command);
    assert.ok(builtCmds.includes('cargo test --manifest-path "crates/core/Cargo.toml" --lib'), JSON.stringify(builtCmds));
    assert.ok(builtCmds.includes('cargo test --manifest-path "src-tauri/Cargo.toml" --bins'), JSON.stringify(builtCmds));
    assert.ok(!builtCmds.some((c) => c.startsWith('cargo check')), `redundant cargo check should be deduplicated: ${JSON.stringify(builtCmds)}`);

    // 2d. Passing run_checks output is kept ultra-compact and capped <= 9,600 B
    const passCmd = `node -e "for(let i=0;i<120;i++) console.log('test pkg::t'+i+'_passing_case_padding_line ... ok'); console.log('test result: ok. 120 passed; 0 failed; 0 ignored');"`;
    const passRes = await runChecksTool(
      { cwd: repo, commands: [{ name: 'noisy-rust-pass', command: passCmd }] },
      { defaultCwd: repo, env },
    );
    assert.equal(passRes.isError, false, passRes.text);
    assert.ok(!passRes.text.includes('t10_passing_case_padding_line'), `noisy passing lines must be omitted:\n${passRes.text}`);
    assert.ok(passRes.text.includes('test result: ok. 120 passed'), passRes.text);
    assert.ok(Buffer.byteLength(passRes.text, 'utf8') < 600, `expected ultra-compact pass (<600 B), got ${Buffer.byteLength(passRes.text, 'utf8')}`);

    // 3. Resident token budget rail (<= 599 tools, <= 950 total)
    const fullDefs = getBesraToolDefinitions({ readOnly: false });
    const agents = fs.readFileSync(path.join(process.cwd(), 'src', 'templates', 'AGENTS.md'), 'utf8');
    const toolTok = estimateTokens(JSON.stringify(fullDefs));
    const agentsTok = estimateTokens(agents);
    assert.ok(toolTok <= 599, `tool schemas grew: ${toolTok} > 599`);
    assert.ok(toolTok + agentsTok + estimateTokens(await buildTurnZeroSnapshot(repo)) <= 950, `total resident tokens exceeded 950`);

    closeAllStores();
  });

  it('v0.7.6: universal 9.6KB caps, git water-filling & actionable truncation, PASS warning preservation, prod-first symbol ranking, and build-variant skip', async () => {
    const { ARCH_MAP_DEFAULT_BYTES, APPLY_EDITS_MAX_BYTES, estimateTokens } = await import('../src/core/budget.js');
    const { runBatchSearchTool } = await import('../src/tools/batch-search.js');
    const { runChecksTool } = await import('../src/tools/run-checks.js');
    const { runArchMapTool } = await import('../src/tools/arch-map.js');
    const { detectSubprojects } = await import('../src/extractors/manifest-extractor.js');
    const { buildTurnZeroSnapshot } = await import('../src/cli/session-start.js');
    const { getBesraToolDefinitions } = await import('../src/mcp/server.js');
    const { execFileSync } = await import('node:child_process');

    // 1. Universal <= 9,600 B anti-cliff caps
    assert.equal(ARCH_MAP_DEFAULT_BYTES, 9_600);
    assert.equal(APPLY_EDITS_MAX_BYTES, 9_600);

    // 2. batch_search(type: "git"): historical file dump hint + mixed-batch water-filling
    const gitRepo = mkTmp('besra-g17-v076-git-');
    const gitDb = mkTmp('besra-g17-v076-git-db-');
    const gitEnv = { ...process.env, BESRA_DATA_DIR: gitDb };
    execFileSync('git', ['init'], { cwd: gitRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepo, stdio: 'ignore' });
    const bigLines = Array.from({ length: 260 }, (_, i) => `export const row_${i} = "payload_${'a'.repeat(30)}_${i}";`).join('\n') + '\n';
    fs.writeFileSync(path.join(gitRepo, 'big.ts'), bigLines, 'utf8');
    fs.writeFileSync(path.join(gitRepo, 'tiny.ts'), 'export const NEEDLE_TOKEN = 1;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: gitRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo, stdio: 'ignore' });
    const updatedBig = bigLines.replace(/payload_/g, 'changed_');
    fs.writeFileSync(path.join(gitRepo, 'big.ts'), updatedBig, 'utf8');
    execFileSync('git', ['add', 'big.ts'], { cwd: gitRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'update big'], { cwd: gitRepo, stdio: 'ignore' });

    const dumpRes = await runBatchSearchTool(
      { cwd: gitRepo, queries: [{ type: 'git', pattern: 'show HEAD:big.ts' }] },
      { defaultCwd: gitRepo, env: gitEnv },
    );
    assert.equal(dumpRes.isError, false, dumpRes.text);
    assert.ok(dumpRes.text.includes('historical file dump'), `expected historical file dump hint:\n${dumpRes.text.slice(-300)}`);
    assert.ok(dumpRes.text.includes('git diff -U2 HEAD HEAD -- big.ts'), dumpRes.text.slice(-300));

    const mixedRes = await runBatchSearchTool(
      {
        cwd: gitRepo,
        queries: [
          { type: 'text', pattern: 'NEEDLE_TOKEN' },
          { type: 'git', pattern: 'show HEAD' },
        ],
      },
      { defaultCwd: gitRepo, env: gitEnv },
    );
    assert.equal(mixedRes.isError, false, mixedRes.text);
    assert.ok(mixedRes.text.includes('NEEDLE_TOKEN'), mixedRes.text);
    assert.ok(mixedRes.text.includes('big.ts'), mixedRes.text);
    assert.ok(mixedRes.text.includes('narrow with -- <file> / --stat / -S <sym>'), `expected actionable git diff truncation hint:\n${mixedRes.text.slice(-350)}`);
    assert.ok(Buffer.byteLength(mixedRes.text, 'utf8') <= 9_200, `mixed batch exceeded inline cap: ${Buffer.byteLength(mixedRes.text, 'utf8')}`);

    // 3. run_checks PASS preserves compiler warnings + test summary while stripping noisy ok lines & vendor tips
    const warnCmd =
      `node -e "console.log('warning: unused import: Foo'); console.log(' --> src/main.rs:12:5'); ` +
      `for(let i=0;i<120;i++) console.log('test mod::t'+i+'_passing_case_padding_line ... ok'); ` +
      `console.log('warning: elfish generated 1 warning'); ` +
      `console.log('test result: ok. 120 passed; 0 failed; 0 ignored');"`;
    const warnRes = await runChecksTool(
      { cwd: gitRepo, commands: [{ name: 'cargo-warn-pass', command: warnCmd }] },
      { defaultCwd: gitRepo, env: gitEnv },
    );
    assert.equal(warnRes.isError, false, warnRes.text);
    assert.ok(warnRes.text.includes('warning: unused import: Foo'), `PASS must keep warning header:\n${warnRes.text}`);
    assert.ok(warnRes.text.includes('--> src/main.rs:12:5'), `PASS must keep warning location:\n${warnRes.text}`);
    assert.ok(warnRes.text.includes('test result: ok. 120 passed'), `PASS must keep summary:\n${warnRes.text}`);
    assert.ok(!warnRes.text.includes('t10_passing_case_padding_line ... ok'), `PASS must strip ok chatter:\n${warnRes.text}`);
    assert.ok(!warnRes.text.includes('Tip: use run_command'), `PASS must strip vendor tips:\n${warnRes.text}`);
    assert.ok(Buffer.byteLength(warnRes.text, 'utf8') < 1_200, `expected <1200 B, got ${Buffer.byteLength(warnRes.text, 'utf8')}`);

    // 4. arch_map({ target }) ranks production symbols above inline Rust #[cfg(test)] tests
    const rsRepo = mkTmp('besra-g17-v076-rs-');
    const rsDb = mkTmp('besra-g17-v076-rs-db-');
    const rsEnv = { ...process.env, BESRA_DATA_DIR: rsDb };
    fs.mkdirSync(path.join(rsRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(rsRepo, 'Cargo.toml'), '[package]\nname = "ztest"\nversion = "0.1.0"\n', 'utf8');
    const testFns = Array.from(
      { length: 10 },
      (_, i) => `    #[test]\n    fn checks_topmost_layer_case_${i}() { let _ = topmost_layer_ok(); }`,
    ).join('\n');
    fs.writeFileSync(
      path.join(rsRepo, 'src', 'topmost.rs'),
      `pub fn is_topmost_window() -> bool { true }\n#[cfg(test)]\nmod tests {\n${testFns}\n}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(rsRepo, 'src', 'companion_group.rs'),
      `pub fn apply_topmost_layer() -> bool { true }\n`,
      'utf8',
    );
    const mapRes = await runArchMapTool(
      { cwd: rsRepo, target: 'topmost layer' },
      { defaultCwd: rsRepo, env: rsEnv },
    );
    assert.equal(mapRes.isError, false, mapRes.text);
    const prodIdx1 = mapRes.text.indexOf('is_topmost_window');
    const prodIdx2 = mapRes.text.indexOf('apply_topmost_layer');
    const firstTestIdx = mapRes.text.indexOf('checks_topmost_layer_case_');
    assert.ok(prodIdx1 >= 0 && prodIdx2 >= 0, `expected both prod symbols in arch_map:\n${mapRes.text}`);
    if (firstTestIdx >= 0) {
      assert.ok(prodIdx1 < firstTestIdx && prodIdx2 < firstTestIdx, `prod symbols must outrank #[cfg(test)] tests:\n${mapRes.text}`);
    }

    // 5. detectSubprojects skips custom build-variant dirs like target-custom/
    const subRepo = mkTmp('besra-g17-v076-sub-');
    fs.mkdirSync(path.join(subRepo, 'crates', 'core'), { recursive: true });
    fs.mkdirSync(path.join(subRepo, 'target-custom', 'pkgbuild'), { recursive: true });
    fs.writeFileSync(path.join(subRepo, 'crates', 'core', 'Cargo.toml'), '[package]\nname = "core"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(path.join(subRepo, 'target-custom', 'pkgbuild', 'Cargo.toml'), '[package]\nname = "pkgbuild"\nversion = "0.1.0"\n', 'utf8');
    const subs = detectSubprojects(subRepo).map((s) => s.rootRel);
    assert.ok(subs.includes('crates/core'), JSON.stringify(subs));
    assert.ok(!subs.some((s) => s.startsWith('target-custom')), `build variant dir should be skipped: ${JSON.stringify(subs)}`);

    // 6. Resident token rail check (<= 599 tools, <= 950 total)
    const fullDefs = getBesraToolDefinitions({ readOnly: false });
    const agents = fs.readFileSync(path.join(process.cwd(), 'src', 'templates', 'AGENTS.md'), 'utf8');
    const toolTok = estimateTokens(JSON.stringify(fullDefs));
    const agentsTok = estimateTokens(agents);
    assert.ok(toolTok <= 599, `tool schemas grew: ${toolTok} > 599`);
    assert.ok(toolTok + agentsTok + estimateTokens(await buildTurnZeroSnapshot(rsRepo)) <= 950, `total resident tokens exceeded 950`);

    closeAllStores();
  });

  it('v0.7.7: standalone JS node --check fast-path & stale cached build-variant subproject filtering', async () => {
    const { buildAffectedTestCommands } = await import('../src/tools/run-checks.js');
    const { openRepoStore } = await import('../src/adapters/sqlite-store.js');
    const { ensureRepoSynced } = await import('../src/core/sync.js');
    const { buildTurnZeroSnapshot } = await import('../src/cli/session-start.js');
    const { execFileSync } = await import('node:child_process');

    // 1. Standalone JS edit in a Rust repo with dirty .rs file runs node --check instead of cargo test
    const repo = mkTmp('besra-g17-v077-');
    const dataDir = mkTmp('besra-g17-v077-db-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'ui'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'crates', 'core'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'Cargo.toml'), '[package]\nname = "app"\nversion = "0.1.0"\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'main.rs'), 'fn main() {}\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ui', 'viewer.js'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'src', 'main.rs'), 'fn main() { println!("dirty"); }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'ui', 'viewer.js'), 'export const ok = false;\n', 'utf8');

    const jsBuilt = buildAffectedTestCommands(repo, env, undefined, undefined, true, true, ['ui/viewer.js']);
    assert.deepEqual(
      jsBuilt.commands.map((c) => c.command),
      ['node --check "ui/viewer.js"'],
    );
    assert.deepEqual(jsBuilt.providerIds, ['node-check']);

    // 2. Stale cached subprojects_json omits target-sendshelf/pkgbuild while keeping crates/core(rust)
    await ensureRepoSynced(repo, { env });
    const store = openRepoStore(repo, { env });
    store.setMeta(
      'subprojects_json',
      JSON.stringify([
        { rootRel: 'crates/core', kind: 'rust' },
        { rootRel: 'target-sendshelf/pkgbuild', kind: 'rust' },
      ]),
    );
    const snap = await buildTurnZeroSnapshot(repo, { env, disableShadowSync: true });
    assert.ok(snap.includes('crates/core(rust)'), `expected crates/core(rust) in snapshot:\n${snap}`);
    assert.ok(!snap.includes('target-sendshelf/pkgbuild'), `stale build-variant subproject must be filtered:\n${snap}`);

    closeAllStores();
  });

  it('v0.7.8: docs-only and explicit doc-file batch_search queries get full match budget while mixed queries keep reserved Docs bucket', async () => {
    const { runBatchSearchTool } = await import('../src/tools/batch-search.js');
    const repo = mkTmp('besra-g17-v078-');
    const dataDir = mkTmp('besra-g17-v078-db-');
    const env = { ...process.env, BESRA_DATA_DIR: dataDir };
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const docLines = Array.from({ length: 12 }, (_, i) => `- pill_feature_${i}: describes floating pill behavior ${i}.`).join('\n') + '\n';
    fs.writeFileSync(path.join(repo, 'README.md'), docLines, 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const x = "pill_feature_0";\n', 'utf8');

    // Explicit doc-file search must NOT be starved to 2 lines
    const docOnly = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'text', path: 'README.md', pattern: 'pill_feature_' }] },
      { defaultCwd: repo, env },
    );
    assert.equal(docOnly.isError, false, docOnly.text);
    assert.ok(docOnly.text.includes('pill_feature_0'), docOnly.text);
    assert.ok(docOnly.text.includes('pill_feature_11'), `expected all 12 matches in docs-only query:\n${docOnly.text}`);
    assert.ok(!docOnly.text.includes('### Docs (reserved bucket'), `docs-only query should not use 2-line reserved bucket:\n${docOnly.text}`);

    // Mixed code+doc search keeps the reserved Docs bucket
    const mixed = await runBatchSearchTool(
      { cwd: repo, queries: [{ type: 'text', pattern: 'pill_feature_' }] },
      { defaultCwd: repo, env },
    );
    assert.equal(mixed.isError, false, mixed.text);
    assert.ok(mixed.text.includes('### Docs (reserved bucket'), `mixed query should keep reserved Docs bucket:\n${mixed.text}`);

    closeAllStores();
  });
});
