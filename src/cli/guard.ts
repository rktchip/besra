import * as fs from 'node:fs';
import * as path from 'node:path';
import { runArchCheck } from '../checks/engine.js';
import { isSecretEnvFile, normalizeRepoRoot, toPosixRelPath } from '../core/paths.js';
import { syncTouchedFiles } from '../core/sync.js';

export interface GuardDecision {
  decision: 'allow' | 'deny';
  reason?: string;
  hookSpecificOutput?: {
    hookEventName: 'PreToolUse';
    permissionDecision?: 'deny' | 'allow';
    permissionDecisionReason?: string;
    additionalContext?: string;
  };
}

interface HookPayload {
  tool_name?: string;
  toolName?: string;
  tool_input?: Record<string, unknown>;
  input?: Record<string, unknown>;
  args?: Record<string, unknown>;
}

const READ_WRITE_TOOLS = new Set([
  'read_file', 'view_file', 'edit_file', 'write_file', 'replace_file_content',
  'Read', 'Edit', 'Write', 'MultiEdit', 'StrReplace', 'Delete',
]);

function extractTargetPath(args: Record<string, unknown>): string | null {
  for (const key of ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'target_file']) {
    if (typeof args[key] === 'string' && args[key]!.trim()) return args[key]!.trim();
  }
  return null;
}

function extractReplacementTexts(args: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ['Content', 'content', 'Replacement', 'ReplacementContent', 'new_string', 'new_str']) {
    if (typeof args[key] === 'string') out.push(args[key]!);
  }
  for (const arrKey of ['Edits', 'edits']) {
    const arr = args[arrKey];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item && typeof item === 'object') {
          const rec = item as Record<string, unknown>;
          for (const key of ['Replacement', 'replacement', 'new_string', 'new_str']) {
            if (typeof rec[key] === 'string') out.push(rec[key]!);
          }
        }
      }
    }
  }
  return out;
}

