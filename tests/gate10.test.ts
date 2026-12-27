import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { closeAllStores, openRepoStore } from '../src/adapters/sqlite-store.js';
import { hasValidTreeStamp, runArchCheck } from '../src/checks/engine.js';
import { evaluatePreToolGuard } from '../src/cli/guard.js';
import { runBesraInit, syncGlobalAgentConfigs } from '../src/cli/init.js';
import { runBesraUninstall } from '../src/cli/uninstall.js';
import { runBesraReport } from '../src/cli/report.js';
import { runBesraSchemaDiff } from '../src/cli/schema-diff.js';
import { buildTurnZeroSnapshot, runSessionStartFromPayload } from '../src/cli/session-start.js';
import { estimateTokens, utf8Bytes } from '../src/core/budget.js';
import { invalidateSyncCache } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions } from '../src/mcp/server.js';
import { recomputeCommunities } from '../src/store/communities.js';
import { runArchMapTool } from '../src/tools/arch-map.js';
import { runBatchSearchTool } from '../src/tools/batch-search.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MINI_CRM = path.join(REPO_ROOT, 'fixtures', 'mini-crm');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeTempEnv(): { env: NodeJS.ProcessEnv; dataDir: string } {
  const dataDir = makeTempDir('besra-g10-data-');
  return { env: { ...process.env, BESRA_DATA_DIR: dataDir }, dataDir };
}

