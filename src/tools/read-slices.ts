import * as fs from 'node:fs';
import * as path from 'node:path';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { enforceByteBudget, TOOL_HARD_MAX_BYTES } from '../core/budget.js';
import {
  isGeneratedOrMinifiedFile,
  isSecretEnvFile,
  normalizeRepoRoot,
  resolveSafeRepoPath,
  toPosixRelPath,
} from '../core/paths.js';
import { ensureRepoSynced } from '../core/sync.js';
import { queryFileSkeleton } from '../store/queries.js';

export interface SliceRequest {
  path: string;
  ranges: Array<[number, number]>;
}

export interface BesraReadSlicesInput {
  cwd?: string;
  outlines?: string[];
  symbols?: string[];
  lineRanges?: string[];
  slices?: Array<SliceRequest | string>;
  maxChars?: number;
  includeGenerated?: boolean;
  force?: boolean;
}

const sessionReadCache = new Map<string, string>();
const MAX_SESSION_READ_CACHE = 512;

export function resetReadSlicesSessionCache(): void {
  sessionReadCache.clear();
}

function parseLineRangeSpec(spec: string): { rel: string; ranges: Array<[number, number]> } | null {
  const colonIdx = spec.lastIndexOf(':');
  if (colonIdx <= 0) return null;
  const rel = spec.slice(0, colonIdx).replaceAll('\\', '/');
  const rangePart = spec.slice(colonIdx + 1).trim();
  const ranges: Array<[number, number]> = [];
  for (const part of rangePart.split(',')) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (!m) continue;
    const s = Math.max(1, Number.parseInt(m[1]!, 10));
    const e = m[2] ? Math.max(s, Number.parseInt(m[2], 10)) : s;
    ranges.push([s, e]);
  }
  return ranges.length > 0 ? { rel, ranges } : null;
}

function formatFileRanges(absPath: string, relPath: string, ranges: readonly [number, number][]): string {
  const lines = fs.readFileSync(absPath, 'utf8').split(/\r?\n/);
  const blocks: string[] = [];
  for (const [rawStart, rawEnd] of ranges) {
    const s = Math.max(1, Math.trunc(rawStart));
    const e = Math.min(lines.length, Math.max(s, Math.trunc(rawEnd)));
    if (s > lines.length) {
      blocks.push(`## ${relPath}:${rawStart}-${rawEnd} (beyond EOF: ${lines.length}L)`);
      continue;
    }
    const body: string[] = [];
    for (let i = s; i <= e; i++) body.push(`${i}: ${lines[i - 1]!}`);
    blocks.push(`## ${relPath}:${s}-${e}\n${body.join('\n')}`);
  }
  return blocks.join('\n\n');
}

/**
 * Direct zero-dependency native file slicer (replaces vendor/agy-fast's 1,385-LOC read-slices + outliners).
 * Supports bare symbol names, `path::sym1,sym2`, `path#sym`, `lineRanges`, `slices`, and `outlines`.
 */