function deny(reason: string): GuardDecision {
  return {
    decision: 'deny',
    reason,
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

const SUPPRESSION_RE = /(@ts-ignore|@ts-expect-error|eslint-disable(?:-next-line|-line)?|@Suppress\b|#\s*noqa\b|besra-ignore)(.*)$/i;
const RATIONALE_RE = /(?:--|:|because|reason\s*[:=])\s*[A-Za-z0-9]{2,}|\s+[A-Za-z][A-Za-z0-9_-]{3,}\s+[A-Za-z][A-Za-z0-9_-]{2,}/i;

/**
 * Shared single-source-of-truth scanner for lint/type/Besra suppressions lacking a trailing reason.
 */
export function findUnreasonedSuppressions(source: string): Array<{ line: number; snippet: string }> {
  const hits: Array<{ line: number; snippet: string }> = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/(?:@ts-ignore|@ts-expect-error|eslint-disable|@Suppress|#\s*noqa|besra-ignore)/i.test(line)) continue;
    const m = SUPPRESSION_RE.exec(line);
    if (!m) continue;
    const tail = (m[2] ?? '').replace(/\*\/\s*$|-->\s*$|"\s*\)\s*$|\)\s*$/, '').trim();
    if (!RATIONALE_RE.test(tail)) {
      hits.push({ line: i + 1, snippet: line.trim().slice(0, 100) });
    }
  }
  return hits;
}

/**
 * Shared anti-tamper validator for `.besra.json` (used by both PreToolUse guard and in-engine apply_edits).
 */
export function checkBesraConfigTamper(prevRaw: string, nextText: string): string | null {
  try {
    const prev = JSON.parse(prevRaw) as {
      profile?: string;
      ratchetMaxFindings?: number;
      optionalRules?: string[];
      ignore?: string[];
    };
    const next = JSON.parse(nextText) as typeof prev;
    if (prev.profile === 'strict' && next.profile !== 'strict') {
      return 'Besra guard blocked weakening .besra.json (cannot downgrade profile from "strict" to "solo").';
    }
    if (
      typeof prev.ratchetMaxFindings === 'number' &&
      (typeof next.ratchetMaxFindings !== 'number' || next.ratchetMaxFindings > prev.ratchetMaxFindings)
    ) {
      return `Besra guard blocked raising/removing ratchetMaxFindings (was ${prev.ratchetMaxFindings}).`;
    }
    if (Array.isArray(next.ignore) && next.ignore.some((p) => p === '*' || p === '**' || p === '**/*')) {
      return 'Besra guard blocked wildcard ignore rule in .besra.json.';
    }
    if (Array.isArray(prev.optionalRules) && Array.isArray(next.optionalRules)) {
      const removed = prev.optionalRules.filter((r) => !next.optionalRules!.includes(r));
      if (removed.length > 0) {
        return `Besra guard blocked disabling optionalRules: ${removed.join(', ')}.`;
      }
    }
  } catch {
    if (/"profile"\s*:\s*"strict"/.test(prevRaw) && /"profile"\s*:\s*"solo"/.test(nextText)) {
      return 'Besra guard blocked downgrading .besra.json profile from "strict" to "solo".';
    }
  }
  return null;
}

function checkDecisionsTamper(prevRaw: string, nextText: string): string | null {
  const prevHeadings = prevRaw.match(/^##\s+.+$/gm) ?? [];
  if (prevHeadings.length === 0) return null;
  const nextHeadings = nextText.match(/^##\s+.+$/gm) ?? [];
  if (nextHeadings.length < prevHeadings.length) {
    return 'Besra guard blocked deleting section(s) from .besra/decisions.md.';
  }
  return null;
}

function countLinesFast(filePath: string): number {
  try {
    const buf = fs.readFileSync(filePath);
    let count = 1;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) count++;
    return count;
  } catch {
    return 0;
  }
}

/**
 * Pragmatic PreToolUse anti-cheat, secret, and anti-grep seatbelt:
 * - Blocks reading/writing secret .env/.env.local files (allows .env.example/.sample/.template).
 * - Blocks weakening .besra.json or deleting .besra/decisions.md sections.
 * - Soft-nudges (or blocks with strict:true) full reads of >300-line files and unscoped repo-wide greps.
 */
export function evaluatePreToolGuard(
  payload: HookPayload,
  repoRoot: string = process.cwd(),
  opts?: { strict?: boolean },
): GuardDecision {
  const tool = payload.tool_name ?? payload.toolName ?? '';
  const args = payload.tool_input ?? payload.input ?? payload.args ?? {};
  const rawTarget = extractTargetPath(args);
  const strict = Boolean(opts?.strict);

  // Shell-level anti-tamper & secret guard (blocks cat .env, rm .besra.json, rm .besra/decisions.md)
  if (tool === 'Bash' || tool === 'run_command' || tool === 'shell' || tool === 'execute_command') {
    const cmd = String(args.command ?? args.CommandLine ?? args.cmd ?? '');
    if (cmd) {
      if (/(?:^|[\s"'=/\\])\.env(?:\.(?!example\b|sample\b|template\b)[a-z0-9_-]+)?(?=$|[\s"'|;&])/i.test(cmd)) {
        return deny('Besra guard blocked shell command accessing secret .env file. Use .env.example keys from arch_map(compact).');
      }
      if (/\b(?:rm|del|remove-item|unlink|mv|move-item|truncate|sed\s+-i)\b.*\.(?:besra\.json|besra[\\/]decisions\.md)\b/i.test(cmd) || />+\s*["']?[^"']*(?:\.besra\.json|\.besra[\\/]decisions\.md)/i.test(cmd)) {
        return deny('Besra guard blocked shell command modifying/deleting .besra.json or .besra/decisions.md.');
      }
      if (strict && /\bgit\s+commit\b.*(?:\s--no-verify\b|\s-n\b)/i.test(cmd)) {
        return deny('Besra guard blocked bypassing pre-commit verification (`git commit --no-verify`).');
      }
    }
  }

  // Anti-grep nudge for unscoped repo-wide grep calls
  if (tool === 'Grep' || tool === 'grep_search') {
    const hasScope = Boolean(args.path || args.Path || args.glob || args.Glob || args.SearchPath);
    if (!hasScope) {
      const msg = 'Unscoped repo-wide grep — prefer arch_map(target="...") or scoped batch_search({ queries }) first.';
      if (strict) return deny(msg);
      return {
        decision: 'allow',
        reason: msg,
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', additionalContext: msg },
      };
    }
  }

  if (rawTarget && (READ_WRITE_TOOLS.has(tool) || tool.includes('file') || tool.includes('edit'))) {
    if (isSecretEnvFile(rawTarget)) {
      return deny(`Besra guard blocked access to secret env file "${rawTarget}". Use .env.example keys from arch_map(compact).`);
    }

    const norm = rawTarget.replaceAll('\\', '/');
    const base = norm.split('/').pop() ?? '';
    if (base === '.besra.json') {
      if (tool === 'Delete' || tool === 'delete_file') {
        return deny('Besra guard blocked deleting .besra.json.');
      }
      const nextTexts = extractReplacementTexts(args);
      const nextText = nextTexts.length === 1 ? nextTexts[0]! : nextTexts.join('\n');
      const absCfg = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(repoRoot, rawTarget);
      if (nextText && fs.existsSync(absCfg)) {
        const err = checkBesraConfigTamper(fs.readFileSync(absCfg, 'utf8'), nextText);
        if (err) return deny(err);
      }
    }

    if (norm.endsWith('.besra/decisions.md')) {
      if (tool === 'Delete' || tool === 'delete_file') {
        return deny('Besra guard blocked deleting .besra/decisions.md.');
      }
      const nextContent = args.Content ?? args.content;
      const absDec = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(repoRoot, rawTarget);
      if (typeof nextContent === 'string' && fs.existsSync(absDec)) {
        const err = checkDecisionsTamper(fs.readFileSync(absDec, 'utf8'), nextContent);
        if (err) return deny(err);
      }
    }

    // Anti-blind-large-read nudge/block (> 300 lines with no line bounds)
    if (tool === 'read_file' || tool === 'Read' || tool === 'view_file') {
      const hasBounds =
        args.StartLine !== undefined ||
        args.EndLine !== undefined ||
        args.offset !== undefined ||
        args.limit !== undefined;
      if (!hasBounds) {
        const absFile = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(repoRoot, rawTarget);
        if (fs.existsSync(absFile) && fs.statSync(absFile).isFile()) {
          const lines = countLinesFast(absFile);
          if (lines > 300) {
            const msg = `File "${base}" is ${lines} LOC — prefer arch_map(target="${base}") or read_slices({ symbols }) over full read.`;
            if (strict) return deny(msg);
            return {
              decision: 'allow',
              reason: msg,
              hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', additionalContext: msg },
            };
          }
        }
      }
    }
  }

  return { decision: 'allow' };
}

/**
 * PostToolUse 1-line drift check after native single-file edits (silent when clean).
 */
export async function runPostEditGuard(
  repoRootRaw: string,
  editedPath: string,
  opts?: { env?: NodeJS.ProcessEnv },
): Promise<{ ok: boolean; line: string }> {
  const repoRoot = normalizeRepoRoot(repoRootRaw);
  const abs = path.isAbsolute(editedPath) ? editedPath : path.resolve(repoRoot, editedPath);
  if (!fs.existsSync(abs)) return { ok: true, line: '' };
  let rel: string;
  try {
    rel = toPosixRelPath(repoRoot, abs);
  } catch {
    return { ok: true, line: '' };
  }
  await syncTouchedFiles(repoRoot, [rel], { env: opts?.env });
  const report = await runArchCheck(repoRoot, { scope: 'changed', changedFiles: [rel], env: opts?.env });
  if (report.ok) return { ok: true, line: '' };
  return {
    ok: false,
    line: `[besra-hook] ${rel}: ${report.deltaLine} — run \`besra check --scope changed\` for details.`,
  };
}
