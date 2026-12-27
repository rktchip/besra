import * as fs from 'node:fs';
import * as path from 'node:path';

interface ProbeCacheScope {
  root: string;
  fileCache: Map<string, boolean>;
  dirCache: Map<string, boolean>;
}

let activeScope: ProbeCacheScope | null = null;
const IS_WIN = process.platform === 'win32';

function normKey(p: string): string {
  const resolved = path.resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

export function beginSyncProbeCache(repoRoot: string, knownRelFiles?: readonly string[] | null): void {
  const root = path.resolve(repoRoot);
  const rootKey = normKey(root);
  const fileCache = new Map<string, boolean>();
  const dirCache = new Map<string, boolean>();
  dirCache.set(rootKey, true);

  if (knownRelFiles && knownRelFiles.length > 0) {
    for (const rel of knownRelFiles) {
      const abs = path.join(root, rel);
      fileCache.set(normKey(abs), true);
      let dir = path.dirname(abs);
      while (true) {
        const dk = normKey(dir);
        if (dirCache.has(dk)) break;
        dirCache.set(dk, true);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  }

  activeScope = { root: rootKey, fileCache, dirCache };
}

export function endSyncProbeCache(): void {
  activeScope = null;
}

function probeStatCached(absPath: string, wantDir: boolean): boolean {
  const scope = activeScope;
  const check = (): boolean => {
    try {
      const st = fs.statSync(absPath);
      return wantDir ? st.isDirectory() : st.isFile();
    } catch {
      return false;
    }
  };
  if (!scope) return check();
  const cache = wantDir ? scope.dirCache : scope.fileCache;
  const k = normKey(absPath);
  const hit = cache.get(k);
  if (hit !== undefined) return hit;
  const ok = check();
  cache.set(k, ok);
  return ok;
}

export function isExistingFileCached(absPath: string): boolean {
  return probeStatCached(absPath, false);
}

export function isExistingDirCached(absPath: string): boolean {
  return probeStatCached(absPath, true);
}
