import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { runApplyEdits, type ApplyEditsInput, type FileEdit } from '../adapters/agy-fast.js';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { runArchCheck } from '../checks/engine.js';
import { runDefaultChecks } from '../checks/rules-default.js';
import { checkBesraConfigTamper, findUnreasonedSuppressions } from '../cli/guard.js';
import { APPLY_EDITS_MAX_BYTES, READ_SLICES_SAFE_DEFAULT_BYTES, enforceByteBudget, utf8Bytes } from '../core/budget.js';
import { getUndoDir, isSecretEnvFile, normalizeRepoRoot, resolveSafeRepoPath, toPosixRelPath } from '../core/paths.js';
import { syncTouchedFiles } from '../core/sync.js';
import { computeAstRenameHunks } from './ast-rename.js';
import { detectProjectCheckProviders, runChecksTool } from './run-checks.js';

export interface BesraEditHunk {
  target?: string;
  replacement: string;
  startLine?: number;
  endLine?: number;
  firstLine?: string;
  lastLine?: string;
  replaceAll?: boolean;
  wholeWord?: boolean;
  astRename?: boolean;
  includePattern?: string;
  excludePattern?: string;
  skipUnmatched?: boolean;
}

export interface BesraFileEdit {
  path: string;
  paths?: string[];
  hunks?: BesraEditHunk[];
  create?: string;
  overwrite?: boolean;
}

export interface BesraApplyEditsInput extends Omit<ApplyEditsInput, 'edits' | 'verify'> {
  edits: string | BesraFileEdit[];
  verify?: ApplyEditsInput['verify'] | boolean;
}

type BesraVerifyMode = 'auto' | 'affectedTests' | 'compile' | 'all' | 'arch';

function parseBesraVerifyMode(rawVerify: unknown): BesraVerifyMode | null {
  if (rawVerify === true) return 'auto';
  if (typeof rawVerify !== 'string') return null;
  const norm = rawVerify.trim().toLowerCase();
  if (norm === 'auto') return 'auto';
  if (norm === 'affected' || norm === 'affectedtests') return 'affectedTests';
  if (norm === 'compile') return 'compile';
  if (norm === 'compile+affectedtests' || norm === 'affectedtests+compile' || norm === 'all') return 'all';
  if (norm === 'arch' || norm === 'archcheck') return 'arch';
  return null;
}

interface FileSnapshot {
  relPath: string;
  existed: boolean;
  beforeBase64: string | null;
}

interface UndoPayload {
  version: 1;
  undoId: string;
  createdAt: string;
  repoRoot: string;
  files: FileSnapshot[];
}

const UNDO_MARKER = '# BESRA_UNDO_V1 ';

function makeUndoId(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const rand = crypto.randomBytes(3).toString('hex');
  return `${stamp}-${rand}`;
}

function normalizeHunkObject(item: Record<string, unknown>, defaultReplaceAll = false): BesraEditHunk {
  // Tolerate models passing numeric firstLine/lastLine in place of startLine/endLine.
  const startLine =
    typeof item.startLine === 'number'
      ? item.startLine
      : typeof item.firstLine === 'number'
        ? item.firstLine
        : undefined;
  const endLine =
    typeof item.endLine === 'number'
      ? item.endLine
      : typeof item.lastLine === 'number'
        ? item.lastLine
        : startLine;
  return {
    ...(typeof item.target === 'string' ? { target: item.target } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(typeof item.firstLine === 'string' ? { firstLine: item.firstLine } : {}),
    ...(typeof item.lastLine === 'string' ? { lastLine: item.lastLine } : {}),
    ...(typeof item.replaceAll === 'boolean'
      ? { replaceAll: item.replaceAll }
      : defaultReplaceAll
        ? { replaceAll: true }
        : {}),
    ...(typeof item.wholeWord === 'boolean' ? { wholeWord: item.wholeWord } : {}),
    ...(typeof item.astRename === 'boolean' ? { astRename: item.astRename } : {}),
    ...(typeof item.includePattern === 'string' && item.includePattern.length > 0 ? { includePattern: item.includePattern } : {}),
    ...(typeof item.excludePattern === 'string' && item.excludePattern.length > 0 ? { excludePattern: item.excludePattern } : {}),
    ...(typeof item.skipUnmatched === 'boolean' ? { skipUnmatched: item.skipUnmatched } : {}),
    replacement: typeof item.replacement === 'string' ? item.replacement : '',
  };
}

function normalizeEditEntries(items: unknown[]): BesraFileEdit[] {
  const out: BesraFileEdit[] = [];
  const byPath = new Map<string, BesraFileEdit>();
  const pushHunks = (filePath: string, hunks: BesraEditHunk[]): void => {
    const existing = byPath.get(filePath);
    if (existing && existing.hunks) {
      existing.hunks.push(...hunks);
    } else {
      const entry: BesraFileEdit = { path: filePath, hunks: [...hunks] };
      byPath.set(filePath, entry);
      out.push(entry);
    }
  };

  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;

    // Expand multi-file batch rename/replace entries: { paths: [...], target, replacement, replaceAll?, wholeWord? }
    if (Array.isArray(item.paths) && item.paths.length > 0) {
      const pathList = item.paths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0);
      const hunks: BesraEditHunk[] = Array.isArray(item.hunks)
        ? (item.hunks as unknown[])
            .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === 'object'))
            .map((h) => normalizeHunkObject(h, true))
        : [normalizeHunkObject(item, true)];
      for (const fp of pathList) {
        pushHunks(fp, hunks);
      }
      continue;
    }

    const filePath = typeof item.path === 'string' ? item.path : '';
    const isFlatHunk =
      !Array.isArray(item.hunks) &&
      item.create === undefined &&
      (typeof item.replacement === 'string' ||
        typeof item.target === 'string' ||
        typeof item.startLine === 'number' ||
        typeof item.firstLine === 'number');
    if (isFlatHunk && filePath) {
      pushHunks(filePath, [normalizeHunkObject(item, false)]);
    } else {
      const entry = rawItem as BesraFileEdit;
      if (entry.path && Array.isArray(entry.hunks)) {
        const normalizedHunks = (entry.hunks as unknown[])
          .filter((h): h is Record<string, unknown> => Boolean(h && typeof h === 'object'))
          .map((h) => normalizeHunkObject(h, false));
        pushHunks(entry.path, normalizedHunks);
      } else {
        out.push(entry);
      }
    }
  }
  return out;
}

