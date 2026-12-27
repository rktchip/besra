import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { candidateKernelPaths, probeRustKernel, resetRustKernelCache } from '../src/adapters/rust-kernel.js';
import { closeAllStores } from '../src/adapters/sqlite-store.js';
import { runBesraBench } from '../src/cli/bench.js';
import { runBesraDoctor } from '../src/cli/doctor.js';
import { runBesraInit } from '../src/cli/init.js';
import { runArchCheck } from '../src/checks/engine.js';
import { estimateTokens, utf8Bytes } from '../src/core/budget.js';
import { getDataDir } from '../src/core/paths.js';
import { ensureRepoSynced, invalidateSyncCache } from '../src/core/sync.js';
import { extractEfCoreEntities, efCoreProvider } from '../src/extractors/entities/efcore.js';
import { detectActiveProviders } from '../src/extractors/entities/registry.js';
import { extractPythonOrmEntities, sqlalchemyDjangoProvider } from '../src/extractors/entities/sqlalchemy-django.js';
import { ALL_WASM_GRAMMARS, parseSource, verifyAllWasmGrammars } from '../src/extractors/wasm-loader.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../src/mcp/server.js';
import { runArchMapTool } from '../src/tools/arch-map.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const MINI_CRM = path.join(REPO_ROOT, 'fixtures', 'mini-crm');
const POLYGLOT_LIB = path.join(REPO_ROOT, 'fixtures', 'polyglot-lib');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function findNodeBinaries(root: string): string[] {
  const hits: string[] = [];
  if (!fs.existsSync(root)) return hits;
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) hits.push(...findNodeBinaries(full));
    else if (ent.name.endsWith('.node')) hits.push(full);
  }
  return hits;
}

describe('Gate 5A — 11-Language Pure-WASM Zero-Native Gate', () => {
  it('loads all 10 pinned WASM grammars (ABI 13-15) with zero syntax errors', async () => {
    const loaded = await verifyAllWasmGrammars();
    assert.equal(loaded.length, ALL_WASM_GRAMMARS.length);
    assert.equal(loaded.length, 10);
    for (const g of loaded) {
      assert.ok(g.abiVersion >= 13 && g.abiVersion <= 15, `${g.id} ABI ${g.abiVersion}`);
    }

    const samples: Array<[typeof ALL_WASM_GRAMMARS[number], string]> = [
      ['python', 'def add(a: int, b: int) -> int:\n    return a + b\n'],
      ['go', 'package p\nfunc Add(a, b int) int { return a + b }\n'],
      ['rust', 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n'],
      ['csharp', 'namespace N;\npublic record Item(int Id);\n'],
      ['c', 'int add(int a, int b) { return a + b; }\n'],
      ['cpp', 'namespace n { struct Box { int v; }; }\n'],
      ['php', '<?php class Deal { public int $id; }\n'],
      ['kotlin', 'data class Deal(val id: Long)\n'],
      ['java', 'public class Deal { private long id; }\n'],
      ['sql', 'CREATE TABLE deals (id INTEGER PRIMARY KEY);\n'],
    ];
    for (const [id, src] of samples) {
      const parsed = await parseSource(id, src);
      try {
        assert.equal(parsed.tree.rootNode.hasError, false, `${id} sample had syntax error`);
      } finally {
        parsed.dispose();
      }
    }
  });

  it('has zero native .node binaries in node_modules and zero python3 subprocess calls', () => {
    assert.deepEqual(findNodeBinaries(path.join(REPO_ROOT, 'node_modules')), []);
    for (const f of [
      'python-extractor.ts',
      'go-extractor.ts',
      'rust-extractor.ts',
      'csharp-extractor.ts',
      'cpp-extractor.ts',
    ]) {
      const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'extractors', f), 'utf8');
      assert.equal(src.includes('child_process'), false, `${f} must not spawn subprocesses`);
    }
  });
});