export async function runReadSlicesTool(
  input: BesraReadSlicesInput,
  opts?: { defaultCwd?: string; env?: NodeJS.ProcessEnv },
): Promise<{ text: string; isError: boolean }> {
  const cwd = normalizeRepoRoot(input.cwd ?? opts?.defaultCwd ?? process.cwd());
  const includeGenerated = Boolean(input.includeGenerated);
  const force = Boolean(input.force);
  const skipped: string[] = [];
  const blockedSecrets: string[] = [];
  const deduped: string[] = [];
  const sections: string[] = [];

  const allowPath = (rawPath: string): { abs: string; rel: string } | null => {
    const posix = rawPath.replaceAll('\\', '/');
    if (isSecretEnvFile(posix)) {
      blockedSecrets.push(posix);
      return null;
    }
    let abs: string;
    let rel: string;
    try {
      abs = resolveSafeRepoPath(cwd, rawPath);
      rel = toPosixRelPath(cwd, abs);
    } catch {
      skipped.push(`${posix} (invalid path)`);
      return null;
    }
    if (!includeGenerated) {
      const check = isGeneratedOrMinifiedFile(abs, rel);
      if (check.skip) {
        skipped.push(`${rel} (${check.reason})`);
        return null;
      }
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      skipped.push(`${rel} (not found)`);
      return null;
    }
    return { abs, rel };
  };

  const shouldEmit = (abs: string, rel: string, span: string): boolean => {
    if (force) return true;
    try {
      const st = fs.statSync(abs);
      const key = `${cwd}|${rel}|${span}`;
      const stamp = `${Math.trunc(st.mtimeMs)}:${st.size}`;
      if (sessionReadCache.get(key) === stamp) {
        deduped.push(`${rel}:${span}`);
        return false;
      }
      if (sessionReadCache.size >= MAX_SESSION_READ_CACHE) sessionReadCache.clear();
      sessionReadCache.set(key, stamp);
    } catch {
      return true;
    }
    return true;
  };

  const needsStore =
    (Array.isArray(input.symbols) && input.symbols.length > 0) ||
    (Array.isArray(input.outlines) && input.outlines.length > 0);
  const store = needsStore ? openRepoStore(cwd, { env: opts?.env }) : null;
  if (store) await ensureRepoSynced(cwd, { store, env: opts?.env });

  // 1. Outlines (via Besra's own AST file skeleton)
  if (store && Array.isArray(input.outlines)) {
    for (const rawP of input.outlines.slice(0, 20)) {
      const ok = allowPath(rawP);
      if (ok) sections.push(queryFileSkeleton(store, ok.rel, 1600));
    }
  }

  // 2. Symbols (bare names OR `path::sym1,sym2` / `path#sym`)
  const resolvedRanges: Array<{ abs: string; rel: string; ranges: Array<[number, number]> }> = [];
  if (store && Array.isArray(input.symbols) && input.symbols.length > 0) {
    const bareStmt = store.stmt(
      `SELECT f.rel_path, s.start_line, s.end_line
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE lower(s.fqn) = lower(?) OR lower(s.name) = lower(?) OR lower(s.fqn) LIKE lower(?)
       ORDER BY (lower(s.fqn) = lower(?)) DESC, (lower(s.name) = lower(?)) DESC
       LIMIT 1`,
    );
    const fileSymStmt = store.stmt(
      `SELECT s.start_line, s.end_line
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE lower(f.rel_path) = lower(?) AND (lower(s.name) = lower(?) OR lower(s.fqn) = lower(?))
       ORDER BY (lower(s.name) = lower(?)) DESC LIMIT 1`,
    );
    for (const rawSym of input.symbols.slice(0, 12)) {
      const sym = rawSym.trim();
      if (!sym) continue;
      if (sym.includes('::') || sym.includes('#')) {
        const sep = sym.includes('::') ? '::' : '#';
        const idx = sym.indexOf(sep);
        const specPath = sym.slice(0, idx);
        const names = sym.slice(idx + sep.length).split(',').map((s) => s.trim()).filter(Boolean);
        const ok = allowPath(specPath);
        if (!ok) continue;
        const ranges: Array<[number, number]> = [];
        for (const nm of names) {
          const hit = fileSymStmt.get(ok.rel, nm, `${ok.rel}#${nm}`, nm) as { start_line: number; end_line: number } | undefined;
          if (hit) ranges.push([Number(hit.start_line), Number(hit.end_line)]);
          else skipped.push(`symbol:${sym} (not found)`);
        }
        if (ranges.length > 0) resolvedRanges.push({ ...ok, ranges });
      } else {
        const hit = bareStmt.get(sym, sym, `%${sym}`, sym, sym) as
          | { rel_path: string; start_line: number; end_line: number }
          | undefined;
        if (!hit) {
          skipped.push(`symbol:${sym} (not found)`);
          continue;
        }
        const ok = allowPath(hit.rel_path);
        if (ok) resolvedRanges.push({ ...ok, ranges: [[Number(hit.start_line), Number(hit.end_line)]] });
      }
    }
  }

  // 3. lineRanges ("path:s-e,s2-e2")
  if (Array.isArray(input.lineRanges)) {
    for (const lr of input.lineRanges) {
      const parsed = parseLineRangeSpec(lr);
      if (!parsed) continue;
      const ok = allowPath(parsed.rel);
      if (ok) resolvedRanges.push({ ...ok, ranges: parsed.ranges });
    }
  }

  // 4. slices (SliceRequest | string)
  if (Array.isArray(input.slices)) {
    for (const s of input.slices) {
      if (typeof s === 'string') {
        const parsed = parseLineRangeSpec(s);
        if (!parsed) continue;
        const ok = allowPath(parsed.rel);
        if (ok) resolvedRanges.push({ ...ok, ranges: parsed.ranges });
      } else if (s && typeof s.path === 'string' && Array.isArray(s.ranges)) {
        const ok = allowPath(s.path);
        if (ok && s.ranges.length > 0) resolvedRanges.push({ ...ok, ranges: s.ranges });
      }
    }
  }

  for (const req of resolvedRanges) {
    const span = req.ranges.map(([a, b]) => `${a}-${b}`).join(',');
    if (!shouldEmit(req.abs, req.rel, span)) continue;
    sections.push(formatFileRanges(req.abs, req.rel, req.ranges));
  }

  const notices: string[] = [];
  if (blockedSecrets.length > 0) notices.push(`[blocked secret env file(s): ${blockedSecrets.join(', ')}]`);
  if (deduped.length > 0) notices.push(`[unchanged since earlier read: ${deduped.join(', ')}; pass force: true to re-emit]`);
  if (skipped.length > 0) notices.push(`[skipped ${skipped.length} item(s): ${skipped.join(', ')}; pass includeGenerated: true to read]`);

  if (sections.length === 0) {
    return {
      text: notices.join('\n') || 'No slices requested.',
      isError: blockedSecrets.length > 0 && skipped.length === 0 && deduped.length === 0,
    };
  }

  const cap =
    typeof input.maxChars === 'number' && Number.isFinite(input.maxChars) && input.maxChars > 256
      ? Math.min(Math.trunc(input.maxChars), TOOL_HARD_MAX_BYTES)
      : TOOL_HARD_MAX_BYTES;
  const combined = notices.length > 0 ? `${sections.join('\n\n')}\n${notices.join('\n')}` : sections.join('\n\n');
  return { text: enforceByteBudget(combined, cap), isError: false };
}