function parseEditEntries(raw: BesraApplyEditsInput['edits']): BesraFileEdit[] | null {
  if (Array.isArray(raw)) return normalizeEditEntries(raw);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? normalizeEditEntries(parsed) : null;
    } catch {
      return null;
    }
  }
  return null;
}

function writeUndoPatchFile(
  undoId: string,
  repoRoot: string,
  snapshots: FileSnapshot[],
  env?: NodeJS.ProcessEnv,
): string {
  const undoDir = getUndoDir(env);
  fs.mkdirSync(undoDir, { recursive: true });
  const patchPath = path.join(undoDir, `${undoId}.patch`);

  const headerLines: string[] = [
    `# Besra undo patch: ${undoId}`,
    `# Repo: ${repoRoot}`,
    `# Files: ${snapshots.length}`,
  ];
  for (const snap of snapshots) {
    const abs = path.join(repoRoot, snap.relPath);
    const afterExists = fs.existsSync(abs);
    const status = !snap.existed && afterExists ? 'created' : snap.existed && !afterExists ? 'deleted' : 'modified';
    headerLines.push(`--- a/${snap.relPath} (${status})`);
    headerLines.push(`+++ b/${snap.relPath}`);
  }

  const payload: UndoPayload = {
    version: 1,
    undoId,
    createdAt: new Date().toISOString(),
    repoRoot,
    files: snapshots,
  };
  const content = `${headerLines.join('\n')}\n${UNDO_MARKER}${JSON.stringify(payload)}\n`;
  fs.writeFileSync(patchPath, content, 'utf8');
  return patchPath;
}

function normLineForMatch(line: string): string {
  return line.trim().replace(/\s+/g, ' ').toLowerCase();
}

function tokenizeLine(line: string): Set<string> {
  return new Set(
    normLineForMatch(line)
      .split(/[^a-z0-9_]+/)
      .filter((t) => t.length >= 2),
  );
}

/**
 * Finds the closest <= 12-line window inside fileContent to a mismatched edit target,
 * capped at <= 500 UTF-8 bytes so the agent can correct the hunk on the next turn
 * without burning a separate read_file call.
 */
