// DB-lock resolution for interactive CLI runs (init/sync).
//
// When a cold rebuild hits a write lock another process holds (SQLITE_BUSY after
// busy_timeout), we surface who holds the database and let the user force-kill,
// retry, or abort. Holder enumeration is best-effort via Sysinternals handle64.exe
// (filtered by the DB filename, which is robust to NT-vs-DOS path rendering); when
// handle64.exe is absent we degrade to retry/abort with a hint.
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';

export interface DbLockHolder {
  pid: number;
  name: string;
}

/** True for SQLite "database is locked" (SQLITE_BUSY, errcode 5) surfaced by node:sqlite. */
export function isDbLockedError(e: unknown): boolean {
  const err = e as { code?: string; errcode?: number; message?: string } | null;
  if (!err) return false;
  if (err.code === 'ERR_SQLITE_ERROR' && err.errcode === 5) return true;
  return /database is locked/i.test(err.message ?? '');
}

/**
 * List processes holding `dbPath` open, via Sysinternals handle64.exe.
 * Returns [] if handle64.exe runs but finds no holders, and null if it is
 * unavailable/failed (caller degrades to retry/abort + hint).
 */
export function listDbLockHolders(dbPath: string): DbLockHolder[] | null {
  const fileName = path.basename(dbPath);
  try {
    const out = execFileSync('handle64.exe', ['-accepteula', '-nobanner', fileName], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const holders: DbLockHolder[] = [];
    const seen = new Set<number>();
    for (const line of out.split(/\r?\n/)) {
      // e.g. "node.exe  pid: 12345  type: File  8AB: C:\...\1902bebd....db"
      const m = line.match(/^\s*(\S+)\s+pid:\s*(\d+)\s+type:\s*File\b/i);
      if (!m) continue;
      const pid = Number(m[2]);
      if (!Number.isFinite(pid) || seen.has(pid)) continue;
      seen.add(pid);
      holders.push({ pid, name: m[1]! });
    }
    return holders;
  } catch {
    return null; // handle64.exe not on PATH / failed / timed out
  }
}

function killHolders(holders: DbLockHolder[]): void {
  for (const h of holders) {
    try {
      execFileSync('taskkill.exe', ['/PID', String(h.pid), '/F', '/T'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      /* process may have already exited */
    }
  }
}

/**
 * Interactive resolution. Returns 'proceed' (re-run the operation) or 'abort'.
 * In non-interactive contexts it always aborts with guidance.
 */
export async function resolveDbLockInteractive(
  dbPath: string,
  holders: DbLockHolder[] | null,
): Promise<'proceed' | 'abort'> {
  const w = (s: string): void => {
    process.stderr.write(s);
  };
  w(`\n! besra: the index database is locked by another process.\n  db: ${dbPath}\n`);
  const canForceKill = Boolean(holders && holders.length);
  if (canForceKill) {
    w('  holding it:\n');
    for (const h of holders as DbLockHolder[]) w(`    PID ${h.pid}\t${h.name}\n`);
  } else if (holders === null) {
    w('  (holder list unavailable — Sysinternals handle64.exe not found; install it for force-kill auto-detection)\n');
  } else {
    w('  (handle64.exe found no active holder — the lock may have just released)\n');
  }

  if (!process.stdin.isTTY) {
    w('  non-interactive session: aborting. Close the holder (or install handle64.exe) and re-run.\n');
    return 'abort';
  }

  const prompt = canForceKill ? '[f]orce-kill holders / [r]etry / [a]bort' : '[r]etry / [a]bort';
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  let ans = '';
  try {
    ans = ((await rl.question(`  ${prompt}> `)) ?? '').trim().toLowerCase();
  } catch {
    ans = 'a';
  } finally {
    rl.close();
  }

  if (ans.startsWith('f') && canForceKill) {
    w('  force-killing holders...\n');
    killHolders(holders as DbLockHolder[]);
    // Brief synchronous settle so the OS can release the file handles before retry.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
    return 'proceed';
  }
  if (ans.startsWith('r')) return 'proceed';
  return 'abort';
}