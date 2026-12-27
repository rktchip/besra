import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BesraStore } from '../adapters/sqlite-store.js';
import { isSecretEnvFile } from './paths.js';

export interface CoChangedFile {
  relPath: string;
  count: number;
  score: number;
}

interface CoChangeCache {
  head: string;
  pairs: Record<string, Array<[string, number, number]>>;
}

const SKIP_BASENAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Cargo.lock',
  'uv.lock',
  'poetry.lock',
  'composer.lock',
  'go.sum',
  'tsconfig.tsbuildinfo',
]);

export function resolveGitDir(repoRoot: string): { gitDir: string; commonDir: string } | null {
  try {
    const gitEntry = path.join(repoRoot, '.git');
    let st: fs.Stats;
    try {
      st = fs.statSync(gitEntry);
    } catch {
      return null;
    }
    if (st.isDirectory()) return { gitDir: gitEntry, commonDir: gitEntry };
    if (!st.isFile()) return null;
    const raw = fs.readFileSync(gitEntry, 'utf8');
    const m = /^gitdir:\s*(.+)$/mi.exec(raw);
    if (!m?.[1]) return null;
    const gitDir = path.resolve(repoRoot, m[1].trim());
    let commonDir = gitDir;
    const commonFile = path.join(gitDir, 'commondir');
    if (fs.existsSync(commonFile)) {
      const relCommon = fs.readFileSync(commonFile, 'utf8').trim();
      if (relCommon) commonDir = path.resolve(gitDir, relCommon);
    }
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

export function readGitHeadShaFast(repoRoot: string): string | null {
  try {
    const dirs = resolveGitDir(repoRoot);
    if (!dirs) return null;
    const headPath = path.join(dirs.gitDir, 'HEAD');
    if (!fs.existsSync(headPath)) return null;
    const raw = fs.readFileSync(headPath, 'utf8').trim();
    if (!raw.startsWith('ref:')) return raw;
    const ref = raw.slice(4).trim();
    for (const base of [dirs.gitDir, dirs.commonDir]) {
      const refPath = path.join(base, ref);
      if (fs.existsSync(refPath)) return fs.readFileSync(refPath, 'utf8').trim();
    }
    const packedPath = path.join(dirs.commonDir, 'packed-refs');
    if (fs.existsSync(packedPath)) {
      const packed = fs.readFileSync(packedPath, 'utf8');
      for (const line of packed.split(/\r?\n/)) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && parts[1] === ref) return parts[0]!;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function shouldSkipPath(rel: string): boolean {
  if (!rel || rel.startsWith('.besra/') || rel.startsWith('.git/')) return true;
  if (isSecretEnvFile(rel)) return true;
  if (SKIP_BASENAMES.has(path.posix.basename(rel))) return true;
  return false;
}

function buildCoChangeCache(repoRoot: string, head: string): CoChangeCache {
  const empty: CoChangeCache = { head, pairs: {} };
  let raw = '';
  try {
    raw = execFileSync('git', ['-C', repoRoot, 'log', '-n', '120', '--name-only', '--pretty=format:---'], {
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return empty;
  }

  const fileFreq = new Map<string, number>();
  const pairCounts = new Map<string, Map<string, number>>();
  const commits = raw.split(/^---$/m);
  for (const chunk of commits) {
    const uniq = new Set<string>();
    for (const line of chunk.split(/\r?\n/)) {
      const rel = line.trim().replaceAll('\\', '/');
      if (!rel || shouldSkipPath(rel)) continue;
      uniq.add(rel);
    }
    if (uniq.size < 2 || uniq.size > 20) continue;
    const files = [...uniq];
    for (const f of files) {
      fileFreq.set(f, (fileFreq.get(f) ?? 0) + 1);
    }
    for (let i = 0; i < files.length; i++) {
      const a = files[i]!;
      for (let j = i + 1; j < files.length; j++) {
        const b = files[j]!;
        let mapA = pairCounts.get(a);
        if (!mapA) {
          mapA = new Map();
          pairCounts.set(a, mapA);
        }
        mapA.set(b, (mapA.get(b) ?? 0) + 1);
        let mapB = pairCounts.get(b);
        if (!mapB) {
          mapB = new Map();
          pairCounts.set(b, mapB);
        }
        mapB.set(a, (mapB.get(a) ?? 0) + 1);
      }
    }
  }

  const pairs: Record<string, Array<[string, number, number]>> = {};
  for (const [file, neighbors] of pairCounts.entries()) {
    const freqA = fileFreq.get(file) ?? 1;
    const ranked: Array<[string, number, number]> = [];
    for (const [other, count] of neighbors.entries()) {
      if (count < 2) continue;
      const freqB = fileFreq.get(other) ?? 1;
      const denom = freqA + freqB - count;
      const jaccard = denom > 0 ? Math.round((count / denom) * 1000) / 1000 : 0;
      ranked.push([other, count, jaccard]);
    }
    if (ranked.length === 0) continue;
    ranked.sort((x, y) => y[1] - x[1] || y[2] - x[2] || x[0].localeCompare(y[0]));
    pairs[file] = ranked.slice(0, 6);
  }
  return { head, pairs };
}

export function queryCoChangedFiles(
  store: BesraStore,
  repoRoot: string,
  relPath: string,
  limit = 4,
): CoChangedFile[] {
  const head = readGitHeadShaFast(repoRoot);
  if (!head) return [];
  const norm = relPath.replaceAll('\\', '/');
  let cache: CoChangeCache | null = null;
  try {
    const raw = store.getMeta('cochange_cache_json');
    if (raw) {
      const parsed = JSON.parse(raw) as CoChangeCache;
      if (parsed && parsed.head === head && parsed.pairs && typeof parsed.pairs === 'object') {
        cache = parsed;
      }
    }
  } catch {
    cache = null;
  }

  if (!cache) {
    cache = buildCoChangeCache(repoRoot, head);
    try {
      store.setMeta('cochange_cache_json', JSON.stringify(cache));
    } catch {
      // ignore read-only store
    }
  }

  const hits = cache.pairs[norm];
  if (!hits || hits.length === 0) return [];
  return hits.slice(0, limit).map(([p, count, score]) => ({ relPath: p, count, score }));
}
