import * as fs from 'node:fs';
import * as path from 'node:path';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { createRustTestLineChecker } from '../checks/rules-default.js';
import {
  enforceByteBudget,
  READ_SLICES_BATCH_MAX_BYTES,
  READ_SLICES_SAFE_DEFAULT_BYTES,
  sliceUtf8,
  TOOL_HARD_MAX_BYTES,
  utf8Bytes,
} from '../core/budget.js';
import {
  isGeneratedOrMinifiedFile,
  isSecretEnvFile,
  normalizeRepoRoot,
  resolveSafeRepoPath,
  toPosixRelPath,
} from '../core/paths.js';
import { ensureRepoSynced } from '../core/sync.js';
import { queryFileSkeleton } from '../store/queries.js';

export type SliceRangeInput =
  | [number, number]
  | { start?: number; end?: number; startLine?: number; endLine?: number; from?: number; to?: number }
  | string
  | number;

export interface SliceRequest {
  path: string;
  ranges: SliceRangeInput[];
}

function normalizeSliceRanges(raw: readonly SliceRangeInput[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const r of raw) {
    if (Array.isArray(r) && typeof r[0] === 'number') {
      const s = Math.max(1, Math.trunc(r[0]));
      const e = typeof r[1] === 'number' ? Math.max(s, Math.trunc(r[1])) : s;
      out.push([s, e]);
    } else if (typeof r === 'number' && Number.isFinite(r)) {
      const s = Math.max(1, Math.trunc(r));
      out.push([s, s]);
    } else if (typeof r === 'string') {
      const m = /^(\d+)(?:-(\d+))?$/.exec(r.trim());
      if (m?.[1]) {
        const s = Math.max(1, Number.parseInt(m[1], 10));
        const e = m[2] ? Math.max(s, Number.parseInt(m[2], 10)) : s;
        out.push([s, e]);
      }
    } else if (r && typeof r === 'object' && !Array.isArray(r)) {
      const obj = r as { start?: number; end?: number; startLine?: number; endLine?: number; from?: number; to?: number };
      const sRaw = obj.start ?? obj.startLine ?? obj.from;
      const eRaw = obj.end ?? obj.endLine ?? obj.to ?? sRaw;
      if (typeof sRaw === 'number' && Number.isFinite(sRaw)) {
        const s = Math.max(1, Math.trunc(sRaw));
        const e = typeof eRaw === 'number' && Number.isFinite(eRaw) ? Math.max(s, Math.trunc(eRaw)) : s;
        out.push([s, e]);
      }
    }
  }
  return out;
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
const SESSION_CACHE_MAX = 512;
const QUAL_SEP_RE = /::/;

interface SymbolHitRow {
  rel_path: string;
  fqn: string;
  name: string;
  kind: string;
  start_line: number;
  end_line: number;
  layer: string;
}

function looksLikeFileQualifier(spec: string, sep: string, cwd: string): boolean {
  if (sep === '#') return true;
  if (spec.includes('/') || spec.includes('\\') || /\.[A-Za-z0-9]{1,8}$/.test(spec)) return true;
  try {
    return fs.existsSync(path.join(cwd, spec)) && fs.statSync(path.join(cwd, spec)).isFile();
  } catch {
    return false;
  }
}

function scoreSymbolMatch(
  hit: SymbolHitRow,
  sym: string,
  cwdSubdir: string,
  isInlineTest = false,
): number {
  const fqnLower = hit.fqn.toLowerCase();
  const symLower = sym.toLowerCase();
  const nameLower = hit.name.toLowerCase();
  let score = 0;
  if (hit.fqn === sym) score += 1000;
  else if (fqnLower === symLower) score += 900;
  else if (fqnLower.endsWith(`::${symLower}`) || fqnLower.endsWith(`.${symLower}`) || fqnLower.endsWith(`#${symLower}`)) score += 750;
  else if (hit.name === sym) score += 600;
  else if (nameLower === symLower) score += 500;
  else score += 100;

  if (cwdSubdir && hit.rel_path.toLowerCase().startsWith(`${cwdSubdir.toLowerCase()}/`)) score += 250;
  if (hit.layer !== 'test' && !isInlineTest) score += 80;
  if (!/bench/i.test(hit.rel_path)) score += 40;
  if (hit.kind === 'class' || hit.kind === 'struct' || hit.kind === 'interface' || hit.kind === 'function') score += 30;
  else if (hit.kind === 'method') score += 20;
  return score;
}

function findTruncateResumePointer(head: string): string | null {
  const lines = head.split('\n');
  let curFile: string | null = null;
  let lastLineNum: number | null = null;
  for (const ln of lines) {
    const hdr = /^##\s+([^\s:]+):\d+-\d+/.exec(ln);
    if (hdr?.[1]) {
      curFile = hdr[1];
      lastLineNum = null;
      continue;
    }
    const codeLn = /^(\d+):\s/.exec(ln);
    if (curFile && codeLn?.[1]) {
      lastLineNum = Number.parseInt(codeLn[1], 10);
    }
  }
  return curFile && lastLineNum !== null ? `${curFile}:${lastLineNum + 1}` : null;
}

function resetReadSlicesSessionCache(): void {
  sessionReadCache.clear();
}

export { resetReadSlicesSessionCache };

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

function extractTopImportBindings(
  lines: readonly string[],
  ext: string,
): { names: Array<{ name: string; line: number }>; importLineIdxs: Set<number> } {
  const maxScan = Math.min(lines.length, 140);
  const names = new Map<string, number>();
  const importLineIdxs = new Set<number>();
  const addName = (raw: string, lineNum: number): void => {
    const clean = raw.trim().replace(/^type\s+/, '');
    if (!clean || clean === '*' || clean === '_' || clean === '.' || clean === 'self' || clean === 'super' || clean === 'crate') return;
    const asMatch = /^[A-Za-z_][A-Za-z0-9_]*\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(clean);
    const name = asMatch?.[1] ?? clean;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name.length >= 2 && !names.has(name)) {
      names.set(name, lineNum);
    }
  };

  if (ext === '.py' || ext === '.pyi') {
    for (let i = 0; i < maxScan; i++) {
      const t = lines[i]!.trim();
      if (!t || t.startsWith('#')) continue;
      const fromM = /^from\s+\S+\s+import\s+(.+)$/.exec(t);
      if (fromM?.[1]) {
        const startLine = i + 1;
        importLineIdxs.add(i);
        let spec = fromM[1].replace(/#.*$/, '').trim();
        if (spec.includes('(') && !spec.includes(')')) {
          let j = i + 1;
          while (j < maxScan) {
            importLineIdxs.add(j);
            const cont = lines[j]!.replace(/#.*$/, '').trim();
            spec += ` ${cont}`;
            if (cont.includes(')')) {
              i = j;
              break;
            }
            j++;
          }
        }
        spec = spec.replace(/[()]/g, '');
        for (const item of spec.split(',')) addName(item, startLine);
        continue;
      }
      const impM = /^import\s+(.+)$/.exec(t);
      if (impM?.[1]) {
        const startLine = i + 1;
        importLineIdxs.add(i);
        for (const item of impM[1].replace(/#.*$/, '').split(',')) {
          const trimmed = item.trim();
          const asM = /\bas\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
          addName(asM?.[1] ?? trimmed.split('.')[0] ?? '', startLine);
        }
      }
    }
  } else if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
    for (let i = 0; i < maxScan; i++) {
      const t = lines[i]!.trim();
      if (!t.startsWith('import ')) continue;
      const startLine = i + 1;
      importLineIdxs.add(i);
      let stmt = t;
      let j = i;
      while (!stmt.includes(';') && !stmt.includes(' from ') && j + 1 < maxScan) {
        j++;
        importLineIdxs.add(j);
        stmt += ` ${lines[j]!.trim()}`;
      }
      i = j;
      const clauseM = /^import\s+(?:type\s+)?(.+?)\s+from\s+['"]/.exec(stmt);
      if (!clauseM?.[1]) continue;
      let clause = clauseM[1].trim();
      const braceM = /\{([^}]*)\}/.exec(clause);
      if (braceM?.[1]) {
        for (const item of braceM[1].split(',')) addName(item, startLine);
        clause = clause.replace(/\{[^}]*\}/, '').replace(/,/g, ' ').trim();
      }
      const nsM = /\*\s+as\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(clause);
      if (nsM?.[1]) {
        addName(nsM[1], startLine);
        clause = clause.replace(nsM[0], '').trim();
      }
      if (clause) addName(clause, startLine);
    }
  } else if (ext === '.rs') {
    for (let i = 0; i < maxScan; i++) {
      const t = lines[i]!.trim();
      const useM = /^(?:pub(?:\([^)]*\))?\s+)?use\s+(.+);/.exec(t);
      if (!useM?.[1]) continue;
      const startLine = i + 1;
      importLineIdxs.add(i);
      const spec = useM[1].trim();
      const braceM = /\{([^}]*)\}/.exec(spec);
      if (braceM?.[1]) {
        for (const item of braceM[1].split(',')) {
          addName(item.split('::').pop() ?? '', startLine);
        }
      } else {
        addName(spec.split('::').pop() ?? '', startLine);
      }
    }
  } else if (ext === '.go') {
    const parseGoSpec = (spec: string, lineNum: number): void => {
      const clean = spec.replace(/\/\/.*$/, '').trim();
      const m = /^(?:([A-Za-z_][A-Za-z0-9_]*|_|\.)\s+)?"([^"]+)"/.exec(clean);
      if (!m?.[2]) return;
      const pkg = m[1] ?? m[2].split('/').pop() ?? '';
      addName(pkg, lineNum);
    };
    for (let i = 0; i < maxScan; i++) {
      const t = lines[i]!.trim();
      if (!t.startsWith('import ')) continue;
      importLineIdxs.add(i);
      if (t.includes('(')) {
        let j = i + (t.includes(')') ? 0 : 1);
        while (j < maxScan) {
          importLineIdxs.add(j);
          const inner = lines[j]!.trim();
          if (inner.includes('"')) parseGoSpec(inner, j + 1);
          if (inner.includes(')')) {
            i = j;
            break;
          }
          j++;
        }
      } else {
        parseGoSpec(t.slice(7), i + 1);
      }
    }
  } else if (ext === '.php') {
    for (let i = 0; i < maxScan; i++) {
      const t = lines[i]!.trim();
      const useM = /^use\s+(?:(?:function|const)\s+)?([^;]+);/.exec(t);
      if (!useM?.[1]) continue;
      const startLine = i + 1;
      importLineIdxs.add(i);
      const spec = useM[1].trim();
      const braceM = /\{([^}]*)\}/.exec(spec);
      if (braceM?.[1]) {
        for (const item of braceM[1].split(',')) {
          addName(item.split('\\').pop() ?? '', startLine);
        }
      } else {
        addName(spec.split('\\').pop() ?? '', startLine);
      }
    }
  } else if (ext === '.java' || ext === '.kt' || ext === '.kts') {
    for (let i = 0; i < maxScan; i++) {
      const t = lines[i]!.trim();
      const impM = /^import\s+(?:static\s+)?([^;]+);?$/.exec(t);
      if (!impM?.[1]) continue;
      const startLine = i + 1;
      importLineIdxs.add(i);
      const spec = impM[1].trim();
      const asM = /\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(spec);
      if (asM?.[1]) {
        addName(asM[1], startLine);
      } else {
        addName(spec.split('.').pop() ?? '', startLine);
      }
    }
  } else if (['.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.hxx', '.cu', '.cuh'].includes(ext)) {
    for (let i = 0; i < maxScan; i++) {
      const t = lines[i]!.trim();
      if (!t.startsWith('using ')) continue;
      const startLine = i + 1;
      const aliasM = /^using\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(t);
      if (aliasM?.[1]) {
        importLineIdxs.add(i);
        addName(aliasM[1], startLine);
        continue;
      }
      if (!t.startsWith('using namespace ')) {
        const symM = /^using\s+(?:typename\s+)?(?:[A-Za-z_]\w*::)+([A-Za-z_]\w*)\s*;/.exec(t);
        if (symM?.[1]) {
          importLineIdxs.add(i);
          addName(symM[1], startLine);
        }
      }
    }
  } else if (ext === '.swift') {
    for (let i = 0; i < maxScan; i++) {
      const m = /^import\s+(?:(?:struct|class|func|enum|protocol|var|let|typealias)\s+)?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/.exec(lines[i]!.trim());
      if (m?.[1]) { importLineIdxs.add(i); addName(m[1].split('.').pop() ?? m[1], i + 1); }
    }
  } else if (ext === '.dart') {
    for (let i = 0; i < maxScan; i++) {
      const m = /^(?:import|export|part(?:\s+of)?)\s+['"]([^'"]+)['"]/.exec(lines[i]!.trim());
      if (m?.[1]) { importLineIdxs.add(i); addName((m[1].split('/').pop() ?? m[1]).replace(/\.dart$/i, ''), i + 1); }
    }
  } else if (ext === '.rb' || ext === '.rake' || ext === '.gemspec') {
    for (let i = 0; i < maxScan; i++) {
      const m = /^require(?:_relative)?\s+\(?['"]([^'"]+)['"]/.exec(lines[i]!.trim());
      if (m?.[1]) { importLineIdxs.add(i); addName((m[1].split('/').pop() ?? m[1]).replace(/\.rb$/i, ''), i + 1); }
    }
  } else if (ext === '.lua' || ext === '.luau') {
    for (let i = 0; i < maxScan; i++) {
      const m = /\brequire\s*\(?['"]([^'"]+)['"]/.exec(lines[i]!.trim());
      if (m?.[1]) { importLineIdxs.add(i); addName(m[1].split(/[/.]/).pop() ?? m[1], i + 1); }
    }
  } else if (ext === '.sol') {
    for (let i = 0; i < maxScan; i++) {
      const m = /^import\s+(?:\{([^}]+)\}\s+from\s+)?['"]([^'"]+)['"]/.exec(lines[i]!.trim());
      if (m?.[2]) {
        importLineIdxs.add(i);
        if (m[1]) {
          for (const item of m[1].split(',')) addName(item.trim().split(/\s+as\s+/).pop() ?? '', i + 1);
        } else {
          addName((m[2].split('/').pop() ?? m[2]).replace(/\.sol$/i, ''), i + 1);
        }
      }
    }
  } else if (ext === '.liquid') {
    for (let i = 0; i < maxScan; i++) {
      const m = /\{%-?\s*(?:render|include|section|sections|layout)\s+['"]?([A-Za-z0-9_/-]+)/.exec(lines[i]!.trim());
      if (m?.[1] && m[1] !== 'none') { importLineIdxs.add(i); addName(m[1].split('/').pop() ?? m[1], i + 1); }
    }
  }
  return { names: [...names.entries()].map(([name, line]) => ({ name, line })), importLineIdxs };
}

function computeSymbolImportDeps(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  relPath: string,
  requirePartial = false,
): string | null {
  const ext = path.extname(relPath).toLowerCase();
  const { names, importLineIdxs } = extractTopImportBindings(lines, ext);
  if (names.length === 0) return null;

  const sIdx = Math.max(0, Math.trunc(startLine) - 1);
  const eIdx = Math.min(lines.length - 1, Math.trunc(endLine) - 1);
  const sliceBodyParts: string[] = [];
  for (let i = sIdx; i <= eIdx; i++) {
    if (importLineIdxs.has(i)) continue;
    sliceBodyParts.push(lines[i]!);
  }
  const restParts: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (importLineIdxs.has(i) || (i >= sIdx && i <= eIdx)) continue;
    restParts.push(lines[i]!);
  }
  if (requirePartial && restParts.length === 0) return null;

  const symTokens = new Set(sliceBodyParts.join('\n').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
  const usedInSym = names.filter((n) => symTokens.has(n.name));
  if (usedInSym.length === 0) return null;

  const restTokens = new Set(restParts.join('\n').match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []);
  const tagged = usedInSym
    .slice(0, 16)
    .map((n) => `${n.name} (${restTokens.has(n.name) ? 'shared' : 'unique'})@L${n.line}`);
  const suffix = usedInSym.length > 16 ? `, +${usedInSym.length - 16} more` : '';
  return `deps: ${tagged.join(', ')}${suffix}`.slice(0, 300);
}

const LICENSE_NON_CODE_EXTS = new Set([
  '.md', '.markdown', '.txt', '.rst', '.json', '.yaml', '.yml', '.toml', '.xml', '.html', '.css', '.sql', '.csv',
]);
const HASH_COMMENT_EXTS = new Set([
  '.py', '.pyi', '.sh', '.bash', '.zsh', '.rb', '.pl', '.pm', '.ps1', '.psm1', '.r', '.cmake', '.mk', '.dockerfile',
]);
const SEMI_COMMENT_EXTS = new Set(['.lisp', '.cl', '.el', '.asm', '.s', '.ini', '.cfg']);
const DASH_COMMENT_EXTS = new Set(['.lua', '.hs', '.vhdl', '.vhd', '.ada']);
const LICENSE_MARKER_RE =
  /\b(?:copyright|spdx-license-identifier|licensed under|permission is hereby granted|gnu general public|gnu lesser general public|apache license|mit license|bsd \d-clause|mozilla public license|all rights reserved|redistribution and use in source|without warranty of any kind)\b/i;

function detectLeadingLicenseHeader(lines: readonly string[], relPath: string): { start: number; end: number } | null {
  const cleanRel = relPath.replaceAll('\\', '/');
  const base = path.posix.basename(cleanRel).toLowerCase();
  const ext = path.extname(base).toLowerCase();
  if (LICENSE_NON_CODE_EXTS.has(ext) || base.startsWith('.env') || /license|copying|notice/i.test(base)) {
    return null;
  }
  const hashComment =
    HASH_COMMENT_EXTS.has(ext) || base === 'makefile' || base === 'dockerfile' || base === 'cmakelists.txt';
  const pyTripleQuote = ext === '.py' || ext === '.pyi';
  const semiComment = SEMI_COMMENT_EXTS.has(ext);
  const dashComment = DASH_COMMENT_EXTS.has(ext);

  let idx = 0;
  while (idx < Math.min(2, lines.length)) {
    const t = lines[idx]!.trim();
    if (t.startsWith('#!') || (hashComment && /^#\s*(?:-\*-\s*)?coding[:=]/i.test(t))) {
      idx++;
      continue;
    }
    break;
  }

  let startIdx = idx;
  let endIdx = -1;
  let inBlock = false;
  let blockDelim: '/*' | '"""' | "'''" | null = null;
  let blankRun = 0;

  while (idx < lines.length) {
    const t = lines[idx]!.trim();
    if (inBlock) {
      endIdx = idx;
      if ((blockDelim === '/*' && t.includes('*/')) || (blockDelim !== '/*' && blockDelim && t.includes(blockDelim))) {
        inBlock = false;
        blockDelim = null;
      }
      idx++;
      continue;
    }
    if (t === '') {
      if (endIdx === -1) {
        idx++;
        startIdx = idx;
        continue;
      }
      if (blankRun >= 1) break;
      blankRun++;
      idx++;
      continue;
    }
    if (t.startsWith('/*')) {
      endIdx = idx;
      blankRun = 0;
      if (!t.includes('*/', 2)) {
        inBlock = true;
        blockDelim = '/*';
      }
      idx++;
      continue;
    }
    if (pyTripleQuote && idx === startIdx && (t.startsWith('"""') || t.startsWith("'''"))) {
      const delim = t.slice(0, 3) as '"""' | "'''";
      endIdx = idx;
      blankRun = 0;
      if (!t.slice(3).includes(delim)) {
        inBlock = true;
        blockDelim = delim;
      }
      idx++;
      continue;
    }
    const isLineComment =
      t.startsWith('//') ||
      (hashComment && t.startsWith('#')) ||
      (semiComment && t.startsWith(';')) ||
      (dashComment && t.startsWith('--'));
    if (isLineComment) {
      endIdx = idx;
      blankRun = 0;
      idx++;
      continue;
    }
    break;
  }

  if (endIdx < startIdx || endIdx - startIdx + 1 < 8) return null;
  const headerText = lines.slice(startIdx, endIdx + 1).join('\n');
  if (!LICENSE_MARKER_RE.test(headerText)) return null;
  return { start: startIdx + 1, end: endIdx + 1 };
}

function formatFileRanges(
  absPath: string,
  relPath: string,
  ranges: readonly [number, number][],
  depsMode: 'symbol' | 'slice' | 'none' = 'none',
  force = false,
): string {
  const lines = fs.readFileSync(absPath, 'utf8').split(/\r?\n/);
  const licenseHeader = !force ? detectLeadingLicenseHeader(lines, relPath) : null;
  const blocks: string[] = [];
  for (const [rawStart, rawEnd] of ranges) {
    const s = Math.max(1, Math.trunc(rawStart));
    const e = Math.min(lines.length, Math.max(s, Math.trunc(rawEnd)));
    if (s > lines.length) {
      blocks.push(`## ${relPath}:${rawStart}-${rawEnd} (beyond EOF: ${lines.length}L)`);
      continue;
    }
    const body: string[] = [];
    if (licenseHeader && s <= 5 && e - s + 1 >= 25 && licenseHeader.start >= s && licenseHeader.end < e) {
      for (let i = s; i < licenseHeader.start; i++) body.push(`${i}: ${lines[i - 1]!}`);
      const omittedLen = licenseHeader.end - licenseHeader.start + 1;
      body.push(`${licenseHeader.start}-${licenseHeader.end}: /* [license header omitted: ${omittedLen}L; pass force:true to view] */`);
      for (let i = licenseHeader.end + 1; i <= e; i++) body.push(`${i}: ${lines[i - 1]!}`);
    } else {
      for (let i = s; i <= e; i++) body.push(`${i}: ${lines[i - 1]!}`);
    }
    const depsLine =
      depsMode === 'none'
        ? null
        : computeSymbolImportDeps(lines, s, e, relPath, depsMode === 'slice');
    blocks.push(`## ${relPath}:${s}-${e}\n${body.join('\n')}${depsLine ? `\n${depsLine}` : ''}`);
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
  const rawInputCwd = input.cwd ?? opts?.defaultCwd ?? process.cwd();
  const cwd = normalizeRepoRoot(rawInputCwd);
  const absRawCwd = path.resolve(rawInputCwd);
  const relSubdir = absRawCwd.toLowerCase().startsWith(cwd.toLowerCase())
    ? path.relative(cwd, absRawCwd).replaceAll('\\', '/').replace(/^\.\/?$/, '')
    : '';
  const includeGenerated = Boolean(input.includeGenerated);
  const force = Boolean(input.force);
  const generatedSkipped: string[] = [];
  const missingItems: string[] = [];
  const ambiguities: string[] = [];
  const blockedSecrets: string[] = [];
  const deduped: string[] = [];
  const emitted: Array<{ text: string; label?: string; cache?: { abs: string; rel: string; span: string } }> = [];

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
      missingItems.push(`${posix} (invalid path)`);
      return null;
    }
    if (!includeGenerated) {
      const check = isGeneratedOrMinifiedFile(abs, rel);
      if (check.skip) {
        generatedSkipped.push(`${rel} (${check.reason})`);
        return null;
      }
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      missingItems.push(`${rel} (not found)`);
      return null;
    }
    return { abs, rel };
  };

  const isCacheHit = (abs: string, rel: string, span: string): boolean => {
    if (force) return false;
    try {
      const st = fs.statSync(abs);
      const key = `${cwd}|${rel}|${span}`;
      const stamp = `${Math.trunc(st.mtimeMs)}:${st.size}`;
      if (sessionReadCache.get(key) === stamp) {
        deduped.push(`${rel}:${span}`);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  };

  const markEmitted = (abs: string, rel: string, span: string): void => {
    try {
      const st = fs.statSync(abs);
      const key = `${cwd}|${rel}|${span}`;
      const stamp = `${Math.trunc(st.mtimeMs)}:${st.size}`;
      if (sessionReadCache.size >= SESSION_CACHE_MAX) sessionReadCache.clear();
      sessionReadCache.set(key, stamp);
    } catch {
      // ignore vanished file
    }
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
      if (ok) emitted.push({ text: queryFileSkeleton(store, ok.rel, 1600, { repoRoot: cwd }), label: ok.rel });
    }
  }

  // 2. Symbols (bare names, qualified C++/Rust `Ns::Cls::fn`, OR `path#sym` / `path/file.cpp::sym1,sym2`)
  const resolvedRanges: Array<{ abs: string; rel: string; ranges: Array<[number, number]>; fromSymbol?: boolean }> = [];
  if (store && Array.isArray(input.symbols) && input.symbols.length > 0) {
    const isRustTestLine = createRustTestLineChecker(cwd);
    const candStmt = store.stmt(
      `SELECT f.rel_path, s.fqn, s.name, s.kind, s.start_line, s.end_line, f.layer
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE lower(s.fqn) = lower(?)
          OR lower(s.fqn) LIKE lower(?)
          OR lower(s.name) = lower(?)
       LIMIT 32`,
    );
    const fileSymStmt = store.stmt(
      `SELECT s.start_line, s.end_line
       FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE lower(f.rel_path) = lower(?) AND (lower(s.name) = lower(?) OR lower(s.fqn) = lower(?) OR lower(s.fqn) LIKE lower(?))
       ORDER BY (lower(s.fqn) = lower(?)) DESC, (lower(s.name) = lower(?)) DESC LIMIT 1`,
    );
    for (const rawSym of input.symbols.slice(0, 12)) {
      const sym = rawSym.trim();
      if (!sym) continue;
      const hashIdx = sym.indexOf('#');
      const colIdx = sym.search(QUAL_SEP_RE);
      const sep = hashIdx >= 0 ? '#' : colIdx >= 0 ? '::' : '';
      const sepIdx = sep === '#' ? hashIdx : colIdx;
      if (sep && sepIdx > 0 && looksLikeFileQualifier(sym.slice(0, sepIdx), sep, cwd)) {
        const specPath = sym.slice(0, sepIdx);
        const names = sym.slice(sepIdx + sep.length).split(',').map((s) => s.trim()).filter(Boolean);
        const ok = allowPath(specPath);
        if (!ok) continue;
        const ranges: Array<[number, number]> = [];
        for (const nm of names) {
          const hit = fileSymStmt.get(ok.rel, nm, `${ok.rel}#${nm}`, `%::${nm}`, nm, nm) as { start_line: number; end_line: number } | undefined;
          if (hit) ranges.push([Number(hit.start_line), Number(hit.end_line)]);
          else missingItems.push(`symbol:${sym} (not found in ${ok.rel})`);
        }
        if (ranges.length > 0) resolvedRanges.push({ ...ok, ranges, fromSymbol: true });
        continue;
      }

      // Qualified or bare symbol lookup across repo (honoring cwd subdir + exact-match priority + ambiguity reporting).
      const isQualified = sym.includes('::');
      const barePart = isQualified ? (sym.split('::').pop() ?? sym) : sym;
      const rawHits = candStmt.all(sym, `%::${sym}`, barePart) as unknown as SymbolHitRow[];
      const hits = isQualified
        ? rawHits.filter((h) => {
            const fl = h.fqn.toLowerCase();
            const sl = sym.toLowerCase();
            return fl === sl || fl.endsWith(`::${sl}`);
          })
        : rawHits;

      if (hits.length === 0) {
        if (isQualified) {
          const nearby = rawHits
            .slice(0, 3)
            .map((h) => `${h.rel_path}:${h.start_line} (${h.fqn})`);
          missingItems.push(
            nearby.length > 0
              ? `symbol:${sym} (not found; bare "${barePart}" in: ${nearby.join(', ')})`
              : `symbol:${sym} (not found)`,
          );
        } else {
          const nearRows = store.db
            .prepare(
              `SELECT DISTINCT s.name, f.rel_path FROM symbols s JOIN files f ON f.id = s.file_id
               WHERE lower(s.name) LIKE lower(?)
               ORDER BY (f.layer != 'test') DESC, length(s.name) ASC
               LIMIT 4`,
            )
            .all(`%${barePart}%`) as Array<{ name: string; rel_path: string }>;
          missingItems.push(
            nearRows.length > 0
              ? `symbol:${sym} (not found; nearby: ${nearRows.map((n) => `${n.name} (${n.rel_path})`).join(', ')})`
              : `symbol:${sym} (not found)`,
          );
        }
        continue;
      }

      const ranked = hits
        .map((h) => ({ h, score: scoreSymbolMatch(h, sym, relSubdir, isRustTestLine(h.rel_path, Number(h.start_line))) }))
        .sort((a, b) => b.score - a.score || a.h.rel_path.localeCompare(b.h.rel_path) || a.h.start_line - b.h.start_line);
      const best = ranked[0]!.h;
      const uniqueOthers = ranked
        .slice(1)
        .filter((x) => `${x.h.rel_path}:${x.h.start_line}` !== `${best.rel_path}:${best.start_line}`);
      if (uniqueOthers.length > 0) {
        const preview = ranked
          .slice(0, 4)
          .map((x) => `${x.h.rel_path}:${x.h.start_line} (${x.h.kind})`)
          .join(', ');
        ambiguities.push(`"${sym}" matched ${ranked.length}: ${preview}${ranked.length > 4 ? ', ...' : ''} — pass path#symbol to select`);
      }
      const ok = allowPath(best.rel_path);
      if (ok) resolvedRanges.push({ ...ok, ranges: [[Number(best.start_line), Number(best.end_line)]], fromSymbol: true });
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
        const normRanges = normalizeSliceRanges(s.ranges);
        if (ok && normRanges.length > 0) resolvedRanges.push({ ...ok, ranges: normRanges });
      }
    }
  }

  for (const req of resolvedRanges) {
    const span = req.ranges.map(([a, b]) => `${a}-${b}`).join(',');
    if (isCacheHit(req.abs, req.rel, span)) continue;
    emitted.push({
      text: formatFileRanges(req.abs, req.rel, req.ranges, req.fromSymbol ? 'symbol' : 'slice', force),
      label: `${req.rel}:${span}`,
      cache: { abs: req.abs, rel: req.rel, span },
    });
  }

  const notices: string[] = [];
  if (blockedSecrets.length > 0) notices.push(`[blocked secret env file(s): ${blockedSecrets.join(', ')}]`);
  if (deduped.length > 0) notices.push(`[unchanged since earlier read: ${deduped.join(', ')}; pass force: true to re-emit]`);
  if (ambiguities.length > 0) notices.push(`[ambiguity: ${ambiguities.join(' | ')}]`);
  if (generatedSkipped.length > 0) notices.push(`[skipped ${generatedSkipped.length} generated/ignored file(s): ${generatedSkipped.join(', ')}; pass includeGenerated: true to read]`);
  if (missingItems.length > 0) notices.push(`[not found: ${missingItems.join(', ')}]`);

  if (emitted.length === 0) {
    return {
      text: notices.join('\n') || 'No slices requested.',
      isError: blockedSecrets.length > 0 && generatedSkipped.length === 0 && missingItems.length === 0 && deduped.length === 0,
    };
  }

  const defaultCap = READ_SLICES_SAFE_DEFAULT_BYTES;
  const maxAllowed = emitted.length >= 2 ? READ_SLICES_BATCH_MAX_BYTES : TOOL_HARD_MAX_BYTES;
  const cap =
    typeof input.maxChars === 'number' && Number.isFinite(input.maxChars) && input.maxChars > 256
      ? Math.min(Math.trunc(input.maxChars), maxAllowed)
      : defaultCap;
  const sections = emitted.map((e) => e.text);
  const combined = notices.length > 0 ? `${sections.join('\n\n')}\n${notices.join('\n')}` : sections.join('\n\n');
  if (utf8Bytes(combined) > cap) {
    const estReserve = Math.min(200, Math.floor(cap / 4));
    const rawHead = sliceUtf8(combined, Math.max(128, cap - estReserve));
    let head = rawHead;
    if (rawHead.length < combined.length) {
      const lastNl = rawHead.lastIndexOf('\n');
      if (lastNl > Math.floor(rawHead.length * 0.5)) {
        head = rawHead.slice(0, lastNl);
      }
    }
    const headBytes = utf8Bytes(head);
    const omittedLabels: string[] = [];
    // Only cache entries that fit completely before the truncation cut so clipped files never need force:true.
    let offset = 0;
    for (const e of emitted) {
      const len = utf8Bytes(e.text);
      if (offset + len <= headBytes) {
        if (e.cache) markEmitted(e.cache.abs, e.cache.rel, e.cache.span);
      } else if (offset >= headBytes && e.label) {
        omittedLabels.push(e.label);
      }
      offset += len + 2;
    }
    const resumeAt = findTruncateResumePointer(head);
    const formatNotice = (omittedPart: string): string =>
      resumeAt
        ? `\n... [truncated <= ${cap} B; continue at ${resumeAt}${omittedPart}]`
        : `\n... [truncated to <= ${cap} B${omittedPart}]`;
    let omittedPart = '';
    if (omittedLabels.length > 0) {
      const shown = omittedLabels.slice(0, 3).join(', ');
      const extra = omittedLabels.length > 3 ? ` +${omittedLabels.length - 3} more` : '';
      omittedPart = `; omitted: ${shown}${extra}; split >200L across parallel calls`;
    }
    let notice = formatNotice(omittedPart);
    if (headBytes + utf8Bytes(notice) > cap && omittedLabels.length > 0) {
      notice = formatNotice(`; +${omittedLabels.length} omitted; parallelize >200L`);
    }
    if (headBytes + utf8Bytes(notice) > cap) {
      return { text: enforceByteBudget(combined, cap, notice), isError: false };
    }
    return { text: `${head}${notice}`, isError: false };
  }
  for (const e of emitted) {
    if (e.cache) markEmitted(e.cache.abs, e.cache.rel, e.cache.span);
  }
  return { text: combined, isError: false };
}
