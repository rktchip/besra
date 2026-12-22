import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeRepoRoot } from '../core/paths.js';
import { syncTouchedFiles } from '../core/sync.js';

export interface DecideOptions {
  cwd?: string;
  summary: string;
  title?: string;
  appliesTo?: string[];
  env?: NodeJS.ProcessEnv;
}

export async function runBesraDecide(opts: DecideOptions): Promise<{ path: string; section: string }> {
  const repoRoot = normalizeRepoRoot(opts.cwd ?? process.cwd());
  const summary = opts.summary.trim();
  if (!summary) {
    throw new Error('Decision summary must be non-empty.');
  }
  const title = (opts.title?.trim() || summary.slice(0, 64)).replace(/\r?\n/g, ' ');
  const applies = (opts.appliesTo ?? []).map((s) => s.trim()).filter(Boolean);
  const dateStr = new Date().toISOString().slice(0, 10);

  const decisionsPath = path.join(repoRoot, '.besra', 'decisions.md');
  fs.mkdirSync(path.dirname(decisionsPath), { recursive: true });

  const appliesLine = applies.length > 0 ? `\nApplies to: ${applies.map((a) => `\`${a}\``).join(', ')}\n` : '';
  const section = `## ${dateStr}: ${title}\n\n${summary}\n${appliesLine}`;

  if (!fs.existsSync(decisionsPath)) {
    const header = [
      '---',
      'status: accepted',
      `summary: ${summary.replace(/\r?\n/g, ' ').slice(0, 110)}`,
      ...(applies.length > 0 ? [`applies_to: [${applies.join(', ')}]`] : []),
      '---',
      '',
      '# Project Decisions',
      '',
      section,
    ].join('\n');
    fs.writeFileSync(decisionsPath, header, 'utf8');
  } else {
    const existing = fs.readFileSync(decisionsPath, 'utf8');
    // Also merge applies_to into frontmatter if present so explicit doc links stay `extracted`.
    let updated = existing;
    if (applies.length > 0 && /^---\r?\n[\s\S]*?\r?\n---/.test(existing)) {
      updated = existing.replace(/^(---\r?\n[\s\S]*?)(\r?\n---)/, (full, head: string, tail: string) => {
        const inlineRe = /^applies_to\s*:\s*\[([^\]]*)\]/m;
        const m = inlineRe.exec(head);
        if (m) {
          const cur = m[1]!
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const merged = [...new Set([...cur, ...applies])];
          return head.replace(inlineRe, `applies_to: [${merged.join(', ')}]`) + tail;
        }
        return `${head}\napplies_to: [${applies.join(', ')}]${tail}`;
      });
    }
    const sep = updated.endsWith('\n') ? '\n' : '\n\n';
    fs.writeFileSync(decisionsPath, `${updated}${sep}${section}`, 'utf8');
  }

  await syncTouchedFiles(repoRoot, ['.besra/decisions.md'], { env: opts.env });
  return { path: decisionsPath, section };
}

export interface HandoffSaveOptions {
  cwd?: string;
  goal?: string;
  ruledOut?: string;
  nextStep?: string;
}

export function getHandoffPath(repoRoot: string): string {
  return path.join(repoRoot, '.besra', 'handoff.md');
}

export function saveBesraHandoff(opts: HandoffSaveOptions): { path: string; content: string } {
  const repoRoot = normalizeRepoRoot(opts.cwd ?? process.cwd());
  const handoffPath = getHandoffPath(repoRoot);
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
  const lines = [
    `updated: ${new Date().toISOString().slice(0, 16)}Z`,
    opts.goal?.trim() ? `goal: ${opts.goal.trim().replace(/\r?\n/g, ' ').slice(0, 220)}` : '',
    opts.ruledOut?.trim() ? `ruled_out: ${opts.ruledOut.trim().replace(/\r?\n/g, ' ').slice(0, 260)}` : '',
    opts.nextStep?.trim() ? `next: ${opts.nextStep.trim().replace(/\r?\n/g, ' ').slice(0, 220)}` : '',
  ].filter(Boolean);
  let content = `${lines.join('\n')}\n`;
  if (Buffer.byteLength(content, 'utf8') > 790) {
    content = `${Buffer.from(content, 'utf8').subarray(0, 780).toString('utf8')}\n`;
  }
  fs.writeFileSync(handoffPath, content, 'utf8');
  return { path: handoffPath, content };
}

export function clearBesraHandoff(repoRootRaw: string): boolean {
  const handoffPath = getHandoffPath(normalizeRepoRoot(repoRootRaw));
  if (!fs.existsSync(handoffPath)) return false;
  fs.rmSync(handoffPath, { force: true });
  return true;
}

export function readHandoffSnapshotLine(repoRoot: string): string | null {
  const handoffPath = getHandoffPath(repoRoot);
  if (!fs.existsSync(handoffPath)) return null;
  try {
    const raw = fs.readFileSync(handoffPath, 'utf8');
    let goal = '';
    let next = '';
    for (const line of raw.split(/\r?\n/)) {
      const m = /^(goal|next)\s*:\s*(.+)$/i.exec(line.trim());
      if (!m) continue;
      if (m[1]!.toLowerCase() === 'goal') goal = m[2]!.trim();
      else next = m[2]!.trim();
    }
    if (!goal && !next) return null;
    const parts = [goal ? `goal=${goal}` : '', next ? `next=${next}` : ''].filter(Boolean).join(' | ');
    return `[handoff] ${parts}`.slice(0, 180);
  } catch {
    return null;
  }
}
