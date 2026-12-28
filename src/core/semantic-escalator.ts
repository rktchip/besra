import * as fs from 'node:fs';
import * as path from 'node:path';
import type ts from 'typescript';
import { getTs } from './lazy-ts.js';
import { isIgnoredRelPath, normalizeRepoRoot } from './paths.js';

export interface CompilerReferenceHit {
  relPath: string;
  line: number;
  text: string;
}

interface CachedTsService {
  repoRoot: string;
  tsconfigPath: string;
  tsconfigMtime: number;
  lastUsedAt: number;
  fileNames: string[];
  fileVersions: Map<string, string>;
  service: ts.LanguageService;
}

const MAX_TS_FILES = 800;
const IDLE_TTL_MS = 60_000;
const serviceCache = new Map<string, CachedTsService>();
let activeVersionProbeCache: Map<string, string> | null = null;

function isTsFilePath(relPath: string): boolean {
  return /\.(?:ts|tsx|mts|cts)$/i.test(relPath);
}

function getFileVersion(absPath: string): string {
  try {
    const st = fs.statSync(absPath);
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return '0:0';
  }
}

function evictExpiredServices(): void {
  const now = Date.now();
  for (const [k, entry] of serviceCache.entries()) {
    if (now - entry.lastUsedAt > IDLE_TTL_MS) {
      try {
        entry.service.dispose();
      } catch {
        // ignore dispose errors
      }
      serviceCache.delete(k);
    }
  }
}

function getOrCreateTsService(repoRoot: string): CachedTsService | null {
  const ts = getTs();
  evictExpiredServices();
  const tsconfigPath = path.join(repoRoot, 'tsconfig.json');
  if (!fs.existsSync(tsconfigPath)) return null;
  let tsconfigMtime = 0;
  try {
    tsconfigMtime = Math.trunc(fs.statSync(tsconfigPath).mtimeMs);
  } catch {
    return null;
  }

  const cached = serviceCache.get(repoRoot);
  if (cached && cached.tsconfigMtime === tsconfigMtime) {
    cached.lastUsedAt = Date.now();
    return cached;
  }
  if (cached) {
    try {
      cached.service.dispose();
    } catch {
      // ignore
    }
    serviceCache.delete(repoRoot);
  }

  try {
    const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (configFile.error) return null;
    const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, repoRoot);
    const isNodeModulesPath = (p: string): boolean => {
      const norm = p.replaceAll('\\', '/');
      return norm.includes('/node_modules/') || norm.endsWith('/node_modules');
    };
    const fileNames = parsed.fileNames.filter((f) => {
      if (isNodeModulesPath(f) || !isTsFilePath(f)) return false;
      const rel = path.relative(repoRoot, f).replaceAll('\\', '/');
      return rel && !rel.startsWith('..') && !isIgnoredRelPath(rel);
    });
    if (fileNames.length === 0 || fileNames.length > MAX_TS_FILES) return null;

    const fileVersions = new Map<string, string>();
    const normalizedSet = new Set(fileNames.map((f) => path.resolve(f)));
    for (const f of normalizedSet) {
      fileVersions.set(f, getFileVersion(f));
    }

    const host: ts.LanguageServiceHost = {
      getScriptFileNames: () => [...normalizedSet],
      getScriptVersion: (fileName) => {
        const norm = path.resolve(fileName);
        if (normalizedSet.has(norm)) {
          const cached = activeVersionProbeCache?.get(norm);
          if (cached !== undefined) return cached;
          const cur = getFileVersion(norm);
          activeVersionProbeCache?.set(norm, cur);
          fileVersions.set(norm, cur);
          return cur;
        }
        return '1';
      },
      getScriptSnapshot: (fileName) => {
        if (isNodeModulesPath(fileName)) return undefined;
        try {
          if (!fs.existsSync(fileName)) return undefined;
          return ts.ScriptSnapshot.fromString(fs.readFileSync(fileName, 'utf8'));
        } catch {
          return undefined;
        }
      },
      getCurrentDirectory: () => repoRoot,
      getCompilationSettings: () => ({
        ...parsed.options,
        noEmit: true,
        skipLibCheck: true,
        skipDefaultLibCheck: true,
        noLib: true,
        types: [],
        typeRoots: [],
      }),
      getDefaultLibFileName: () => '',
      fileExists: (fileName) => !isNodeModulesPath(fileName) && ts.sys.fileExists(fileName),
      readFile: (fileName) => (isNodeModulesPath(fileName) ? undefined : ts.sys.readFile(fileName)),
      readDirectory: ts.sys.readDirectory,
      directoryExists: (dirName) => !isNodeModulesPath(dirName) && ts.sys.directoryExists(dirName),
      getDirectories: ts.sys.getDirectories,
    };

    const service = ts.createLanguageService(host, ts.createDocumentRegistry());
    const entry: CachedTsService = {
      repoRoot,
      tsconfigPath,
      tsconfigMtime,
      lastUsedAt: Date.now(),
      fileNames: [...normalizedSet],
      fileVersions,
      service,
    };
    serviceCache.set(repoRoot, entry);
    return entry;
  } catch {
    return null;
  }
}