afterEach(() => {
  closeAllStores();
  invalidateSyncCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Gate 10A — Stamp, --local-llm, TS Dataflow, Python Decorators & Harness', () => {
  it('writes external tree-SHA check stamp, invalidates on edit, and denies git commit --no-verify in strict mode', async () => {
    const repo = makeTempDir('besra-g10-stamp-');
    const { env } = makeTempEnv();
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(path.join(repo, 'app.ts'), 'export function ok(x: number): number { return x + 1; }\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'ignore', windowsHide: true });

    const check = await runArchCheck(repo, { scope: 'all', env });
    assert.equal(check.ok, true);
    const store = openRepoStore(repo, { env });
    assert.equal(hasValidTreeStamp(store, repo), true);

    fs.writeFileSync(path.join(repo, 'app.ts'), 'export function ok(x: number): number { return x + 2; }\n', 'utf8');
    assert.equal(hasValidTreeStamp(store, repo), false);

    assert.equal(
      evaluatePreToolGuard({ tool_name: 'Bash', tool_input: { command: 'git commit --no-verify -m "skip"' } }, repo, { strict: true }).decision,
      'deny',
    );
    assert.equal(
      evaluatePreToolGuard({ tool_name: 'Bash', tool_input: { command: 'git commit -n -m "skip"' } }, repo, { strict: true }).decision,
      'deny',
    );
  });

  it('provides --local-llm simplified schema (3 modes, single edit style) with <= 580 resident tokens', async () => {
    const localDefs = getBesraToolDefinitions({ readOnly: false, localLlm: true });
    assert.equal(localDefs.length, 5);
    const archDef = localDefs.find((d) => d.name === 'arch_map')!;
    const archProps = (archDef.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties;
    assert.deepEqual(archProps.mode?.enum, ['auto', 'file', 'compact']);
    assert.equal('queries' in archProps, false);

    const editDef = localDefs.find((d) => d.name === 'apply_edits')!;
    const editSchema = editDef.inputSchema as {
      properties: { edits: { items: { properties: { hunks: { items: { required?: string[] } } } } } };
    };
    assert.deepEqual(editSchema.properties.edits.items.properties.hunks.items.required, ['target', 'replacement']);

    const snap = buildSessionStartSnapshot(MINI_CRM);
    const total = estimateTokens(JSON.stringify(localDefs)) + 70 + estimateTokens(snap);
    console.log(`[g10-local-llm] schemas=${estimateTokens(JSON.stringify(localDefs))} total_est=${total}`);
    assert.ok(total <= 580, `local-llm residentTokens=${total} > 580`);

    const { env } = makeTempEnv();
    const card = await runArchMapTool({ mode: 'file', target: 'ts/src/dto/deal.ts', cwd: MINI_CRM, maxBytes: 1536 }, { env });
    assert.ok(utf8Bytes(card.text) <= 1536);
  });

  it('eliminates dogfood false positives: loop_io receivers, drizzle detect, SQLite FTS5 & large SQL dumps', async () => {
    const { drizzleProvider } = await import('../src/extractors/entities/drizzle.js');
    const { extractSqlFile } = await import('../src/extractors/entities/sql-ddl.js');
    const repo = makeTempDir('besra-g10-fp-');
    const { env } = makeTempEnv();

    // Non-drizzle schema file must not trigger drizzleProvider
    fs.writeFileSync(path.join(repo, 'cache-schema.ts'), 'export const SCHEMA_VERSION = 1;\n', 'utf8');
    assert.equal(drizzleProvider.detect(repo, ['cache-schema.ts']), false);

    // Loop IO: Set.delete / Map.delete / crypto.update must NOT fire; prisma/fetch MUST fire
    fs.writeFileSync(
      path.join(repo, 'loops.ts'),
      [
        'import crypto from "node:crypto";',
        'export function clean(items: string[], s: Set<string>, m: Map<string, number>) {',
        '  for (const x of items) { s.delete(x); m.delete(x); crypto.createHash("sha1").update(x); }',
        '}',
        'export async function bad(ids: string[], prisma: { deal: { update: Function } }) {',
        '  for (const id of ids) { await prisma.deal.update({ where: { id } }); await fetch("/api/" + id); }',
        '}',
      ].join('\n'),
      'utf8',
    );
    const check = await runArchCheck(repo, { scope: 'all', env });
    const loops = check.findings.filter((f) => f.rule === 'loop_io');
    assert.equal(loops.some((f) => f.message.includes('s.delete') || f.message.includes('m.delete') || f.message.includes('createHash')), false, check.formatted);
    assert.ok(loops.some((f) => f.message.includes('prisma.deal.update')), check.formatted);
    assert.ok(loops.some((f) => f.message.includes('fetch(')), check.formatted);

    // SQLite FTS5 virtual table must NOT emit false parse_error; genuine syntax error MUST
    const ftsRec = await extractSqlFile(
      repo,
      'schema.sql',
      'CREATE TABLE items (id INTEGER PRIMARY KEY);\nCREATE VIRTUAL TABLE items_fts USING fts5(name);\n',
      { mtimeMs: 1, byteSize: 80 },
    );
    assert.equal(ftsRec.parseError, null);
    const badSqlRec = await extractSqlFile(repo, 'bad.sql', 'CREATE TABL broken (((', { mtimeMs: 1, byteSize: 22 });
    assert.ok(badSqlRec.parseError !== null);

    // Large SQL dump (>512KB) strips INSERT rows while preserving CREATE TABLE
    const bigInsert = `INSERT INTO items VALUES (${'"x"'.repeat(200000)});\n`;
    const dumpSql = `CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);\n${bigInsert}${bigInsert}${bigInsert}`;
    const dumpRec = await extractSqlFile(repo, 'dump.sql', dumpSql, { mtimeMs: 1, byteSize: dumpSql.length });
    assert.equal(dumpRec.entities.some((e) => e.name === 'items'), true);
    assert.equal(dumpRec.parseError, null);
  });

  it('detects TS multi-layer shared store mutations and handles Python decorators, importlib, and __all__', async () => {
    const repo = makeTempDir('besra-g10-sem-');
    const { env } = makeTempEnv();
    fs.mkdirSync(path.join(repo, 'src', 'ui'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'services'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'cartStore.ts'), 'export const cartStore = new Map<string, number>();\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'ui', 'btn.ts'), "import { cartStore } from '../cartStore.js';\nexport function add() { cartStore.set('a', 1); }\n", 'utf8');
    fs.writeFileSync(path.join(repo, 'src', 'services', 'sync.ts'), "import { cartStore } from '../cartStore.js';\nexport function reset() { cartStore.clear(); }\n", 'utf8');

    fs.writeFileSync(path.join(repo, 'dyn_mod.py'), 'def helper(x: int) -> int:\n    return x\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'py_sem.py'),
      [
        'import importlib',
        'from dyn_mod import helper',
        '__all__ = ["helper"]',
        'def custom_wrap(fn): return fn',
        'class Svc:',
        '    @staticmethod',
        '    def st(a: int, b: int) -> int: return a + b',
        '    @classmethod',
        '    def cm(cls, a: int) -> int: return a',
        '    @property',
        '    def prop(self) -> int: return 1',
        '    @custom_wrap',
        '    def wrapped(self, x: int) -> int: return x',
        '    def run(self):',
        '        m = importlib.import_module("dyn_mod")',
        '        return self.st(1)',
        '',
      ].join('\n'),
      'utf8',
    );

    const check = await runArchCheck(repo, { scope: 'all', profile: 'strict', env });
    assert.ok(check.findings.some((f) => f.rule === 'forbid_multi_writer_state' && f.message.includes('state:cartStore')), check.formatted);
    assert.ok(check.findings.some((f) => f.rule === 'broken_call' && f.file === 'py_sem.py' && f.message.includes('b')), check.formatted);

    const store = openRepoStore(repo, { env });
    const dynEdge = store.db
      .prepare("SELECT 1 FROM edges e JOIN files f ON f.id = e.from_file_id WHERE f.rel_path = 'py_sem.py' AND e.kind = 'imports' AND (e.to_fqn = 'dyn_mod.py' OR e.to_fqn = 'dyn_mod')")
      .get();
    assert.ok(dynEdge, 'Expected importlib.import_module inferred edge');
    const allReexp = store.db
      .prepare("SELECT 1 FROM reexports r JOIN files f ON f.id = r.file_id WHERE f.rel_path = 'py_sem.py' AND r.export_name = 'helper'")
      .get();
    assert.ok(allReexp, 'Expected __all__ re-export row');
  });
});

describe('Gate 10B — Modularity Report, 16-Client Init, Infra Seams & Postgres Diff', () => {
  it('computes modularity Q and generates offline GRAPH_REPORT.md + graph.html', async () => {
    const repo = makeTempDir('besra-g10-rep-');
    const outDir = path.join(repo, 'reports');
    const { env } = makeTempEnv();
    fs.cpSync(MINI_CRM, repo, { recursive: true });

    const rep = await runBesraReport(repo, { md: true, html: true, outDir, env });
    assert.ok(rep.clusters > 0);
    assert.equal(typeof rep.modularityQ, 'number');
    const md = fs.readFileSync(path.join(outDir, 'GRAPH_REPORT.md'), 'utf8');
    const html = fs.readFileSync(path.join(outDir, 'graph.html'), 'utf8');
    assert.ok(md.includes('Modularity Q:') && md.includes('God Nodes'));
    assert.equal(/https?:\/\//i.test(html), false, 'graph.html must be 100% offline with zero external URLs');
    const store = openRepoStore(repo, { env });
    assert.ok(typeof recomputeCommunities(store).modularityQ === 'number');
  });

  it('scaffolds windsurf, cline, copilot, gemini-cli, opencode, and local cleanly without touching .git/config', async () => {
    const repo = makeTempDir('besra-g10-clients-');
    const home = makeTempDir('besra-g10-home-');
    const env = { ...process.env, BESRA_HOME_OVERRIDE: home, BESRA_DATA_DIR: makeTempDir('besra-g10-cdata-') };
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const gitCfg = path.join(repo, '.git', 'config');
    fs.writeFileSync(gitCfg, '[core]\n\trepositoryformatversion = 0\n', 'utf8');

    for (const c of ['windsurf', 'cline', 'copilot', 'gemini-cli', 'opencode', 'local'] as const) {
      await runBesraInit(repo, { client: c, skipIndex: true, env });
    }
    assert.equal(fs.existsSync(path.join(repo, '.windsurf', 'mcp.json')), true);
    assert.equal(fs.existsSync(path.join(repo, '.clinerules')), true);
    const vscodeMcp = JSON.parse(fs.readFileSync(path.join(repo, '.vscode', 'mcp.json'), 'utf8'));
    assert.equal(vscodeMcp.servers.besra.command, 'node');
    const opencode = JSON.parse(fs.readFileSync(path.join(repo, 'opencode.json'), 'utf8'));
    assert.equal(opencode.mcp.besra.type, 'local');
    assert.equal(fs.existsSync(path.join(repo, 'GEMINI.md')), false);
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'extensions', 'besra', 'gemini-extension.json')), true);
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'extensions', 'besra', 'GEMINI.md')), true);
    assert.equal(fs.readFileSync(gitCfg, 'utf8'), '[core]\n\trepositoryformatversion = 0\n');
  });

  it('extracts Terraform & Docker Compose seams and runs opt-in Postgres schema diff', async () => {
    const repo = makeTempDir('besra-g10-infra-');
    const { env } = makeTempEnv();
    fs.writeFileSync(path.join(repo, '.env.example'), 'DATABASE_URL=\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'schema.sql'), 'CREATE TABLE deals (id INTEGER PRIMARY KEY, amount_cents INTEGER NOT NULL);\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'main.tf'),
      'module "net" { source = "./net" }\nresource "aws_db_instance" "db" {\n  subnet = module.net.id\n}\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'docker-compose.yml'),
      'services:\n  api:\n    depends_on:\n      - db\n    environment:\n      - DATABASE_URL\n      - UNDECLARED_KEY\n  db:\n    image: postgres:16\n',
      'utf8',
    );

    const check = await runArchCheck(repo, { scope: 'all', env });
    assert.ok(check.findings.some((f) => f.rule === 'env_drift' && f.message.includes('UNDECLARED_KEY')), check.formatted);

    const dumpFile = path.join(repo, 'pg-dump.json');
    fs.writeFileSync(dumpFile, JSON.stringify({ deals: ['id'] }), 'utf8');
    const diff = await runBesraSchemaDiff({ cwd: repo, provider: 'postgres', remoteFile: dumpFile });
    assert.ok(diff.result.entries.some((e) => e.target === 'deals.amount_cents'), diff.formatted);
  });

  it('runs standalone bench-harness.mjs cleanly', () => {
    const out = execFileSync(process.execPath, ['--no-warnings=ExperimentalWarning', path.join(REPO_ROOT, 'scripts', 'bench-harness.mjs')], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.ok(out.includes('# Besra Benchmark Report') && out.includes('synth-1k'), out);
  });
});