export function findClosestMatchWindow(
  fileContent: string,
  target: string,
  windowSize = 12,
  maxBytes = 500,
): { startLine: number; endLine: number; snippet: string } | null {
  const fileLines = fileContent.split(/\r?\n/);
  const targetLines = target.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (fileLines.length === 0 || targetLines.length === 0) return null;

  const anchor = targetLines[0]!;
  const anchorNorm = normLineForMatch(anchor);
  const anchorTokens = tokenizeLine(anchor);
  const targetAllTokens = tokenizeLine(targetLines.join(' '));

  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < fileLines.length; i++) {
    const line = fileLines[i]!;
    const ln = normLineForMatch(line);
    if (!ln) continue;
    let score = 0;
    if (ln === anchorNorm) score += 10;
    else if (ln.includes(anchorNorm) || anchorNorm.includes(ln)) score += 6;
    const lt = tokenizeLine(line);
    for (const tok of lt) {
      if (anchorTokens.has(tok)) score += 2;
      else if (targetAllTokens.has(tok)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  const half = Math.floor(windowSize / 2);
  let startIdx = Math.max(0, bestIdx - Math.min(2, half));
  let endIdx = Math.min(fileLines.length - 1, startIdx + windowSize - 1);
  if (endIdx - startIdx + 1 < windowSize) {
    startIdx = Math.max(0, endIdx - windowSize + 1);
  }

  const rendered: string[] = [];
  let bytes = 0;
  for (let i = startIdx; i <= endIdx; i++) {
    const lineText = `L${i + 1}: ${fileLines[i]!}`;
    const lineBytes = utf8Bytes(lineText) + 1;
    if (rendered.length > 0 && bytes + lineBytes > maxBytes) {
      endIdx = i - 1;
      break;
    }
    rendered.push(lineText);
    bytes += lineBytes;
  }

  return {
    startLine: startIdx + 1,
    endLine: Math.max(startIdx + 1, endIdx + 1),
    snippet: rendered.join('\n'),
  };
}

/**
 * Resolves anchored line-range hunks ({ startLine, endLine, firstLine, lastLine?, replacement })
 * into exact verbatim `target` slices preserving original EOL so callers avoid echoing full blocks.
 */
async function resolveAnchoredHunks(
  entries: readonly BesraFileEdit[],
  beforeTexts: ReadonlyMap<string, string>,
  repoRoot: string,
): Promise<{ resolved: FileEdit[] } | { error: string }> {
  const resolved: FileEdit[] = [];
  const isMultiFile = entries.length > 1;

  for (const entry of entries) {
    if (!entry?.hunks || entry.hunks.length === 0) {
      resolved.push(entry as FileEdit);
      continue;
    }
    let relPath: string;
    try {
      relPath = toPosixRelPath(repoRoot, resolveSafeRepoPath(repoRoot, entry.path));
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
    const content = beforeTexts.get(relPath);
    const eol = content?.includes('\r\n') ? '\r\n' : '\n';
    const fileLines = content !== undefined ? content.split(/\r?\n/) : [];
    const outHunks: NonNullable<FileEdit['hunks']> = [];

    for (const h of entry.hunks) {
      if (typeof h.target === 'string' && h.target.length > 0) {
        if (h.astRename && content !== undefined) {
          let incRe: RegExp | null = null;
          let excRe: RegExp | null = null;
          try {
            if (h.includePattern) incRe = new RegExp(h.includePattern);
            if (h.excludePattern) excRe = new RegExp(h.excludePattern);
          } catch (reErr) {
            return { error: `Invalid includePattern/excludePattern regex in "${relPath}": ${reErr instanceof Error ? reErr.message : String(reErr)}` };
          }
          const astHunks = await computeAstRenameHunks(relPath, content, h.target, h.replacement, {
            isMultiFile,
            includeRe: incRe,
            excludeRe: excRe,
          });
          for (const ah of astHunks) {
            outHunks.push(ah);
          }
          const allowSkip = h.skipUnmatched ?? true;
          if (astHunks.length === 0 && !allowSkip) {
            return { error: `AST rename target "${h.target}" had no matching symbol references in "${relPath}".` };
          }
          continue;
        }
        if ((h.wholeWord || h.includePattern || h.excludePattern) && content !== undefined) {
          let incRe: RegExp | null = null;
          let excRe: RegExp | null = null;
          try {
            if (h.includePattern) incRe = new RegExp(h.includePattern);
            if (h.excludePattern) excRe = new RegExp(h.excludePattern);
          } catch (reErr) {
            return { error: `Invalid includePattern/excludePattern regex in "${relPath}": ${reErr instanceof Error ? reErr.message : String(reErr)}` };
          }
          const escaped = h.target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const matchRe = h.wholeWord
            ? new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, h.replaceAll ? 'g' : '')
            : new RegExp(escaped, h.replaceAll ? 'g' : '');
          let matchedAny = false;
          for (let li = 0; li < fileLines.length; li++) {
            const origLine = fileLines[li]!;
            if (incRe && !incRe.test(origLine)) continue;
            if (excRe && excRe.test(origLine)) continue;
            const nextLine = origLine.replace(matchRe, () => h.replacement);
            if (nextLine !== origLine) {
              matchedAny = true;
              outHunks.push({
                target: origLine,
                replacement: nextLine,
                startLine: li + 1,
                endLine: li + 1,
              });
              if (!h.replaceAll) break;
            }
          }
          const allowSkip = h.skipUnmatched ?? Boolean(h.includePattern || h.excludePattern);
          if (!matchedAny && !allowSkip) {
            return { error: `Target "${h.target}" not found in "${relPath}" (wholeWord=${Boolean(h.wholeWord)}).` };
          }
          continue;
        }
        outHunks.push({
          target: h.target,
          replacement: h.replacement,
          startLine: h.startLine,
          endLine: h.endLine,
          replaceAll: h.replaceAll,
        });
        continue;
      }

      if (
        content === undefined ||
        typeof h.startLine !== 'number' ||
        typeof h.endLine !== 'number' ||
        (typeof h.firstLine !== 'string' && h.endLine - h.startLine > 20)
      ) {
        return { error: `Hunk in "${relPath}" requires either "target" or (startLine, endLine, firstLine).` };
      }

      const startIdx = Math.max(0, Math.trunc(h.startLine) - 1);
      const endIdx = Math.min(fileLines.length - 1, Math.trunc(h.endLine) - 1);
      if (startIdx > endIdx || startIdx >= fileLines.length) {
        const probe = typeof h.firstLine === 'string' ? h.firstLine : h.replacement.split(/\r?\n/)[0] ?? '';
        const win = probe ? findClosestMatchWindow(content, probe, 12, 500) : null;
        const hint = win ? `\n[closest-match ${relPath}:${win.startLine}-${win.endLine}]\n${win.snippet}` : '';
        return { error: `Anchored range ${h.startLine}-${h.endLine} out of bounds for "${relPath}" (${fileLines.length} lines).${hint}` };
      }

      if (typeof h.firstLine === 'string') {
        const actualFirst = fileLines[startIdx]!.trim();
        const expectedFirst = h.firstLine.trim();
        const actualLast = fileLines[endIdx]!.trim();
        const expectedLast = h.lastLine !== undefined ? h.lastLine.trim() : null;

        if (actualFirst !== expectedFirst || (expectedLast !== null && actualLast !== expectedLast)) {
          const probeTarget = expectedLast !== null && actualFirst === expectedFirst ? h.lastLine! : h.firstLine;
          const win = findClosestMatchWindow(content, probeTarget, 12, 500);
          const hint = win ? `\n[closest-match ${relPath}:${win.startLine}-${win.endLine}]\n${win.snippet}` : '';
          return {
            error: `Anchor mismatch in "${relPath}" at lines ${h.startLine}-${h.endLine} (expected first="${expectedFirst}"${expectedLast !== null ? `, last="${expectedLast}"` : ''}; got first="${actualFirst}", last="${actualLast}").${hint}`,
          };
        }
      }

      const verbatimTarget = fileLines.slice(startIdx, endIdx + 1).join(eol);
      outHunks.push({
        target: verbatimTarget,
        replacement: h.replacement.replace(/\r?\n/g, eol),
        startLine: h.startLine,
        endLine: h.endLine,
      });
    }

    if (outHunks.length === 0 && entry.create === undefined) {
      continue;
    }
    resolved.push({
      path: entry.path,
      hunks: outHunks,
      create: entry.create,
      overwrite: entry.overwrite,
    });
  }

  return { resolved };
}

function buildMismatchHint(
  repoRoot: string,
  entries: FileEdit[] | null,
  beforeTexts: ReadonlyMap<string, string>,
): string {
  if (!entries) return '';
  for (const entry of entries) {
    if (!entry?.hunks || entry.hunks.length === 0) continue;
    let relPath: string;
    try {
      relPath = toPosixRelPath(repoRoot, resolveSafeRepoPath(repoRoot, entry.path));
    } catch {
      continue;
    }
    const content = beforeTexts.get(relPath);
    if (content === undefined) continue;
    const normContent = content.replace(/\r\n/g, '\n');
    for (const hunk of entry.hunks) {
      if (!hunk?.target) continue;
      const normTarget = hunk.target.replace(/\r\n/g, '\n');
      if (!normContent.includes(normTarget)) {
        const win = findClosestMatchWindow(normContent, normTarget, 12, 500);
        if (win) {
          return `\n[closest-match ${relPath}:${win.startLine}-${win.endLine}]\n${win.snippet}`;
        }
      }
    }
  }
  return '';
}

function computeLineChurn(before: string, after: string): { added: number; removed: number } {
  const bLines = before.length === 0 ? [] : before.split(/\r?\n/);
  const aLines = after.length === 0 ? [] : after.split(/\r?\n/);
  const bCounts = new Map<string, number>();
  for (const l of bLines) bCounts.set(l, (bCounts.get(l) ?? 0) + 1);
  let common = 0;
  for (const l of aLines) {
    const c = bCounts.get(l) ?? 0;
    if (c > 0) {
      bCounts.set(l, c - 1);
      common++;
    }
  }
  return {
    added: Math.max(0, aLines.length - common),
    removed: Math.max(0, bLines.length - common),
  };
}

function detectUnusedNewPrivateHelpers(
  beforeTexts: ReadonlyMap<string, string>,
  afterTexts: ReadonlyMap<string, string>,
): string[] {
  const allAfter = [...afterTexts.values()].join('\n');
  const unused: string[] = [];
  const fnRe = /(?:^|\n)\s*(?:function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(|private\s+(?:function\s+|def\s+|fn\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(|def\s+(_[A-Za-z0-9_]+)\s*\()/g;

  for (const [rel, after] of afterTexts.entries()) {
    const before = beforeTexts.get(rel) ?? '';
    fnRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = fnRe.exec(after)) !== null) {
      const name = m[1] ?? m[2] ?? m[3];
      if (!name || name.length < 4) continue;
      const lineStart = after.lastIndexOf('\n', m.index) + 1;
      const linePrefix = after.slice(lineStart, m.index + m[0].length);
      if (/\bexport\b/.test(linePrefix)) continue;
      if (new RegExp(`\\b${name}\\b`).test(before)) continue;
      const occ = allAfter.match(new RegExp(`\\b${name}\\b`, 'g'))?.length ?? 0;
      if (occ <= 1 && !unused.includes(name)) {
        unused.push(name);
      }
    }
  }
  return unused.slice(0, 3);
}

async function computeDeltaSummary(
  repoRoot: string,
  relPaths: readonly string[],
  env?: NodeJS.ProcessEnv,
  beforeRuleCounts?: ReadonlyMap<string, number> | null,
): Promise<string> {
  if (relPaths.length === 0) return 'clean';
  const report = await runArchCheck(repoRoot, {
    scope: 'changed',
    changedFiles: relPaths,
    env,
  });
  if (!beforeRuleCounts) return report.deltaLine;
  const afterCounts = new Map<string, number>();
  for (const f of report.findings) {
    afterCounts.set(f.rule, (afterCounts.get(f.rule) ?? 0) + 1);
  }
  const newParts: string[] = [];
  let preExisting = 0;
  for (const [rule, after] of afterCounts.entries()) {
    const before = beforeRuleCounts.get(rule) ?? 0;
    if (after > before) newParts.push(`+${after - before} ${rule}`);
    preExisting += Math.min(after, before);
  }
  if (newParts.length === 0) {
    return preExisting > 0 ? `clean (0 new; ${preExisting} pre-existing)` : 'clean';
  }
  return preExisting > 0 ? `${newParts.join(', ')} (${preExisting} pre-existing)` : newParts.join(', ');
}

function isDocsOrCommentOnlyDiff(
  touchedRelPaths: readonly string[],
  beforeTexts: ReadonlyMap<string, string>,
  afterTexts: ReadonlyMap<string, string>,
): boolean {
  if (touchedRelPaths.length === 0) return false;
  const docRe = /\.(?:md|markdown|rst|txt|adoc)$/i;
  const hashRe = /\.(?:py|pyi|sh|bash|zsh|rb|pl|ps1|psm1|r|ya?ml|toml|cmake|mk)$/i;
  const strip = (text: string, hash: boolean): string[] =>
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((t) => t && !t.startsWith('//') && !t.startsWith('/*') && !t.startsWith('*') && !t.startsWith('*/') && !t.startsWith('--') && (!hash || !t.startsWith('#')));
  for (const rel of touchedRelPaths) {
    if (docRe.test(rel)) continue;
    const hash = hashRe.test(rel);
    const a = strip(beforeTexts.get(rel) ?? '', hash);
    const b = strip(afterTexts.get(rel) ?? '', hash);
    if (a.length !== b.length || a.some((ln, i) => ln !== b[i])) return false;
  }
  return true;
}

export async function runApplyEditsTool(
  input: BesraApplyEditsInput,
  opts?: { defaultCwd?: string; env?: NodeJS.ProcessEnv },
): Promise<{ text: string; isError: boolean; undoId?: string }> {
  const repoRoot = normalizeRepoRoot(input.cwd ?? opts?.defaultCwd ?? process.cwd());
  const rawEntries = parseEditEntries(input.edits);

  // Single disk read per file — reused for snapshot, anchor resolution, mismatch hints, and churn.
  const snapshots: FileSnapshot[] = [];
  const beforeTexts = new Map<string, string>();
  const touchedRelPaths: string[] = [];
  if (rawEntries) {
    const seen = new Set<string>();
    for (const entry of rawEntries) {
      if (!entry || typeof entry.path !== 'string' || !entry.path.trim()) continue;
      let absPath: string;
      let relPath: string;
      try {
        absPath = resolveSafeRepoPath(repoRoot, entry.path);
        relPath = toPosixRelPath(repoRoot, absPath);
      } catch (err) {
        return {
          text: err instanceof Error ? err.message : String(err),
          isError: true,
        };
      }
      if (isSecretEnvFile(relPath)) {
        return {
          text: `Besra blocked write to secret env file "${relPath}". Use .env.example instead.`,
          isError: true,
        };
      }
      if (seen.has(relPath)) continue;
      seen.add(relPath);
      touchedRelPaths.push(relPath);
      if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
        const buf = fs.readFileSync(absPath);
        snapshots.push({
          relPath,
          existed: true,
          beforeBase64: buf.toString('base64'),
        });
        beforeTexts.set(relPath, buf.toString('utf8'));
      } else {
        snapshots.push({ relPath, existed: false, beforeBase64: null });
        beforeTexts.set(relPath, '');
      }
    }
  }

  const astRenamePairs: Array<{ target: string; replacement: string }> = [];
  const seenRenameKey = new Set<string>();
  let isPureRenameOnly = Boolean(rawEntries && rawEntries.length > 0);
  if (rawEntries) {
    for (const entry of rawEntries) {
      if (!entry || entry.create !== undefined || !Array.isArray(entry.hunks) || entry.hunks.length === 0) {
        isPureRenameOnly = false;
        continue;
      }
      for (const h of entry.hunks) {
        const isRen = Boolean(h.astRename) || (Boolean(h.wholeWord) && Boolean(h.replaceAll));
        if (!isRen) isPureRenameOnly = false;
        if (h.astRename && typeof h.target === 'string' && h.target.trim() && h.target !== h.replacement) {
          const k = `${h.target}\0${h.replacement}`;
          if (!seenRenameKey.has(k)) {
            seenRenameKey.add(k);
            astRenamePairs.push({ target: h.target, replacement: h.replacement });
          }
        }
      }
    }
  }

  let resolvedEntries: FileEdit[] | null = null;
  if (rawEntries) {
    const anchRes = await resolveAnchoredHunks(rawEntries, beforeTexts, repoRoot);
    if ('error' in anchRes) {
      return {
        text: enforceByteBudget(anchRes.error, APPLY_EDITS_MAX_BYTES),
        isError: true,
      };
    }
    resolvedEntries = anchRes.resolved;
  }

  // In-engine anti-tamper: protect .besra.json & .besra/decisions.md even when client hooks are off.
  if (rawEntries) {
    for (const entry of rawEntries) {
      if (!entry || typeof entry.path !== 'string') continue;
      let relPath: string;
      try {
        relPath = toPosixRelPath(repoRoot, resolveSafeRepoPath(repoRoot, entry.path));
      } catch {
        continue;
      }
      const prevRaw = beforeTexts.get(relPath) ?? '';
      const candidateText =
        typeof entry.create === 'string'
          ? entry.create
          : (entry.hunks ?? []).map((h) => h.replacement).join('\n');
      if (relPath === '.besra.json' && prevRaw && candidateText) {
        const err = checkBesraConfigTamper(prevRaw, candidateText);
        if (err) return { text: err, isError: true };
      }
      if (relPath === '.besra/decisions.md' && prevRaw && typeof entry.create === 'string') {
        const prevCount = (prevRaw.match(/^##\s+.+$/gm) ?? []).length;
        const nextCount = (entry.create.match(/^##\s+.+$/gm) ?? []).length;
        if (nextCount < prevCount) {
          return { text: 'Besra blocked deleting section(s) from .besra/decisions.md.', isError: true };
        }
      }
    }
  }

  // Strict all-or-nothing atomicity by default.
  if (resolvedEntries !== null && resolvedEntries.length === 0) {
    return {
      text: 'No matching edits applied (0 hunks matched).',
      isError: false,
    };
  }
  let beforeRuleCounts: Map<string, number> | null = null;
  if (!input.dryRun && touchedRelPaths.length > 0 && !isPureRenameOnly) {
    try {
      const preStore = openRepoStore(repoRoot, { env: opts?.env });
      const hasFiles = Boolean(preStore.db.prepare('SELECT 1 FROM files LIMIT 1').get());
      if (hasFiles) {
        const preFindings = runDefaultChecks(preStore, new Set(touchedRelPaths));
        beforeRuleCounts = new Map<string, number>();
        for (const f of preFindings) {
          beforeRuleCounts.set(f.rule, (beforeRuleCounts.get(f.rule) ?? 0) + 1);
        }
      }
    } catch {
      beforeRuleCounts = null;
    }
  }
  const besraVerifyMode = parseBesraVerifyMode(input.verify);
  const res = await runApplyEdits({
    ...input,
    edits: resolvedEntries ?? (input.edits as ApplyEditsInput['edits']),
    cwd: repoRoot,
    bestEffort: Boolean(input.bestEffort),
    verify: besraVerifyMode ? undefined : (input.verify as ApplyEditsInput['verify']),
  });

  if (res.isError) {
    const hint = buildMismatchHint(repoRoot, resolvedEntries, beforeTexts);
    const baseText = hint
      ? res.text.replace(/\n  Closest match near line \d+[\s\S]*?(?=\n- |$)/g, '')
      : res.text;
    return {
      text: enforceByteBudget(`${baseText}${hint}`, APPLY_EDITS_MAX_BYTES),
      isError: true,
    };
  }

  if (input.dryRun || touchedRelPaths.length === 0) {
    return {
      text: enforceByteBudget(res.text, APPLY_EDITS_MAX_BYTES),
      isError: false,
    };
  }

  const afterTexts = new Map<string, string>();
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const rel of touchedRelPaths) {
    const abs = path.join(repoRoot, rel);
    const after = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, 'utf8') : '';
    afterTexts.set(rel, after);
    const c = computeLineChurn(beforeTexts.get(rel) ?? '', after);
    totalAdded += c.added;
    totalRemoved += c.removed;
  }

  const netLoc = totalAdded - totalRemoved;
  const advisories: string[] = [];
  if (netLoc > 150) {
    advisories.push(`WARN: high churn (+${netLoc} net LOC)`);
  }
  const unusedHelpers = detectUnusedNewPrivateHelpers(beforeTexts, afterTexts);
  for (const h of unusedHelpers) {
    advisories.push(`WARN: unused helper ${h}`);
  }
  let newSuppressions = 0;
  for (const [rel, after] of afterTexts.entries()) {
    if (rel.endsWith('.md')) continue;
    const beforeCnt = findUnreasonedSuppressions(beforeTexts.get(rel) ?? '').length;
    const afterCnt = findUnreasonedSuppressions(after).length;
    if (afterCnt > beforeCnt) newSuppressions += afterCnt - beforeCnt;
  }
  if (newSuppressions > 0) {
    advisories.push(`WARN: ${newSuppressions} unreasoned suppression(s)`);
  }

  const undoId = makeUndoId();
  writeUndoPatchFile(undoId, repoRoot, snapshots, opts?.env);

  const syncT0 = performance.now();
  await syncTouchedFiles(repoRoot, touchedRelPaths, { env: opts?.env });
  const syncMs = Math.round(performance.now() - syncT0);

  let delta: string;
  if (isPureRenameOnly && totalAdded === totalRemoved) {
    const report = await runArchCheck(repoRoot, {
      scope: 'changed',
      changedFiles: touchedRelPaths,
      env: opts?.env,
    });
    const parseErrs = report.findings.filter((f) => f.rule === 'parse_error');
    delta = parseErrs.length > 0 ? `${parseErrs.length} parse_error` : 'clean';
  } else {
    delta = await computeDeltaSummary(repoRoot, touchedRelPaths, opts?.env, beforeRuleCounts);
  }

  const renameNotes: string[] = [];
  if (astRenamePairs.length > 0) {
    try {
      const store = openRepoStore(repoRoot, { env: opts?.env });
      const touchedSet = new Set(touchedRelPaths.map((p) => p.replaceAll('\\', '/')));
      for (const pair of astRenamePairs.slice(0, 3)) {
        const rows = store.db
          .prepare(
            `SELECT DISTINCT f.rel_path FROM symbols s JOIN files f ON f.id = s.file_id
             WHERE s.name = ? LIMIT 10`,
          )
          .all(pair.target) as Array<{ rel_path: string }>;
        const remaining = rows.map((r) => r.rel_path).filter((p) => !touchedSet.has(p)).slice(0, 5);
        if (remaining.length === 0) {
          renameNotes.push(`astRename(${pair.target}->${pair.replacement}): 0 remaining defs (skip re-grep)`);
        } else {
          renameNotes.push(`astRename(${pair.target}): ${remaining.length} other def(s) in ${remaining.join(', ')}`);
        }
      }
    } catch {
      // ignore rename check errors
    }
  }

  const renameStr = renameNotes.length > 0 ? ` | ${renameNotes.join(' | ')}` : '';
  const advisoryStr = advisories.length > 0 ? ` | ${advisories.join(' | ')}` : '';
  const providers = detectProjectCheckProviders(repoRoot);
  const runnableCompileIds = providers
    .filter((p) => p.kind === 'compile' && (p.id !== 'tsc' || fs.existsSync(path.join(repoRoot, 'node_modules', 'typescript'))))
    .map((p) => p.id);
  const testIds = providers.filter((p) => p.kind === 'test').map((p) => p.id);
  const verifyHint =
    !besraVerifyMode && runnableCompileIds.length > 0
      ? ` | verify: run_checks({compile:true,affectedTests:true}) [runs ${runnableCompileIds.join('+')}+tests, or verify:"auto" on final edit; skip shell]`
      : !besraVerifyMode && (testIds.length > 0 || providers.length > 0)
        ? ` | verify: run_checks({affectedTests:true}) [runs ${testIds.join('+') || 'tests'}, or verify:"auto" on final edit; skip shell]`
        : '';

  const footer = `\n[delta] +${totalAdded}/-${totalRemoved} LOC (${touchedRelPaths.length} files) | ${delta}${renameStr}${advisoryStr}${verifyHint} | synced ${syncMs} ms | undo: besra undo ${undoId}`;
  if (besraVerifyMode) {
    if (besraVerifyMode === 'auto' && isDocsOrCommentOnlyDiff(touchedRelPaths, beforeTexts, afterTexts)) {
      const verifyBlock = '\n[verify PASS]\nverify(auto): skipped (docs/comment-only diff)';
      return {
        text: enforceByteBudget(`${res.text}${footer}${verifyBlock}`, READ_SLICES_SAFE_DEFAULT_BYTES),
        isError: false,
        undoId,
      };
    }
    const runCompile =
      besraVerifyMode === 'compile' ||
      besraVerifyMode === 'all' ||
      (besraVerifyMode === 'auto' && runnableCompileIds.length > 0);
    const runAffected =
      besraVerifyMode === 'affectedTests' ||
      besraVerifyMode === 'all' ||
      besraVerifyMode === 'auto';
    const runArch = besraVerifyMode === 'arch' ? { scope: 'changed' as const } : false;
    const verifyRes = await runChecksTool(
      { cwd: repoRoot, compile: runCompile, affectedTests: runAffected, archCheck: runArch, touchedFiles: touchedRelPaths },
      { defaultCwd: repoRoot, env: opts?.env },
    );
    let verifyBlock: string;
    if (verifyRes.isError) {
      verifyBlock = `\n[verify FAIL (edits kept on disk; undo: besra undo ${undoId})]\n${verifyRes.text}`;
    } else {
      const sumParts: string[] = [];
      let sawTestPass = false;
      const inlinePassRe = /\[PASS[^\]]*\]\s+([^\s(`:]+)[^\n]*/g;
      for (const m of verifyRes.text.matchAll(inlinePassRe)) {
        const lbl = m[1]!;
        const full = m[0];
        if (lbl.startsWith('affected-') || lbl === 'manifest-test') sawTestPass = true;
        let cntM = /Tests\s+(\d+)\s+passed\b/i.exec(full) ?? /(\d+)\s+passed\b/i.exec(full);
        if (!cntM && m.index !== undefined) {
          const nextSection = verifyRes.text.slice(m.index + full.length).split(/\n(?:##\s*\[|-\s*\[)/)[0] ?? '';
          cntM = /test result:\s*ok\.\s*(\d+)\s+passed\b/i.exec(nextSection) ?? /Tests\s+(\d+)\s+passed\b/i.exec(nextSection) ?? /(\d+)\s+passed\b/i.exec(nextSection);
        }
        const cleanLbl = lbl.replace(/^(?:compile|affected)-/, '');
        sumParts.push(cntM ? `${cleanLbl} ${cntM[1]} passed` : `${cleanLbl} PASS`);
      }
      if (!sawTestPass && /fallback py_compile PASS/i.test(verifyRes.text)) {
        sumParts.push('py_compile PASS (external pytest dep unavailable)');
        sawTestPass = true;
      }
      const tail =
        sumParts.length > 0
          ? sawTestPass
            ? ` verify(${besraVerifyMode}): ${sumParts.join(', ')} — no follow-up check needed`
            : ` verify(${besraVerifyMode}): ${sumParts.join(', ')}`
          : '';
      verifyBlock = `\n[verify PASS]${tail}\n${verifyRes.text}`;
    }
    return {
      text: enforceByteBudget(`${res.text}${footer}${verifyBlock}`, READ_SLICES_SAFE_DEFAULT_BYTES),
      isError: verifyRes.isError,
      undoId,
    };
  }
  return {
    text: enforceByteBudget(`${res.text}${footer}`, APPLY_EDITS_MAX_BYTES),
    isError: false,
    undoId,
  };
}

export async function undoPatch(
  undoId: string,
  opts?: { env?: NodeJS.ProcessEnv },
): Promise<{ repoRoot: string; restored: string[]; deleted: string[] }> {
  const safeId = undoId.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(safeId)) {
    throw new Error(`Invalid undo id: "${undoId}"`);
  }
  const patchPath = path.join(getUndoDir(opts?.env), `${safeId}.patch`);
  if (!fs.existsSync(patchPath)) {
    throw new Error(`Undo patch not found: ${patchPath}`);
  }
  const raw = fs.readFileSync(patchPath, 'utf8');
  const markerIdx = raw.lastIndexOf(UNDO_MARKER);
  if (markerIdx < 0) {
    throw new Error(`Corrupt undo patch (missing metadata marker): ${patchPath}`);
  }
  const jsonText = raw.slice(markerIdx + UNDO_MARKER.length).trim();
  const payload = JSON.parse(jsonText) as UndoPayload;
  if (payload.version !== 1 || !payload.repoRoot || !Array.isArray(payload.files)) {
    throw new Error(`Unsupported undo patch format: ${patchPath}`);
  }

  const restored: string[] = [];
  const deleted: string[] = [];
  const touched: string[] = [];

  for (const snap of payload.files) {
    const abs = resolveSafeRepoPath(payload.repoRoot, snap.relPath);
    touched.push(snap.relPath);
    if (snap.existed && snap.beforeBase64 !== null) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, Buffer.from(snap.beforeBase64, 'base64'));
      restored.push(snap.relPath);
    } else if (!snap.existed && fs.existsSync(abs)) {
      fs.unlinkSync(abs);
      deleted.push(snap.relPath);
    }
  }

  await syncTouchedFiles(payload.repoRoot, touched, { env: opts?.env });
  return { repoRoot: payload.repoRoot, restored, deleted };
}
