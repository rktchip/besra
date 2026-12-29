import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { probeRustKernel } from '../adapters/rust-kernel.js';
import { closeStore } from '../adapters/sqlite-store.js';
import { loadBesraConfig, resolveEffectiveFastKernel } from '../core/config.js';
import { getBesraDataDir, getRepoDbPath, normalizeRepoRoot, walkRepoSourceFiles } from '../core/paths.js';
import { ensureRepoSynced, INDEX_SCHEMA_VERSION, invalidateSyncCache, type SyncProgressEvent } from '../core/sync.js';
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

const REPO_MARKERS = [
  '.git',
  'package.json',
  'pyproject.toml',
  'setup.py',
  'Cargo.toml',
  'go.mod',
  'composer.json',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  '.besra.json',
];

function looksLikeSingleRepo(repoRoot: string): boolean {
  return REPO_MARKERS.some((m) => fs.existsSync(path.join(repoRoot, m)));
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
  forceIndex?: boolean;
  prune?: boolean;
  pruneDryRun?: boolean;
  onLine?: (line: string) => void;
  onProgress?: (event: SyncProgressEvent) => void;
}): Promise<DoctorReport> {
  const env = opts?.env ?? process.env;
  const repoRoot = normalizeRepoRoot(opts?.cwd ?? process.cwd());
  const cfg = loadBesraConfig(repoRoot);
  const fastKernelEnabled = resolveEffectiveFastKernel(opts?.fastKernel, repoRoot, env);
  const lines: string[] = [];
  const emit = (line: string): void => {
    lines.push(line);
    opts?.onLine?.(line);
  };
  let ok = true;

  // 1. Node version >= 22.18.0
  const nodeVer = process.versions.node;
  const nodeOk = compareSemver(nodeVer, '22.18.0');
  if (!nodeOk) ok = false;
  emit(`node: v${nodeVer} ${nodeOk ? 'OK' : '(FAIL: requires >= 22.18.0)'}`);

  // 2. node:sqlite WAL + FTS5
  let sqliteTmp = '';
  try {
    sqliteTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besra-doc-sql-'));
    const db = new DatabaseSync(path.join(sqliteTmp, 'probe.db'));
    db.exec('PRAGMA journal_mode = WAL;');
    const sqliteVer = (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
    db.exec('CREATE VIRTUAL TABLE t USING fts5(x);');
    db.close();
    emit(`node:sqlite: ${sqliteVer} (WAL + FTS5 OK)`);
  } catch (err) {
    ok = false;
    emit(`node:sqlite: FAIL (${err instanceof Error ? err.message : String(err)})`);
  } finally {
    if (sqliteTmp) fs.rmSync(sqliteTmp, { recursive: true, force: true });
  }

  // 3. Pinned WASM grammars (ABI 13-15)
  try {
    const grammars = await verifyAllWasmGrammars();
    for (const g of grammars) {
      emit(`wasm[${g.id}]: ABI ${g.abiVersion} (${Math.round(g.byteLength / 1024)} KB) OK`);
    }
  } catch (err) {
    ok = false;
    emit(`wasm: FAIL (${err instanceof Error ? err.message : String(err)})`);
  }

  // 4. git & optional ripgrep
  try {
    const gv = execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
    emit(`git: ${gv} OK`);
  } catch {
    ok = false;
    emit('git: MISSING');
  }
  try {
    const rv = execFileSync('rg', ['--version'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0] ?? '';
    emit(`rg: ${rv} OK`);
  } catch {
    emit('rg: not found (optional — Node fallback available)');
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
    emit(`data_dir: ${dataDir} (writable OK)`);
  } catch (err) {
    ok = false;
    emit(`data_dir: ${dataDir} FAIL (${err instanceof Error ? err.message : String(err)})`);
  } finally {
    try {
      fs.rmSync(probe, { force: true });
    } catch {
      // ignore cleanup error
    }
  }

  // 6. Optional Rust fast kernel probe
  const kernel = probeRustKernel(env);
  const batchTag = kernel.batchSupported ? ', batch=rayon' : '';
  const kernelState = fastKernelEnabled
    ? kernel.available
      ? `enabled (v${kernel.kernelVersion} ABI ${kernel.abiVersion}${batchTag}: ${kernel.path})`
      : `enabled (unavailable -> WASM fallback: ${kernel.reason ?? 'missing'})`
    : kernel.available
      ? `off (default; optional prebuilt ready: ${kernel.path})`
      : `off (unavailable; using WASM)`;
  emit(`rust_kernel: ${kernelState}`);
  try {
    const existingDbPath = getRepoDbPath(repoRoot, env);
    if (fs.existsSync(existingDbPath)) {
      const dbMb = (fs.statSync(existingDbPath).size / 1048576).toFixed(2);
      const roDb = new DatabaseSync(existingDbPath, { open: true, readOnly: true });
      try {
        const edgeCnt = (roDb.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n?: number } | undefined)?.n ?? 0;
        emit(`index_db: ${dbMb} MB | edges=${edgeCnt}`);
      } finally {
        roDb.close();
      }
    }
  } catch {
    // ignore missing or locked existing index
  }

  // 6b. Version/plugin & fleet DB health (read-only)
  try {
    let curVer = 'unknown';
    try {
      const pkgPath = path.resolve(import.meta.dirname, '..', '..', '..', 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
      if (pkg.version) curVer = pkg.version;
    } catch {
      // ignore missing package.json
    }
    let agyPart = '';
    const agyPluginPath = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'besra', 'plugin.json');
    if (fs.existsSync(agyPluginPath)) {
      try {
        const pj = JSON.parse(fs.readFileSync(agyPluginPath, 'utf8')) as { version?: string };
        const pver = pj.version ?? 'unknown';
        agyPart = ` | agy-plugin: v${pver} (${pver === curVer ? 'OK' : 'MISMATCH -> run besra upgrade'})`;
      } catch {
        agyPart = ' | agy-plugin: unreadable';
      }
    }
    const legacyPart = fs.existsSync(path.join(repoRoot, '.spannercg')) ? ' | legacy .spannercg present' : '';
    emit(`version: besra v${curVer}${agyPart}${legacyPart}`);
  } catch {
    // ignore version probe errors
  }

  try {
    const dbsDir = path.join(dataDir, 'repos');
    if (fs.existsSync(dbsDir)) {
      const expectedKernelSig = kernel.available ? `r:besra-kernel@${kernel.kernelVersion ?? '0.2.0'}` : 'w:wasm@0.1.0';
      const entries = fs.readdirSync(dbsDir);
      const dbFiles = entries.filter((f) => f.endsWith('.db'));
      let staleCount = 0;
      let strandedWals = 0;
      let liveCount = 0;
      const orphans: Array<{ dbFile: string; bytes: number }> = [];
      for (const f of entries) {
        if (f.endsWith('.db-wal')) {
          try {
            if (fs.statSync(path.join(dbsDir, f)).size > 512 * 1024) strandedWals++;
          } catch {
            // ignore vanished wal
          }
        }
      }
      for (const f of dbFiles) {
        const full = path.join(dbsDir, f);
        try {
          let repoRootMeta: string | null = null;
          let schemaMeta: string | null = null;
          let kernelMeta: string | null = null;
          const roDb = new DatabaseSync(full, { open: true, readOnly: true });
          try {
            const rows = roDb
              .prepare("SELECT key, value FROM meta WHERE key IN ('kernel_signature', 'repo_root', 'index_schema_version')")
              .all() as Array<{ key: string; value: string }>;
            for (const r of rows) {
              if (r.key === 'kernel_signature') kernelMeta = r.value;
              else if (r.key === 'repo_root') repoRootMeta = r.value;
              else if (r.key === 'index_schema_version') schemaMeta = r.value;
            }
          } finally {
            roDb.close();
          }
          if (kernelMeta && kernelMeta !== expectedKernelSig) staleCount++;
          const isOrphan =
            (repoRootMeta !== null && !fs.existsSync(repoRootMeta)) ||
            (repoRootMeta === null && schemaMeta !== INDEX_SCHEMA_VERSION);
          if (isOrphan) {
            let bytes = 0;
            for (const ext of ['', '-wal', '-shm']) {
              const p = full + ext;
              try {
                if (fs.existsSync(p)) bytes += fs.statSync(p).size;
              } catch {
                // ignore
              }
            }
            orphans.push({ dbFile: full, bytes });
          } else {
            liveCount++;
          }
        } catch {
          // ignore locked/corrupt db during concurrent scan
        }
      }
      if (dbFiles.length > 0) {
        const staleHint = staleCount > 0 && orphans.length === 0 ? ' -> run besra sync --force' : '';
        const orphanPart =
          orphans.length > 0
            ? ` | ${orphans.length} orphan(s) -> run besra doctor --prune`
            : ' | 0 orphan(s)';
        emit(`fleet: ${dbFiles.length} indexed repo(s) | ${staleCount} stale kernel(s) | ${strandedWals} stranded WAL(s)${orphanPart}${staleHint}`);
      }
      if (opts?.prune || opts?.pruneDryRun) {
        const dry = Boolean(opts.pruneDryRun);
        let removed = 0;
        let freedBytes = 0;
        for (const o of orphans) {
          if (dry) {
            removed++;
            freedBytes += o.bytes;
          } else {
            let okRm = true;
            for (const ext of ['', '-wal', '-shm']) {
              const p = o.dbFile + ext;
              try {
                if (fs.existsSync(p)) fs.unlinkSync(p);
              } catch {
                okRm = false;
              }
            }
            if (okRm) {
              removed++;
              freedBytes += o.bytes;
            }
          }
        }
        const mb = (freedBytes / 1048576).toFixed(1);
        emit(`prune: ${dry ? '[dry-run] would remove' : 'removed'} ${removed} orphan DB(s) (${mb} MB; ${liveCount} live repo(s) kept)`);
      }
    }
  } catch {
    // ignore fleet scan errors
  }

  // 7. Active EntityProviders & real cold-index / lazy-sync timings on target repo
  const isRepo = looksLikeSingleRepo(repoRoot);
  if (!isRepo && !opts?.forceIndex) {
    emit(`repo: ${repoRoot} (not a single repo — skipped scan; cd into a repo or pass --index)`);
    emit('timings: skipped (not a single repo)');
    return { ok, lines, coldIndexMs: 0, lazySyncMs: 0, fastKernelEnabled, fastKernelAvailable: kernel.available };
  }

  const relFiles = walkRepoSourceFiles(repoRoot, cfg.ignore);
  const providers = detectActiveProviders(repoRoot, relFiles).map((p) => p.id);
  emit(`repo: ${repoRoot} (${relFiles.length} src files | providers: ${providers.join(', ') || 'none'})`);

  let coldIndexMs = 0;
  let lazySyncMs = 0;
  if (relFiles.length > 5000 && !opts?.forceIndex) {
    emit(`timings: skipped (${relFiles.length} files > 5000 limit; pass --index to benchmark cold index)`);
    return { ok, lines, coldIndexMs, lazySyncMs, fastKernelEnabled, fastKernelAvailable: kernel.available };
  }

  const benchDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'besra-doc-bench-'));
  const benchEnv = { ...env, BESRA_DATA_DIR: benchDataDir };
  try {
    const cold = await ensureRepoSynced(repoRoot, {
      env: benchEnv,
      fastKernel: fastKernelEnabled,
      onProgress: opts?.onProgress,
    });
    coldIndexMs = cold.durationMs;
    const warm = await ensureRepoSynced(repoRoot, { env: benchEnv, fastKernel: fastKernelEnabled });
    lazySyncMs = warm.durationMs;
    emit(`timings: cold_index=${coldIndexMs} ms (${cold.indexed} files) | lazy_sync=${lazySyncMs} ms`);
  } catch (err) {
    emit(`timings: skipped (${err instanceof Error ? err.message : String(err)})`);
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