export function clearTsServiceCache(): void {
  for (const entry of serviceCache.values()) {
    try {
      entry.service.dispose();
    } catch {
      // ignore
    }
  }
  serviceCache.clear();
}

export function findTsCompilerReferences(
  rawRepoRoot: string,
  targetRelPath: string,
  line1: number,
  symbolName: string,
  limit = 16,
): CompilerReferenceHit[] | null {
  if (!isTsFilePath(targetRelPath) || !symbolName) return null;
  const repoRoot = normalizeRepoRoot(rawRepoRoot);
  const absTarget = path.resolve(repoRoot, targetRelPath);
  if (!fs.existsSync(absTarget)) return null;

  const entry = getOrCreateTsService(repoRoot);
  if (!entry) return null;

  try {
    const srcText = fs.readFileSync(absTarget, 'utf8');
    const lines = srcText.split(/\r?\n/);
    const lineIdx = Math.max(0, Math.min(lines.length - 1, line1 - 1));
    const lineStr = lines[lineIdx] ?? '';
    const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = new RegExp(`\\b${escaped}\\b`).exec(lineStr);
    const col = match ? match.index : lineStr.indexOf(symbolName);
    if (col < 0) return null;

    let offset = 0;
    for (let i = 0; i < lineIdx; i++) {
      const nl = srcText.indexOf('\n', offset);
      if (nl < 0) break;
      offset = nl + 1;
    }
    offset += col;

    activeVersionProbeCache = new Map<string, string>();
    let refs: ts.ReferencedSymbol[] | undefined;
    try {
      refs = entry.service.findReferences(absTarget, offset);
    } finally {
      activeVersionProbeCache = null;
    }
    if (!refs || refs.length === 0) return [];

    const out: CompilerReferenceHit[] = [];
    const seen = new Set<string>();
    const sfCache = new Map<string, string[]>();

    for (const refGroup of refs) {
      for (const ref of refGroup.references) {
        if (ref.isDefinition) continue;
        const absRef = path.resolve(ref.fileName);
        if (absRef.includes('node_modules')) continue;
        const relRef = path.relative(repoRoot, absRef).replaceAll('\\', '/');
        if (!relRef || relRef.startsWith('..')) continue;

        let refLines = sfCache.get(absRef);
        if (!refLines) {
          try {
            refLines = fs.readFileSync(absRef, 'utf8').split(/\r?\n/);
          } catch {
            refLines = [];
          }
          sfCache.set(absRef, refLines);
        }

        const sf = entry.service.getProgram()?.getSourceFile(absRef);
        const refLine1 = sf ? sf.getLineAndCharacterOfPosition(ref.textSpan.start).line + 1 : 1;
        const key = `${relRef}:${refLine1}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const text = (refLines[refLine1 - 1] ?? '').trim();
        out.push({ relPath: relRef, line: refLine1, text });
        if (out.length >= limit) return out;
      }
    }
    return out;
  } catch {
    return null;
  }
}
