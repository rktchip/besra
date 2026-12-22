import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { probeRustKernel } from '../adapters/rust-kernel.js';
import { closeStore } from '../adapters/sqlite-store.js';
import { loadBesraConfig } from '../core/config.js';
import { getBesraDataDir, normalizeRepoRoot, walkRepoSourceFiles } from '../core/paths.js';
import { ensureRepoSynced, invalidateSyncCache } from '../core/sync.js';
import { detectActiveProviders } from '../extractors/entities/registry.js';
import { verifyAllWasmGrammars } from '../extractors/wasm-loader.js';

export interface DoctorReport {
  ok: boolean;
  lines: string[];
  coldIndexMs: number;
  lazySyncMs: number;
  fastKernelEnabled: boolean;
  fastKernelAvailable: boolean;
}

function compareSemver(actual: string, required: string): boolean {
  const a = actual.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const b = required.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) > (b[i] ?? 0)) return true;
    if ((a[i] ?? 0) < (b[i] ?? 0)) return false;
  }
  return true;
}

export async function runBesraDoctor(opts?: {
  cwd?: string;
  fastKernel?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<DoctorReport> {
  const env = opts?.env ?? process.env;
  const repoRoot = normalizeRepoRoot(opts?.cwd ?? process.cwd());
  const cfg = loadBesraConfig(repoRoot);
  const fastKernelEnabled = Boolean(opts?.fastKernel ?? cfg.fastKernel);
  const lines: string[] = [];
  let ok = true;

  // 1. Node version >= 22.18.0
  const nodeVer = process.versions.node;
  const nodeOk = compareSemver(nodeVer, '22.18.0');
  if (!nodeOk) ok = false;
  lines.push(`node: v${nodeVer} ${nodeOk ? 'OK' : '(FAIL: requires >= 22.18.0)'}`);

  // 2. node:sqlite WAL + FTS5
  let sqliteTmp = '';
  try {
    sqliteTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besra-doc-sql-'));
    const db = new DatabaseSync(path.join(sqliteTmp, 'probe.db'));
    db.exec('PRAGMA journal_mode = WAL;');
    const sqliteVer = (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
    db.exec('CREATE VIRTUAL TABLE t USING fts5(x);');
    db.close();
    lines.push(`node:sqlite: ${sqliteVer} (WAL + FTS5 OK)`);
  } catch (err) {
    ok = false;
    lines.push(`node:sqlite: FAIL (${err instanceof Error ? err.message : String(err)})`);
  } finally {
    if (sqliteTmp) fs.rmSync(sqliteTmp, { recursive: true, force: true });
  }

  // 3. Pinned WASM grammars (ABI 13-15)
  try {
    const grammars = await verifyAllWasmGrammars();
    for (const g of grammars) {
      lines.push(`wasm[${g.id}]: ABI ${g.abiVersion} (${Math.round(g.byteLength / 1024)} KB) OK`);
    }
  } catch (err) {
    ok = false;
    lines.push(`wasm: FAIL (${err instanceof Error ? err.message : String(err)})`);
  }

  // 4. git & optional ripgrep
  try {
    const gv = execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
    lines.push(`git: ${gv} OK`);
  } catch {
    ok = false;
    lines.push('git: MISSING');
  }
  try {
    const rv = execFileSync('rg', ['--version'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0] ?? '';
    lines.push(`rg: ${rv} OK`);
  } catch {
    lines.push('rg: not found (optional — Node fallback available)');
  }

  // 5. Data dir writability (unique per-process filename avoids concurrent doctor races)
  const dataDir = getBesraDataDir(env);
  const probe = path.join(
    dataDir,
    `.doctor-write-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(probe, 'ok', 'utf8');
    lines.push(`data_dir: ${dataDir} (writable OK)`);
  } catch (err) {
    ok = false;
    lines.push(`data_dir: ${dataDir} FAIL (${err instanceof Error ? err.message : String(err)})`);
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // ignore cleanup error
    }
  }

  // 6. Optional Rust fast kernel probe
  const kernel = probeRustKernel(env);
  const kernelState = fastKernelEnabled
    ? kernel.available
      ? `enabled (v${kernel.kernelVersion} ABI ${kernel.abiVersion}: ${kernel.path})`
      : `enabled (unavailable -> WASM fallback: ${kernel.reason ?? 'missing'})`
    : kernel.available
      ? `off (default; optional prebuilt ready: ${kernel.path})`
      : `off (unavailable; using WASM)`;
  lines.push(`rust_kernel: ${kernelState}`);

  // 7. Active EntityProviders & real cold-index / lazy-sync timings on target repo
  const relFiles = walkRepoSourceFiles(repoRoot, cfg.ignore);
  const providers = detectActiveProviders(repoRoot, relFiles).map((p) => p.id);
  lines.push(`repo: ${repoRoot} (${relFiles.length} src files | providers: ${providers.join(', ') || 'none'})`);

  let coldIndexMs = 0;
  let lazySyncMs = 0;
  const benchDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besra-doc-bench-'));
  const benchEnv = { ...env, BESRA_DATA_DIR: benchDataDir };
  try {
    const cold = await ensureRepoSynced(repoRoot, { env: benchEnv, fastKernel: fastKernelEnabled });
    coldIndexMs = cold.durationMs;
    const warm = await ensureRepoSynced(repoRoot, { env: benchEnv, fastKernel: fastKernelEnabled });
    lazySyncMs = warm.durationMs;
    lines.push(`timings: cold_index=${coldIndexMs} ms (${cold.indexed} files) | lazy_sync=${lazySyncMs} ms`);
  } catch (err) {
    lines.push(`timings: skipped (${err instanceof Error ? err.message : String(err)})`);
  } finally {
    closeStore(repoRoot, benchEnv);
    invalidateSyncCache();
    fs.rmSync(benchDataDir, { recursive: true, force: true });
  }

  return {
    ok,
    lines,
    coldIndexMs,
    lazySyncMs,
    fastKernelEnabled,
    fastKernelAvailable: kernel.available,
  };
}
