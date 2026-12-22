import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import ts from 'typescript';
import { parseSource, verifyCoreGrammars, type CoreWasmGrammar } from '../src/extractors/wasm-loader.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const FIXTURE_ROOT = path.join(REPO_ROOT, 'fixtures', 'mini-crm');

describe('Gate 0 — node:sqlite WAL & FTS5 on Windows', () => {
  it('opens a file-backed WAL database, queries FTS5, and cleans up cleanly', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besra-gate0-'));
    const dbPath = path.join(tmpDir, 'besra-test.db');
    let db: DatabaseSync | null = null;

    try {
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');

      const journalRow = db.prepare('PRAGMA journal_mode;').get() as { journal_mode?: string } | undefined;
      assert.equal(journalRow?.journal_mode?.toLowerCase(), 'wal', 'Expected SQLite WAL journal mode');

      db.exec(`
        CREATE TABLE files (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          rel_path TEXT NOT NULL UNIQUE,
          lang TEXT NOT NULL,
          mtime_ms INTEGER NOT NULL,
          byte_size INTEGER NOT NULL,
          content_hash TEXT NOT NULL,
          loc INTEGER NOT NULL,
          layer TEXT,
          parse_error INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE symbols (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
          fqn TEXT NOT NULL,
          name TEXT NOT NULL,
          kind TEXT NOT NULL,
          signature TEXT NOT NULL,
          start_line INTEGER NOT NULL,
          end_line INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE symbols_fts USING fts5(name, fqn, signature);
      `);

      db.exec('BEGIN');
      try {
        const fileRes = db
          .prepare('INSERT INTO files (rel_path, lang, mtime_ms, byte_size, content_hash, loc, layer) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run('fixtures/mini-crm/ts/src/dto/deal.ts', 'ts', Date.now(), 512, 'abc123', 34, 'dto');
        const fileId = Number(fileRes.lastInsertRowid);

        db.prepare(
          'INSERT INTO symbols (file_id, fqn, name, kind, signature, start_line, end_line) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(fileId, 'DealDto', 'DealDto', 'dto', 'interface DealDto', 11, 20);

        db.prepare('INSERT INTO symbols_fts (name, fqn, signature) VALUES (?, ?, ?)').run(
          'DealDto',
          'DealDto',
          'interface DealDto id customer_id title amount_cents stage owner_email',
        );
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }

      const hits = db
        .prepare("SELECT name, fqn FROM symbols_fts WHERE symbols_fts MATCH 'amount_cents'")
        .all() as Array<{ name: string; fqn: string }>;
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.name, 'DealDto');
    } finally {
      if (db) db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    assert.equal(fs.existsSync(tmpDir), false, 'Temp DB directory should be removed with zero lingering file locks');
  });
});

describe('Gate 0 — WASM grammars load with valid ABI & parse mini-CRM fixtures', () => {
  it('loads php, kotlin, java, sql sequentially with ABI in [13, 15]', async () => {
    const grammars = await verifyCoreGrammars();
    assert.equal(grammars.length, 4);
    for (const g of grammars) {
      assert.ok(g.abiVersion >= 13 && g.abiVersion <= 15, `${g.id} ABI ${g.abiVersion} out of [13, 15]`);
      assert.ok(g.byteLength > 0, `${g.id} wasm byteLength must be > 0`);
      assert.equal(fs.existsSync(g.wasmPath), true, `${g.id} wasm file must exist`);
    }
  });

  const fixtureCases: Array<{ grammar: CoreWasmGrammar; relPath: string; expectedToken: string }> = [
    { grammar: 'sql', relPath: 'sql/001_init_crm.sql', expectedToken: 'deals' },
    { grammar: 'php', relPath: 'php/src/Models/Customer.php', expectedToken: 'Customer' },
    { grammar: 'php', relPath: 'php/src/Models/Deal.php', expectedToken: 'Deal' },
    { grammar: 'php', relPath: 'php/src/Models/DealActivity.php', expectedToken: 'DealActivity' },
    { grammar: 'php', relPath: 'php/src/Services/DealService.php', expectedToken: 'loadOpenDealSummaries' },
    { grammar: 'php', relPath: 'php/src/Services/ForecastService.php', expectedToken: 'computePipelineDealScore' },
    { grammar: 'kotlin', relPath: 'android/app/src/main/java/com/minicrm/data/CustomerEntity.kt', expectedToken: 'DealEntity' },
    { grammar: 'kotlin', relPath: 'android/app/src/main/java/com/minicrm/data/DealDto.kt', expectedToken: 'DealDao' },
    { grammar: 'kotlin', relPath: 'android/app/src/main/java/com/minicrm/ui/DealScreen.kt', expectedToken: 'DealScreen' },
    { grammar: 'java', relPath: 'android/app/src/main/java/com/minicrm/legacy/DealApiClient.java', expectedToken: 'DealApiClient' },
  ];

  for (const tc of fixtureCases) {
    it(`parses ${tc.relPath} (${tc.grammar}) with zero syntax errors`, async () => {
      const fullPath = path.join(FIXTURE_ROOT, tc.relPath);
      const source = fs.readFileSync(fullPath, 'utf8');
      const parsed = await parseSource(tc.grammar, source);
      try {
        assert.equal(parsed.tree.rootNode.hasError, false, `Syntax error parsing ${tc.relPath}: ${parsed.tree.rootNode.toString()}`);
        assert.ok(parsed.tree.rootNode.text.includes(tc.expectedToken), `Expected token "${tc.expectedToken}" in ${tc.relPath}`);
        assert.ok(parsed.tree.rootNode.namedChildCount > 0, `Expected non-empty AST for ${tc.relPath}`);
      } finally {
        parsed.dispose();
      }
    });
  }
});

describe('Gate 0 — TypeScript Compiler API parses TS fixtures cleanly', () => {
  const tsFiles = [
    'ts/src/dto/deal.ts',
    'ts/src/routes/deals.ts',
    'ts/src/ai/deal-tools.ts',
  ];

  for (const relPath of tsFiles) {
    it(`parses ${relPath} with zero syntactic diagnostics`, () => {
      const fullPath = path.join(FIXTURE_ROOT, relPath);
      const source = fs.readFileSync(fullPath, 'utf8');
      const sourceFile = ts.createSourceFile(fullPath, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
      const diagnostics = (sourceFile as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics ?? [];
      assert.equal(diagnostics.length, 0, `Unexpected TS parse diagnostics in ${relPath}`);
      assert.ok(sourceFile.statements.length > 0);
    });
  }
});

describe('Gate 0 — License audit & submodule integrity', () => {
  it('records all 3 vendor submodules, LICENSE files, and current commit SHAs in THIRD_PARTY_NOTICES.md', () => {
    const gitmodulesPath = path.join(REPO_ROOT, '.gitmodules');
    const noticesPath = path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.md');
    const gitmodules = fs.readFileSync(gitmodulesPath, 'utf8');
    const notices = fs.readFileSync(noticesPath, 'utf8');

    const subPaths = [...gitmodules.matchAll(/^\s*path\s*=\s*(.+)$/gm)].map((m) => m[1]!.trim());
    const expectedPaths = ['vendor/agy-fast', 'vendor/tectum', 'vendor/spannercg-local-win'];
    assert.deepEqual(subPaths, expectedPaths);

    for (const subPath of subPaths) {
      const subDir = path.join(REPO_ROOT, subPath);
      const licensePath = path.join(subDir, 'LICENSE');
      assert.equal(fs.existsSync(licensePath), true, `Missing LICENSE in ${subPath}`);

      const headSha = execFileSync('git', ['-C', subDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      assert.ok(notices.includes(subPath), `THIRD_PARTY_NOTICES.md missing ${subPath}`);
      assert.ok(notices.includes(headSha), `THIRD_PARTY_NOTICES.md missing commit SHA ${headSha} for ${subPath}`);
    }
  });
});