describe('Gate 5B — Non-DB Polyglot Fixture & Auto-Gated ORM Providers', () => {
  it('omits DB sections on polyglot-lib, redirects entity mode, catches 3 Python issues, 0 false positives', async () => {
    const tmpData = makeTempDir('besra-g5-poly-');
    const env = { ...process.env, BESRA_DATA_DIR: tmpData };
    try {
      const compact = await runArchMapTool({ mode: 'compact', cwd: POLYGLOT_LIB }, { env });
      assert.equal(compact.isError, false);
      assert.ok(utf8Bytes(compact.text) <= 3072);
      assert.equal(/Entities:\s*0/i.test(compact.text), false);
      assert.equal(/\b0 entities\b/i.test(compact.text), false);
      for (const lang of ['python=', 'go=', 'rust=', 'csharp=', 'cpp=']) {
        assert.ok(compact.text.includes(lang), `compact map missing ${lang}: ${compact.text}`);
      }

      const ent = await runArchMapTool({ mode: 'entity', target: 'Stats', cwd: POLYGLOT_LIB }, { env });
      assert.equal(ent.isError, false);
      const entLines = ent.text.trim().split(/\r?\n/);
      assert.equal(entLines.length, 2);
      assert.ok(ent.text.includes('area') && ent.text.includes('flow'));

      const check = await runArchCheck(POLYGLOT_LIB, { scope: 'all', env });
      const byRule = (r: string) => check.findings.filter((f) => f.rule === r);

      assert.ok(byRule('function_clone').some((f) => f.file.includes('py/pkg/scoring')), 'missing Python clone');
      assert.ok(byRule('loop_io').some((f) => f.file === 'py/pkg/scoring.py'), 'missing Python loop_io');
      assert.ok(byRule('cycle').some((f) => f.message.includes('cycle_a.py') && f.message.includes('cycle_b.py')), 'missing Python cycle');

      // Zero false positives on TYPE_CHECKING, Go, Rust, C#, and C++.
      for (const f of check.findings) {
        assert.equal(f.file.includes('types_only.py'), false, `false positive on types_only.py: ${f.rule} ${f.message}`);
        assert.equal(/^(?:go|rust|csharp|cpp)\//.test(f.file), false, `false positive on clean polyglot file: ${f.file} ${f.rule} ${f.message}`);
      }

      // Verify auto-gated Python & C# providers stay inactive on polyglot-lib and mini-crm.
      assert.equal(sqlalchemyDjangoProvider.detect(POLYGLOT_LIB, ['py/pkg/scoring.py']), false);
      assert.equal(efCoreProvider.detect(POLYGLOT_LIB, ['csharp/Core/Formatter.cs']), false);
      assert.equal(detectActiveProviders(MINI_CRM, ['src/ts/deal.ts']).some((p) => p.id === 'sqlalchemy-django' || p.id === 'efcore'), false);
    } finally {
      closeAllStores();
      invalidateSyncCache();
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });

  it('syncs uncommitted Python edits in < 100 ms on a temp copy of polyglot-lib', async () => {
    const tmpRepo = makeTempDir('besra-g5-sync-');
    const tmpData = makeTempDir('besra-g5-sync-data-');
    const env = { ...process.env, BESRA_DATA_DIR: tmpData };
    try {
      fs.cpSync(POLYGLOT_LIB, tmpRepo, { recursive: true });
      await ensureRepoSynced(tmpRepo, { env });

      const targetFile = path.join(tmpRepo, 'py', 'pkg', 'types_only.py');
      const orig = fs.readFileSync(targetFile, 'utf8');
      fs.writeFileSync(targetFile, `${orig}\ndef format_tag(name: str) -> str:\n    return name.strip().lower()\n`, 'utf8');
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(targetFile, future, future);

      const syncRes = await ensureRepoSynced(tmpRepo, { env });
      assert.ok(syncRes.reparsed >= 1);
      assert.ok(syncRes.durationMs < 100, `lazy sync took ${syncRes.durationMs} ms (>= 100 ms)`);
    } finally {
      closeAllStores();
      invalidateSyncCache();
      fs.rmSync(tmpRepo, { recursive: true, force: true });
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });

  it('detects and extracts SQLAlchemy/Django and EF Core entities when present', () => {
    const pyDir = makeTempDir('besra-g5-pyorm-');
    const csDir = makeTempDir('besra-g5-ef-');
    try {
      const pySrc = [
        'from sqlalchemy import Column, Integer, String, ForeignKey',
        'from sqlalchemy.orm import DeclarativeBase',
        'class Base(DeclarativeBase): pass',
        'class Order(Base):',
        '    __tablename__ = "orders"',
        '    id = Column(Integer, primary_key=True)',
        '    customer_id = Column(Integer, ForeignKey("customers.id"), nullable=False)',
        '    title = Column(String, nullable=True)',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(pyDir, 'models.py'), pySrc, 'utf8');
      assert.equal(sqlalchemyDjangoProvider.detect(pyDir, ['models.py']), true);
      const pyOut = extractPythonOrmEntities('models.py', pySrc);
      assert.equal(pyOut.entities.length, 1);
      assert.equal(pyOut.entities[0]!.normName, 'order');
      assert.equal(pyOut.entityRelations.length, 1);
      assert.equal(pyOut.entityRelations[0]!.toNorm, 'customer');

      const csSrc = [
        'using Microsoft.EntityFrameworkCore;',
        'using System.ComponentModel.DataAnnotations.Schema;',
        'public class AppDbContext : DbContext {',
        '    public DbSet<Invoice> Invoices { get; set; }',
        '}',
        '[Table("invoices")]',
        'public class Invoice {',
        '    public int Id { get; set; }',
        '    [ForeignKey("Customer")]',
        '    public int CustomerId { get; set; }',
        '    public string? Notes { get; set; }',
        '}',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(csDir, 'AppDbContext.cs'), csSrc, 'utf8');
      assert.equal(efCoreProvider.detect(csDir, ['AppDbContext.cs']), true);
      const csOut = extractEfCoreEntities('AppDbContext.cs', csSrc);
      assert.equal(csOut.entities.length, 1);
      assert.equal(csOut.entities[0]!.normName, 'invoice');
      assert.equal(csOut.entities[0]!.fields.length, 3);
      assert.equal(csOut.entityRelations.length, 1);
    } finally {
      fs.rmSync(pyDir, { recursive: true, force: true });
      fs.rmSync(csDir, { recursive: true, force: true });
    }
  });

  it('catches type_duplicate on Python, Go, Rust, and C# DTOs/structs without colliding on polyglot-lib', async () => {
    const tmpRepo = makeTempDir('besra-g5-dup-');
    const tmpData = makeTempDir('besra-g5-dup-data-');
    const env = { ...process.env, BESRA_DATA_DIR: tmpData };
    try {
      fs.writeFileSync(
        path.join(tmpRepo, 'models.py'),
        [
          'from dataclasses import dataclass',
          '@dataclass',
          'class PyOrderA:',
          '    order_id: int',
          '    total: float',
          '    currency: str',
          '',
          '@dataclass',
          'class PyOrderB:',
          '    order_id: int',
          '    total: float',
          '    currency: str',
          '',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRepo, 'types.go'),
        [
          'package sample',
          'type GoItemA struct {',
          '    ID int',
          '    Title string',
          '    Price float64',
          '}',
          'type GoItemB struct {',
          '    ID int',
          '    Title string',
          '    Price float64',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRepo, 'types.rs'),
        [
          'pub struct RsCardA {',
          '    pub id: u64,',
          '    pub label: String,',
          '    pub score: f64,',
          '}',
          'pub struct RsCardB {',
          '    pub id: u64,',
          '    pub label: String,',
          '    pub score: f64,',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpRepo, 'Types.cs'),
        [
          'namespace Sample;',
          'public record CsEntryA(int Id, string Name, decimal Amount);',
          'public record CsEntryB(int Id, string Name, decimal Amount);',
          '',
        ].join('\n'),
        'utf8',
      );

      const check = await runArchCheck(tmpRepo, { scope: 'all', env });
      const dups = check.findings.filter((f) => f.rule === 'type_duplicate');
      assert.ok(dups.some((f) => f.file === 'models.py' && f.message.includes('PyOrderB')), 'missing Python type_duplicate');
      assert.ok(dups.some((f) => f.file === 'types.go' && f.message.includes('GoItemB')), 'missing Go type_duplicate');
      assert.ok(dups.some((f) => f.file === 'types.rs' && f.message.includes('RsCardB')), 'missing Rust type_duplicate');
      assert.ok(dups.some((f) => f.file === 'Types.cs' && f.message.includes('CsEntryB')), 'missing C# type_duplicate');

      // Ensure non-DB silence remains strict even when DTO entities are present.
      const compact = await runArchMapTool({ mode: 'compact', cwd: tmpRepo }, { env });
      assert.equal(/Entities:/i.test(compact.text), false);
      assert.equal(/\b\d+ entities\b/i.test(compact.text), false);
      const ent = await runArchMapTool({ mode: 'entity', target: 'GoItemA', cwd: tmpRepo }, { env });
      assert.equal(ent.text.trim().split(/\r?\n/).length, 2);
      assert.ok(ent.text.includes('area') && ent.text.includes('flow'));
    } finally {
      closeAllStores();
      invalidateSyncCache();
      fs.rmSync(tmpRepo, { recursive: true, force: true });
      fs.rmSync(tmpData, { recursive: true, force: true });
    }
  });
});

describe('Gate 5C — Cross-OS Paths, Rust Kernel Fallback, Multi-Host Init & Installers', () => {
  it('resolves getDataDir() accurately across win32, darwin, and linux', () => {
    assert.equal(
      getDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }, 'C:\\Users\\dev'),
      'C:\\Users\\dev\\AppData\\Local\\besra',
    );
    assert.equal(
      getDataDir('win32', {}, 'C:\\Users\\dev'),
      'C:\\Users\\dev\\AppData\\Local\\besra',
    );
    assert.equal(
      getDataDir('darwin', {}, '/Users/dev'),
      '/Users/dev/Library/Application Support/besra',
    );
    assert.equal(
      getDataDir('linux', { XDG_DATA_HOME: '/custom/xdg' }, '/home/dev'),
      '/custom/xdg/besra',
    );
    assert.equal(
      getDataDir('linux', {}, '/home/dev'),
      '/home/dev/.local/share/besra',
    );
  });

  it('prioritizes Besra native kernel prebuilds/release cache in rust-kernel and degrades cleanly when unavailable', async () => {
    const winPaths = candidateKernelPaths({ BESRA_DATA_DIR: 'C:\\Users\\dev\\AppData\\Local\\besra' }, 'win32', 'x64');
    assert.ok(winPaths[0]!.includes('native') && winPaths[0]!.includes('besra-kernel.node'));
    assert.ok(winPaths.some((p) => p.includes('AppData\\Local\\besra\\kernel\\win32-x64\\besra-kernel.node')));
    assert.equal(winPaths.some((p) => p.includes('spannercg-local-win')), false);

    const macPaths = candidateKernelPaths({ BESRA_DATA_DIR: '/Users/dev/Library/Application Support/besra' }, 'darwin', 'arm64');
    assert.ok(macPaths[0]!.includes('darwin-arm64'));
    assert.ok(macPaths.some((p) => p.endsWith('/kernel/darwin-arm64/besra-kernel.node')));

    resetRustKernelCache();
    const missingEnv = {
      ...process.env,
      BESRA_DATA_DIR: makeTempDir('besra-g5-doc-'),
      BESRA_KERNEL_PATH: path.join(os.tmpdir(), 'does-not-exist-besra-kernel.node'),
    };
    const probe = probeRustKernel(missingEnv);
    assert.equal(probe.available, false);

    const doc = await runBesraDoctor({ cwd: POLYGLOT_LIB, env: missingEnv });
    assert.equal(doc.ok, true);
    assert.ok(doc.lines.some((l) => l.includes('rust_kernel: off (unavailable; using WASM)')));
    resetRustKernelCache();
  });

  it('scaffolds antigravity, claude, cursor, and codex configs with fenced rule merging', async () => {
    const repo = makeTempDir('besra-g5-init-');
    const home = makeTempDir('besra-g5-home-');
    const env = { ...process.env, BESRA_HOME_OVERRIDE: home, BESRA_DATA_DIR: makeTempDir('besra-g5-init-data-') };
    try {
      fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# My Existing Rules\nKeep this.\n', 'utf8');
      fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Existing Claude Rules\nStay intact.\n', 'utf8');
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
      const gitCfgPath = path.join(repo, '.git', 'config');
      const origGitCfg = '[core]\n\trepositoryformatversion = 0\n';
      fs.writeFileSync(gitCfgPath, origGitCfg, 'utf8');

      const res = await runBesraInit(repo, { client: 'all', skipIndex: true, env });
      assert.deepEqual(res.clients, ['antigravity', 'claude', 'cursor', 'codex']);

      const agentsMd = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
      assert.ok(agentsMd.includes('# My Existing Rules'));
      assert.ok(agentsMd.includes('<!-- besra:start -->') && agentsMd.includes('<!-- besra:end -->'));

      const claudeMd = fs.readFileSync(path.join(repo, 'CLAUDE.md'), 'utf8');
      assert.equal(claudeMd, '# Existing Claude Rules\nStay intact.\n');

      const agyCfg = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'plugins', 'besra', 'mcp_config.json'), 'utf8'));
      assert.equal(agyCfg.mcpServers.besra.command, 'node');
      assert.ok(agyCfg.mcpServers.besra.args.includes('--no-warnings=ExperimentalWarning'));

      const claudePluginDir = path.join(home, '.claude', 'skills', 'besra');
      assert.equal(JSON.parse(fs.readFileSync(path.join(claudePluginDir, '.claude-plugin', 'plugin.json'), 'utf8')).name, 'besra');
      const claudeMcp = JSON.parse(fs.readFileSync(path.join(claudePluginDir, '.mcp.json'), 'utf8'));
      assert.equal(claudeMcp.mcpServers.besra.command, 'node');
      assert.ok(fs.existsSync(path.join(claudePluginDir, 'hooks', 'hooks.json')));
      assert.ok(fs.existsSync(path.join(claudePluginDir, 'skills', 'besra', 'SKILL.md')));

      const cursorPluginDir = path.join(home, '.cursor', 'plugins', 'local', 'besra');
      assert.equal(JSON.parse(fs.readFileSync(path.join(cursorPluginDir, '.cursor-plugin', 'plugin.json'), 'utf8')).name, 'besra');
      const cursorMcp = JSON.parse(fs.readFileSync(path.join(cursorPluginDir, 'mcp.json'), 'utf8'));
      assert.equal(cursorMcp.mcpServers.besra.command, 'node');
      assert.ok(fs.readFileSync(path.join(cursorPluginDir, 'rules', 'besra.mdc'), 'utf8').includes('alwaysApply: true'));

      const codexToml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
      assert.ok(codexToml.includes('[mcp_servers.besra]'));

      // Never mutate .git/config
      assert.equal(fs.readFileSync(gitCfgPath, 'utf8'), origGitCfg);

      // Second run is idempotent (no duplicate fenced blocks)
      await runBesraInit(repo, { client: 'all', skipIndex: true, env });
      const agentsAgain = fs.readFileSync(path.join(repo, 'AGENTS.md'), 'utf8');
      assert.equal(agentsAgain.match(/<!-- besra:start -->/g)?.length, 1);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
      if (env.BESRA_DATA_DIR) fs.rmSync(env.BESRA_DATA_DIR, { recursive: true, force: true });
    }
  });

  it('supports Claude Code JSONL in besra bench and diagnoses unsupported formats cleanly', async () => {
    const dir = makeTempDir('besra-g5-bench-');
    try {
      const claudeFile = path.join(dir, 'claude.jsonl');
      const lines = [
        { type: 'user', sessionId: 's1', message: { role: 'user', content: 'check deals' } },
        {
          type: 'assistant',
          sessionId: 's1',
          message: {
            usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 800, cache_creation_input_tokens: 100 },
            content: [{ type: 'tool_use', name: 'mcp__besra__arch_map' }],
          },
        },
      ];
      fs.writeFileSync(claudeFile, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

      const ok = await runBesraBench([claudeFile, '--json']);
      assert.equal(ok.exitCode, 0);
      const parsed = JSON.parse(ok.text) as { format: string; turns: number; toolCalls: number; inputTokens: number };
      assert.equal(parsed.format, 'claude-code-jsonl');
      assert.equal(parsed.turns, 1);
      assert.equal(parsed.toolCalls, 1);
      assert.equal(parsed.inputTokens, 1200);

      const badFile = path.join(dir, 'garbage.txt');
      fs.writeFileSync(badFile, 'not json at all\n', 'utf8');
      const bad = await runBesraBench([badFile]);
      assert.equal(bad.exitCode, 1);
      assert.ok(bad.text.toLowerCase().includes('unsupported'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates install.sh (LF), install.ps1 (ASCII, BOM-free, AST clean), and resident budgets', async () => {
    const shBuf = fs.readFileSync(path.join(REPO_ROOT, 'install.sh'));
    assert.equal(shBuf.includes(0x0d), false, 'install.sh must use LF-only line endings');
    const shText = shBuf.toString('utf8');
    assert.equal(shText.includes('/rktchip/besra/main/'), false, 'install.sh must not reference /main/');
    assert.ok(shText.includes('/rktchip/besra/master/'), 'install.sh must reference /master/');
    for (const token of [
      '--recurse-submodules',
      '--readonly',
      '--agents',
      '--client',
      '--local-llm',
      '--force-rebuild',
      'doctor',
      '--no-warnings=ExperimentalWarning',
    ]) {
      assert.ok(shText.includes(token), `install.sh missing ${token}`);
    }
    const bashCandidates = process.platform === 'win32'
      ? (() => {
          try {
            const found = execFileSync('where.exe', ['bash'], { encoding: 'utf8', windowsHide: true })
              .split(/\r?\n/)
              .map((s) => s.trim())
              .filter((s) => s && !/windowsapps[\\/]bash\.exe$/i.test(s) && !/system32[\\/]bash\.exe$/i.test(s));
            return found;
          } catch {
            return [];
          }
        })()
      : ['bash'];
    if (bashCandidates.length > 0) {
      const shPath = path.join(REPO_ROOT, 'install.sh');
      try {
        execFileSync(bashCandidates[0]!, ['-n', shPath], { encoding: 'utf8', windowsHide: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw err;
      }
    }

    const psBuf = fs.readFileSync(path.join(REPO_ROOT, 'install.ps1'));
    assert.equal(psBuf[0] === 0xef && psBuf[1] === 0xbb && psBuf[2] === 0xbf, false, 'install.ps1 must be BOM-free');
    for (const byte of psBuf) {
      assert.ok(byte < 0x80, `install.ps1 has non-ASCII byte 0x${byte.toString(16)}`);
    }
    const psText = psBuf.toString('ascii');
    assert.equal(psText.includes('/rktchip/besra/main/'), false, 'install.ps1 must not reference /main/');
    assert.ok(psText.includes('/rktchip/besra/master/'), 'install.ps1 must reference /master/');
    assert.ok(psText.includes('besra\\app'), 'install.ps1 must install under besra\\app to avoid getDataDir() collision');
    for (const token of [
      'npm.cmd',
      '$Agents',
      '$Client',
      '$ReadOnly',
      '$LocalLlm',
      '$FastKernel',
      '$Profile',
      '$RepoPath',
      '$ForceRebuild',
      'antigravity',
      'claude',
      'cursor',
      'codex',
      'windsurf',
      'gemini-cli',
      'opencode',
      'continue',
      'kiro',
      'cline',
    ]) {
      assert.ok(psText.includes(token), `install.ps1 missing ${token}`);
    }
    const parseOut = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `$errs=$null; [System.Management.Automation.Language.Parser]::ParseFile('${path.join(REPO_ROOT, 'install.ps1').replaceAll("'", "''")}', [ref]$null, [ref]$errs) | Out-Null; if ($errs.Count -gt 0) { $errs | ForEach-Object { $_.Message }; exit 1 }`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(parseOut.trim(), '');

    // Verify 5-tool / 4-readonly surface & resident token budget <= 2,800 + empty stderr.
    const fullTools = getBesraToolDefinitions({ readOnly: false });
    const roTools = getBesraToolDefinitions({ readOnly: true });
    assert.equal(fullTools.length, 5);
    assert.equal(roTools.length, 4);
    const tpl = loadAgentsTemplate();
    assert.ok(utf8Bytes(tpl) <= 2200, `AGENTS.template.md too large: ${utf8Bytes(tpl)} B`);
    const snap = buildSessionStartSnapshot(POLYGLOT_LIB);
    const residentTokens = estimateTokens(JSON.stringify(fullTools)) + estimateTokens(tpl) + estimateTokens(snap);
    assert.ok(residentTokens <= 2800, `residentTokens ${residentTokens} > 2800`);

    // Spawn MCP stdio server briefly and confirm empty stderr.
    const child = spawn(
      process.execPath,
      ['--no-warnings=ExperimentalWarning', path.join(REPO_ROOT, 'dist', 'bin', 'besra.js'), 'serve', '--cwd', POLYGLOT_LIB],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'gate5', version: '1' } } }) + '\n');
    await new Promise<void>((resolve) => {
      child.stdout.once('data', () => resolve());
    });
    child.stdin.end();
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
    assert.equal(stderr, '', `expected empty MCP stderr, got: ${stderr}`);
  });
});