describe('Gate 10C — Multi-File Skeleton, 4-Mode Schema, Eager Tuning & SessionStart Hook', () => {
  it('supports multi-file arch_map skeletons via paths[] and comma target within 4.5 KB and advertises 4 workhorse modes', async () => {
    const defs = getBesraToolDefinitions({ readOnly: false });
    const archDef = defs.find((d) => d.name === 'arch_map')!;
    const props = (archDef.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties;
    assert.deepEqual(props.mode?.enum, ['auto', 'compact', 'file', 'impact', 'docs']);
    assert.ok('paths' in props);

    const { env } = makeTempEnv();
    const multi = await runArchMapTool(
      { paths: ['ts/src/dto/deal.ts', 'php/app/Models/Deal.php', 'sql/001_init_crm.sql'], cwd: MINI_CRM },
      { env },
    );
    assert.equal(multi.isError, false);
    assert.ok(utf8Bytes(multi.text) <= 4500, `multi-file skeleton exceeded 4.5KB: ${utf8Bytes(multi.text)}`);
    assert.ok(multi.text.includes('ts/src/dto/deal.ts'));
    assert.ok(multi.text.includes('php/app/Models/Deal.php'));
    assert.ok(multi.text.includes('sql/001_init_crm.sql'));
    assert.equal(multi.text.includes('## Imports'), false, `multi-file compact skeleton should omit verbose Imports:\n${multi.text}`);

    const comma = await runArchMapTool(
      { mode: 'file', target: 'ts/src/dto/deal.ts, php/app/Models/Deal.php', cwd: MINI_CRM },
      { env },
    );
    assert.equal(comma.isError, false);
    assert.ok(comma.text.includes('ts/src/dto/deal.ts') && comma.text.includes('php/app/Models/Deal.php'));

    // Secondary modes remain callable directly even though schema enum advertises the 4 workhorses.
    const docsCard = await runArchMapTool({ mode: 'docs', cwd: MINI_CRM }, { env });
    assert.equal(docsCard.isError, false);

    // batch_search accepts `type: "rg"` alias cleanly without wasting a retry turn.
    const rgRes = await runBatchSearchTool({
      cwd: MINI_CRM,
      queries: [{ type: 'rg' as unknown as 'regex', pattern: 'interface Deal', path: 'ts' }],
    });
    assert.equal(rgRes.isError, false);
    assert.ok(rgRes.text.includes('ts/src/dto/deal.ts'), rgRes.text);
  });

  it('installs Antigravity as a native plugin bundle (4 eager core tools, SessionStart hook, rules) without repo AGENTS.md', async () => {
    const repo = makeTempDir('besra-g10-agy-');
    const home = makeTempDir('besra-g10-agy-home-');
    const env = { ...process.env, BESRA_HOME_OVERRIDE: home, BESRA_DATA_DIR: makeTempDir('besra-g10-agy-data-') };
    fs.writeFileSync(path.join(repo, 'index.ts'), 'export const x = 1;\n', 'utf8');

    await runBesraInit(repo, { client: 'antigravity', skipIndex: true, env });
    assert.equal(fs.existsSync(path.join(repo, 'AGENTS.md')), false, 'Antigravity plugin mode must not stamp repo AGENTS.md');
    const pluginDir = path.join(home, '.gemini', 'config', 'plugins', 'besra');
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'besra');
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
    const tools = mcpCfg.mcpServers.besra.tools as Record<string, { eager?: boolean }>;
    assert.equal(tools.arch_map?.eager, true);
    assert.equal(tools.batch_search?.eager, true);
    assert.equal(tools.apply_edits?.eager, true);
    assert.equal(tools.run_checks?.eager, true);
    assert.equal('read_slices' in tools, false, 'read_slices must stay lazy on Antigravity');

    const hooksCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'hooks.json'), 'utf8'));
    const ss = hooksCfg['besra-session-start']?.SessionStart;
    assert.ok(Array.isArray(ss) && ss.length === 1);
    assert.ok(String(ss[0].command).includes('session-start'));
    assert.ok(fs.readFileSync(path.join(pluginDir, 'rules', 'AGENTS.md'), 'utf8').includes('Besra Rules'));
  });

  it('produces valid Antigravity and Claude SessionStart envelopes, hides .env, and fails open for subagents/roots', async () => {
    const repo = makeTempDir('besra-g10-ss-');
    const { env } = makeTempEnv();
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.besra'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }), 'utf8');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=123\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.env.example'), 'DATABASE_URL=\n', 'utf8');
    fs.writeFileSync(path.join(repo, '.besra', 'handoff.md'), '# Handoff\n- Goal: Ship v0.1\n- Next: Run bench\n', 'utf8');

    const snap = await buildTurnZeroSnapshot(repo, { env });
    assert.ok(utf8Bytes(snap) <= 1380);
    assert.ok(snap.includes('tree:'), snap);
    assert.ok(snap.includes('src/'), snap);
    assert.ok(snap.includes('handoff:'), snap);
    assert.equal(snap.includes('SECRET'), false);
    assert.equal(/\b\.env\b(?!\.)/.test(snap), false, `Must hide .env from tree: ${snap}`);

    const agyJson = JSON.parse(await runSessionStartFromPayload({ workspacePaths: [repo] }, { env }));
    assert.ok(typeof agyJson.injectSteps?.[0]?.systemMessage?.systemMessage === 'string');

    const claudeJson = JSON.parse(
      await runSessionStartFromPayload({ cwd: repo, hook_event_name: 'SessionStart' }, { env }),
    );
    assert.equal(claudeJson.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.ok(typeof claudeJson.hookSpecificOutput?.additionalContext === 'string');

    // Subagents and non-workspace roots fail open with `{}`
    assert.equal(
      (await runSessionStartFromPayload({ workspacePaths: [repo], conversationId: 'sub-1', rootConversationId: 'root-1' }, { env })).trim(),
      '{}',
    );
    assert.equal((await runSessionStartFromPayload({ cwd: os.homedir() }, { env })).trim(), '{}');
    assert.equal((await runSessionStartFromPayload({ cwd: path.parse(repo).root }, { env })).trim(), '{}');
  });

  it('extracts Next.js App Router routes, ignores E2E test HTTP calls, and skips media binaries in case-insensitive globs', async () => {
    const repo = makeTempDir('besra-g10-routes-');
    const { env } = makeTempEnv();
    fs.mkdirSync(path.join(repo, 'src', 'app', 'api', 'deal'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'app', '(app)', 'deal', '[id]'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests', 'e2e'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'public', 'icons'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'app', 'api', 'deal', 'route.ts'),
      'export async function GET() { return Response.json({}); }\nexport const POST = async () => Response.json({});\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'src', 'app', '(app)', 'deal', '[id]', 'page.tsx'),
      'export default function DealPage() { return null; }\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'tests', 'e2e', 'deal.spec.ts'),
      'export async function run(req: { get: (u: string) => void }) { req.get("/api/deal/999/quick-view"); }\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repo, 'public', 'icons', 'view_deal.png'), 'PNGDATA', 'utf8');
    fs.writeFileSync(path.join(repo, 'schema.sql'), 'CREATE TABLE deal (id INTEGER PRIMARY KEY);\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'DealModel.ts'), 'export interface DealDto { id: number; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'OtherFile.ts'), 'export const other = 1;\n', 'utf8');

    const card = await runArchMapTool({ target: 'Deal', cwd: repo }, { env });
    assert.ok(card.text.includes('GET /api/deal'), card.text);
    assert.ok(card.text.includes('POST /api/deal'), card.text);
    assert.ok(card.text.includes('PAGE /deal/[id]'), card.text);
    assert.equal(card.text.includes('/api/deal/999/quick-view'), false, `E2E test call polluted routes:\n${card.text}`);

    const globRes = await runBatchSearchTool({
      cwd: repo,
      queries: [
        { type: 'glob', pattern: '*deal*' },
        // Placeholder pattern:"*" or bare word "Deal" with real glob:"*deal*" must promote glob -> pattern.
        { type: 'glob', pattern: '*', glob: '*deal*' },
        { type: 'glob', pattern: 'Deal', glob: '*deal*' },
      ],
    });
    assert.ok(globRes.text.includes('DealModel.ts'), `Expected case-insensitive glob match:\n${globRes.text}`);
    assert.equal(globRes.text.includes('view_deal.png'), false, `Binary media should be excluded:\n${globRes.text}`);
    assert.equal(globRes.text.includes('OtherFile.ts'), false, `Placeholder "*" glob leaked unrelated files:\n${globRes.text}`);
    assert.equal(globRes.text.includes('schema.sql'), false, `Bare word glob leaked unrelated files:\n${globRes.text}`);
  });

  it('fuses multi-signal per-file docs (ADRs + FTS5 + links), surfaces constant owners, and lists docs in SessionStart', async () => {
    const repo = makeTempDir('besra-g10-docs-');
    const { env } = makeTempEnv();
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src', 'lib'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'schema.sql'), 'CREATE TABLE deal (id INTEGER PRIMARY KEY, status INTEGER);\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src', 'lib', 'domain.ts'),
      'export const DEAL_STATUS = { OPEN: 1 };\nexport const DEAL_TYPE = { NEW: 1 };\nexport const SALE_DEAL_STATUS = { CLOSED: 7 };\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'docs', 'ARCHITECTURE_DECISIONS.md'),
      '# ADRs\n## ADR-001: Deal Integer IDs\nDeals keep integer IDs for bookmarks.\n\n## ADR-002: Deal Sync\nDeal updates sync to tracker.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'docs', 'LEGACY_BEHAVIOR.md'),
      '# Legacy Behavior\n## Deal Display Helpers\nLegacy PHP formats deal dates in place.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'docs', 'DATABASE_SCHEMA.md'),
      '# DB Schema\nSee [schema](../schema.sql).\n\n## Core Tables\n| Table | Notes |\n|---|---|\n| `deal` | Canonical deal table |\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'docs', 'WORKING_PROCESS.md'),
      '# Process\n## Migrations\nNever edit `deal` SQLite directly.\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'docs', 'OLD_SPEC.md'),
      '---\nstatus: deprecated\n---\n# Old Deal Spec\nDeprecated deal notes.\n',
      'utf8',
    );

    const card = await runArchMapTool({ target: 'Deal', cwd: repo }, { env });
    assert.ok(card.text.includes('src/lib/domain.ts'), `Missing constant owner file:\n${card.text}`);
    assert.ok(card.text.includes('docs/ARCHITECTURE_DECISIONS.md'), `Missing ADRs:\n${card.text}`);
    assert.ok(card.text.includes('docs/LEGACY_BEHAVIOR.md'), `Missing FTS5-matched behavior doc:\n${card.text}`);
    assert.ok(card.text.includes('docs/DATABASE_SCHEMA.md'), `Missing schema doc:\n${card.text}`);
    assert.ok(card.text.includes('docs/WORKING_PROCESS.md'), `Missing workflow doc:\n${card.text}`);
    assert.equal(card.text.includes('OLD_SPEC.md'), false, `Deprecated doc must not appear:\n${card.text}`);

    const snap = await buildTurnZeroSnapshot(repo, { env });
    assert.ok(snap.includes('docs:'), `SessionStart should list indexed docs:\n${snap}`);
    assert.ok(snap.includes('docs/ARCHITECTURE_DECISIONS.md'), snap);
  });

  it('prevents real-repo false positives: Jaccard type_duplicate, balanced-paren doc links, and global config sync', async () => {
    const repo = makeTempDir('besra-g10-fp2-');
    const home = makeTempDir('besra-g10-sync-home-');
    const dataDir = makeTempDir('besra-g10-sync-data-');
    const env = { ...process.env, BESRA_HOME_OVERRIDE: home, BESRA_DATA_DIR: dataDir };

    // Small 3-field join table DTO vs wide 10-field entity DTO must NOT trigger Jaccard type_duplicate.
    fs.mkdirSync(path.join(repo, 'src', 'app', '(app)', 'deal'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'app', '(app)', 'deal', 'page.tsx'), 'export default function Page() { return null; }\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'docs', 'ARCH.md'), '# Arch\nSee [deal page](../src/app/(app)/deal/page.tsx).\n', 'utf8');
    fs.writeFileSync(
      path.join(repo, 'src', 'types.ts'),
      [
        'export interface UserProjectDto { id: number; user_id: number; project_id: number; }',
        'export interface WideDealDto { id: number; user_id: number; project_id: number; title: string; size: string; suite: string; status: number; term: number; rate: number; notes: string; }',
      ].join('\n'),
      'utf8',
    );

    const check = await runArchCheck(repo, { scope: 'all', env });
    assert.equal(check.findings.some((f) => f.rule === 'type_duplicate'), false, `Small vs wide DTO false positive:\n${check.formatted}`);
    assert.equal(check.findings.some((f) => f.rule === 'doc_drift'), false, `Balanced-paren doc link false positive:\n${check.formatted}`);

    // syncGlobalAgentConfigs migrates legacy loose mcp_config.json + hooks.json into plugins/besra while preserving --readonly
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ clients: ['antigravity'] }), 'utf8');
    const agyDir = path.join(home, '.gemini', 'config');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(
      path.join(agyDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: { other: { command: 'x' }, besra: { command: 'node', args: ['old.js', 'serve', '--readonly'] } } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(agyDir, 'hooks.json'),
      JSON.stringify({
        'user-hook': { SessionStart: [{ type: 'command', command: 'echo ok' }] },
        'besra-session-start': { SessionStart: [{ type: 'command', command: 'node old.js session-start' }] },
      }),
      'utf8',
    );
    const synced = syncGlobalAgentConfigs('/app/dist/bin/besra.js', env);
    const pluginDir = path.join(agyDir, 'plugins', 'besra');
    assert.ok(synced.some((a) => a.path === path.join(pluginDir, 'plugin.json') && a.action === 'created'));
    assert.ok(synced.some((a) => a.path === path.join(pluginDir, 'mcp_config.json') && a.action === 'created'));
    assert.ok(synced.some((a) => a.path === path.join(pluginDir, 'hooks.json') && a.action === 'created'));
    assert.ok(synced.some((a) => a.path === path.join(pluginDir, 'rules', 'AGENTS.md') && a.action === 'created'));
    const nextPluginMcp = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
    assert.ok(nextPluginMcp.mcpServers.besra.args.includes('--readonly'));
    assert.equal('read_slices' in nextPluginMcp.mcpServers.besra.tools, false);
    const legacyMcp = JSON.parse(fs.readFileSync(path.join(agyDir, 'mcp_config.json'), 'utf8'));
    assert.equal('besra' in legacyMcp.mcpServers, false);
    assert.ok('other' in legacyMcp.mcpServers);
    const legacyHooks = JSON.parse(fs.readFileSync(path.join(agyDir, 'hooks.json'), 'utf8'));
    assert.equal('besra-session-start' in legacyHooks, false);
    assert.ok('user-hook' in legacyHooks);
  });

  it('preserves disabled flags, migrates gemini-cli/claude/cursor legacy configs, and silences hooks when disabled', async () => {
    const repo = makeTempDir('besra-g10-dis-');
    const home = makeTempDir('besra-g10-dis-home-');
    const dataDir = makeTempDir('besra-g10-dis-data-');
    const env = { ...process.env, BESRA_HOME_OVERRIDE: home, BESRA_DATA_DIR: dataDir };
    fs.writeFileSync(path.join(repo, 'index.ts'), 'export const v = 1;\n', 'utf8');

    // Seed explicit disable flags in non-plugin clients (Windsurf, OpenCode, Codex TOML, Hermes YAML).
    fs.mkdirSync(path.join(repo, '.windsurf'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.windsurf', 'mcp.json'),
      JSON.stringify({ mcpServers: { besra: { command: 'node', args: ['old.js', 'serve'], disabled: true } } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'opencode.json'),
      JSON.stringify({ mcp: { besra: { type: 'local', command: ['node', 'old.js', 'serve'], enabled: false } } }),
      'utf8',
    );
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.codex', 'config.toml'),
      '# besra:start\n[mcp_servers.besra]\ncommand = "node"\nargs = ["old.js", "serve"]\nenabled = false\n# besra:end\n',
      'utf8',
    );
    fs.mkdirSync(path.join(home, '.hermes'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.hermes', 'config.yaml'),
      'mcp_servers:\n  # besra:start\n  besra:\n    command: "node"\n    args: ["old.js", "serve"]\n    enabled: false\n  # besra:end\n',
      'utf8',
    );

    // Seed legacy loose configs for gemini-cli, claude, cursor -> verify migration via syncGlobalAgentConfigs.
    fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.gemini', 'settings.json'),
      JSON.stringify({ mcpServers: { keep: { command: 'k' }, besra: { command: 'node', args: ['old.js', 'serve', '--readonly'] } } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { keep: { command: 'k' }, besra: { command: 'node', args: ['old.js', 'serve', '--readonly'] } } }),
      'utf8',
    );
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { keep: { command: 'k' }, besra: { command: 'node', args: ['old.js', 'serve'] } } }),
      'utf8',
    );
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ clients: ['gemini-cli', 'claude', 'cursor'] }), 'utf8');
    syncGlobalAgentConfigs('/app/dist/bin/besra.js', env);

    assert.equal('besra' in JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8')).mcpServers, false);
    assert.ok('keep' in JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'settings.json'), 'utf8')).mcpServers);
    assert.ok(JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'extensions', 'besra', 'gemini-extension.json'), 'utf8')).mcpServers.besra.args.includes('--readonly'));

    assert.equal('besra' in JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers, false);
    assert.ok('keep' in JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).mcpServers);
    assert.ok(JSON.parse(fs.readFileSync(path.join(home, '.claude', 'skills', 'besra', '.mcp.json'), 'utf8')).mcpServers.besra.args.includes('--readonly'));

    assert.equal('besra' in JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers, false);
    assert.ok('keep' in JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers);
    assert.ok(fs.existsSync(path.join(home, '.cursor', 'plugins', 'local', 'besra', 'rules', 'besra.mdc')));

    await runBesraInit(repo, { client: 'windsurf', skipIndex: true, env });
    await runBesraInit(repo, { client: 'opencode', skipIndex: true, env });
    await runBesraInit(repo, { client: 'codex', skipIndex: true, env });
    await runBesraInit(repo, { client: 'hermes', skipIndex: true, env: { ...env, HERMES_HOME: path.join(home, '.hermes') } });

    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, '.windsurf', 'mcp.json'), 'utf8')).mcpServers.besra.disabled, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'opencode.json'), 'utf8')).mcp.besra.enabled, false);
    assert.match(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), /^\s*enabled = false$/m);
    assert.match(fs.readFileSync(path.join(home, '.hermes', 'config.yaml'), 'utf8'), /^\s*enabled: false$/m);

    // SessionStart & PreToolUse stay silent when Claude plugin is disabled via enabledPlugins.
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'besra@skills-dir': false } }),
      'utf8',
    );
    const ssOut = await runSessionStartFromPayload(
      { cwd: repo, hook_event_name: 'SessionStart' },
      { format: 'claude', env },
    );
    assert.equal(ssOut, '{}\n');

    const guardRes = evaluatePreToolGuard(
      { tool_name: 'Bash', tool_input: { command: 'cat .env' } },
      repo,
      { strict: true, env },
    );
    assert.equal(guardRes.decision, 'allow');

    // Also verify Claude's disabledMcpjsonServers array silences SessionStart.
    const repo2 = makeTempDir('besra-g10-dis2-');
    fs.mkdirSync(path.join(repo2, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo2, 'index.ts'), 'export const w = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repo2, '.claude', 'settings.local.json'), JSON.stringify({ disabledMcpjsonServers: ['besra'] }), 'utf8');
    const ssOut2 = await runSessionStartFromPayload(
      { cwd: repo2, hook_event_name: 'SessionStart' },
      { format: 'claude', env },
    );
    assert.equal(ssOut2, '{}\n');
  });

  it('besra uninstall cleans global apps and all tracked repos while respecting --purge-data and --force-delete', async () => {
    const repo1 = makeTempDir('besra-g10-un1-');
    const repo2 = makeTempDir('besra-g10-un2-');
    const home = makeTempDir('besra-g10-un-home-');
    const dataDir = makeTempDir('besra-g10-un-data-');
    const appDir = path.join(dataDir, 'app');
    const hermesDir = path.join(home, '.hermes');
    const env = { ...process.env, BESRA_HOME_OVERRIDE: home, BESRA_DATA_DIR: dataDir, HERMES_HOME: hermesDir };

    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'marker.txt'), 'app', 'utf8');
    fs.mkdirSync(path.join(dataDir, 'undo'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'undo', 'u1.patch'), 'patch', 'utf8');
    fs.mkdirSync(path.join(dataDir, 'kernel'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'kernel', 'k.txt'), 'kernel', 'utf8');

    fs.writeFileSync(path.join(repo1, 'a.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repo1, 'AGENTS.md'), '# Repo1 Custom Rules\nKeep me.\n', 'utf8');
    fs.mkdirSync(path.join(repo1, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(repo2, 'b.ts'), 'export const b = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repo2, 'CLAUDE.md'), '# Repo2 Custom Rules\nKeep me too.\n', 'utf8');
    fs.mkdirSync(path.join(repo2, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(repo2, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho custom-hook\n', 'utf8');

    // Seed global non-besra entries to verify they stay intact.
    fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.gemini', 'config', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { other: { command: 'x' }, besra: { command: 'node', args: ['old'] } } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(home, '.gemini', 'config', 'hooks.json'),
      JSON.stringify({ 'keep-hook': { SessionStart: [] }, 'besra-session-start': { SessionStart: [] } }),
      'utf8',
    );
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'config.toml'), '[other]\nk = "v"\n', 'utf8');
    fs.mkdirSync(hermesDir, { recursive: true });
    fs.writeFileSync(path.join(hermesDir, 'config.yaml'), 'mcp_servers:\n  other:\n    command: "echo"\n', 'utf8');

    await runBesraInit(repo1, { client: 'antigravity', hooks: true, gitHook: true, env });
    await runBesraInit(repo1, { client: 'cursor', skipIndex: true, env });
    await runBesraInit(repo1, { client: 'gemini-cli', skipIndex: true, env });
    await runBesraInit(repo1, { client: 'hermes', skipIndex: true, env });
    assert.equal(fs.existsSync(path.join(hermesDir, 'skills', 'besra', 'SKILL.md')), true, 'Hermes skill SKILL.md should be created');
    assert.equal(fs.readFileSync(path.join(repo1, 'AGENTS.md'), 'utf8').includes('besra:start'), false, 'Hermes MCP mode must not stamp repo AGENTS.md');
    await runBesraInit(repo1, { client: 'codex', skipIndex: true, env });
    await runBesraInit(repo2, { client: 'claude', env });

    // Verify repo_root was stamped into the SQLite DB.
    const store1 = openRepoStore(repo1, { env });
    assert.ok(store1.getMeta('repo_root'));
    closeAllStores();

    // 1. Default uninstall: cleans all 4 native bundles + legacy configs + BOTH repos, leaves DBs + app dir intact.
    const res1 = runBesraUninstall({ cwd: repo1, env, skipNpmRm: true });
    assert.equal(res1.dataPurged, false);
    assert.equal(res1.appDeleted, false);
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', 'besra')), false);
    assert.equal(fs.existsSync(path.join(home, '.gemini', 'extensions', 'besra')), false);
    assert.equal(fs.existsSync(path.join(home, '.claude', 'skills', 'besra')), false);
    assert.equal(fs.existsSync(path.join(home, '.cursor', 'plugins', 'local', 'besra')), false);
    assert.equal(fs.existsSync(path.join(hermesDir, 'skills', 'besra')), false);
    assert.equal('besra' in JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers, false);
    assert.ok('other' in JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8')).mcpServers);
    assert.equal('besra-session-start' in JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'hooks.json'), 'utf8')), false);
    assert.ok('keep-hook' in JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'hooks.json'), 'utf8')));
    assert.doesNotMatch(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), /besra/);
    assert.match(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), /\[other\]/);
    assert.doesNotMatch(fs.readFileSync(path.join(hermesDir, 'config.yaml'), 'utf8'), /besra/);
    assert.match(fs.readFileSync(path.join(hermesDir, 'config.yaml'), 'utf8'), /other:/);

    // Repo 1 cleaned (user text kept, Besra-only files deleted, Besra pre-commit deleted).
    const r1Agents = fs.readFileSync(path.join(repo1, 'AGENTS.md'), 'utf8');
    assert.ok(r1Agents.includes('# Repo1 Custom Rules'));
    assert.equal(r1Agents.includes('besra:start'), false);
    assert.equal(fs.existsSync(path.join(repo1, 'GEMINI.md')), false);
    assert.equal(fs.existsSync(path.join(repo1, '.cursor', 'rules', 'besra.mdc')), false);
    assert.equal(fs.existsSync(path.join(repo1, '.cursor', 'mcp.json')), false);
    assert.equal(fs.existsSync(path.join(repo1, '.cursor', 'hooks.json')), false);
    assert.equal(fs.existsSync(path.join(repo1, '.claude', 'settings.local.json')), false);
    assert.equal(fs.existsSync(path.join(repo1, '.git', 'hooks', 'pre-commit')), false);

    // Repo 2 custom CLAUDE.md preserved, non-Besra pre-commit preserved.
    const r2Claude = fs.readFileSync(path.join(repo2, 'CLAUDE.md'), 'utf8');
    assert.ok(r2Claude.includes('# Repo2 Custom Rules'));
    assert.equal(r2Claude.includes('besra:start'), false);
    assert.equal(fs.existsSync(path.join(repo2, '.mcp.json')), false);
    assert.equal(fs.existsSync(path.join(repo2, '.git', 'hooks', 'pre-commit')), true);

    // Databases and app dir are preserved by default.
    assert.equal(fs.existsSync(path.join(dataDir, 'repos')), true);
    assert.equal(fs.existsSync(appDir), true);

    // 2. --purge-data deletes repos/undo/kernel/config.json but leaves app dir intact.
    const res2 = runBesraUninstall({ cwd: repo1, purgeData: true, env, skipNpmRm: true });
    assert.equal(res2.dataPurged, true);
    assert.equal(res2.appDeleted, false);
    assert.equal(fs.existsSync(path.join(dataDir, 'repos')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'undo')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'kernel')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), false);
    assert.equal(fs.existsSync(appDir), true);

    // 3. --force-delete removes app dir itself (and empty dataDir).
    const res3 = runBesraUninstall({ cwd: repo1, purgeData: true, forceDelete: true, env, skipNpmRm: true });
    assert.equal(res3.appDeleted, true);
    assert.equal(fs.existsSync(appDir), false);
    assert.equal(fs.existsSync(dataDir), false);
  });
});
