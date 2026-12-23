import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { closeAllStores, openRepoStore } from '../src/adapters/sqlite-store.js';
import { hasValidTreeStamp, runArchCheck } from '../src/checks/engine.js';
import { evaluatePreToolGuard } from '../src/cli/guard.js';
import { runBesraInit } from '../src/cli/init.js';
import { runBesraReport } from '../src/cli/report.js';
import { runBesraSchemaDiff } from '../src/cli/schema-diff.js';
import { estimateTokens, utf8Bytes } from '../src/core/budget.js';
import { invalidateSyncCache } from '../src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions } from '../src/mcp/server.js';
import { recomputeCommunities } from '../src/store/communities.js';
import { runArchMapTool } from '../src/tools/arch-map.js';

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
    assert.equal(fs.existsSync(path.join(repo, 'GEMINI.md')), true);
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
