import * as fs from 'node:fs';
import * as path from 'node:path';
import { toPosixRelPath, type SupportedLang } from '../core/paths.js';
import {
  countLines,
  sha1Hex,
  type ExtractedDocSection,
  type ExtractedEdge,
  type ExtractedFileRecord,
} from './protocol.js';

interface Frontmatter {
  status: 'accepted' | 'draft' | 'deprecated';
  summary?: string;
  appliesTo: Array<{ value: string; line: number }>;
  bodyStartLine: number;
}

const STOPWORDS = new Set([
  'true', 'false', 'null', 'none', 'void', 'string', 'number', 'boolean', 'array', 'object',
  'default', 'info', 'warn', 'error', 'test', 'tests', 'build', 'main', 'init', 'todo', 'note',
  'file', 'path', 'line', 'mode', 'code', 'data', 'type', 'name', 'list', 'docs', 'json', 'yaml',
  'http', 'https', 'bash', 'shell', 'node', 'python', 'rust', 'java', 'kotlin', 'dart', 'draft',
  'accepted', 'deprecated', 'status', 'summary', 'read', 'write', 'open', 'close', 'edit', 'edits',
  'check', 'checks', 'sync', 'index', 'start', 'stop', 'help', 'diff', 'push', 'pull', 'commit',
]);

function slugifyHeading(heading: string): string {
  return heading
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/^[-*+]\s+/, '')
    .replace(/^\d+\.\s+/, '')
    .replace(/^>\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateSummary(raw: string, maxLen = 120): string {
  const clean = stripInlineMarkdown(raw);
  if (clean.length <= maxLen) return clean;
  const firstSentence = /^([^.!?]{20,120}[.!?])/.exec(clean);
  if (firstSentence?.[1]) return firstSentence[1].trim();
  return `${clean.slice(0, maxLen - 3).trimEnd()}...`;
}

function parseFrontmatter(lines: readonly string[]): Frontmatter {
  const result: Frontmatter = { status: 'accepted', appliesTo: [], bodyStartLine: 0 };
  if (lines[0]?.trim() !== '---') return result;

  let endIdx = -1;
  for (let i = 1; i < Math.min(lines.length, 60); i++) {
    if (lines[i]?.trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) return result;

  let inAppliesToList = false;
  for (let i = 1; i < endIdx; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inAppliesToList && trimmed.startsWith('-')) {
      const val = trimmed.slice(1).trim().replace(/^['"]|['"]$/g, '');
      if (val) result.appliesTo.push({ value: val, line: i + 1 });
      continue;
    }
    inAppliesToList = false;

    const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.trim();

    if (key === 'status') {
      const lower = val.replace(/^['"]|['"]$/g, '').toLowerCase();
      if (lower === 'draft' || lower === 'deprecated' || lower === 'accepted') {
        result.status = lower;
      }
    } else if (key === 'summary') {
      const clean = val.replace(/^['"]|['"]$/g, '').trim();
      if (clean) result.summary = truncateSummary(clean);
    } else if (key === 'applies_to' || key === 'appliesto') {
      if (!val) {
        inAppliesToList = true;
      } else if (val.startsWith('[') && val.endsWith(']')) {
        const items = val
          .slice(1, -1)
          .split(',')
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
        for (const item of items) {
          result.appliesTo.push({ value: item, line: i + 1 });
        }
      } else {
        result.appliesTo.push({ value: val.replace(/^['"]|['"]$/g, ''), line: i + 1 });
      }
    }
  }

  result.bodyStartLine = endIdx + 1;
  return result;
}

function resolveDocTargetPath(repoRoot: string, docRelPath: string, rawTarget: string): string {
  const clean = rawTarget.replaceAll('\\', '/').trim();
  const hashIdx = clean.indexOf('#');
  const pathPart = hashIdx >= 0 ? clean.slice(0, hashIdx) : clean;
  const anchor = hashIdx >= 0 ? clean.slice(hashIdx) : '';
  if (!pathPart) return clean;

  const docDir = path.dirname(path.join(repoRoot, docRelPath));
  const candidates = [
    path.resolve(docDir, pathPart),
    path.resolve(repoRoot, pathPart),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) {
        return `${toPosixRelPath(repoRoot, cand)}${anchor}`;
      }
    } catch {
      // keep normalized fallback below
    }
  }
  // Even when missing (for doc_drift detection), normalize relative to doc dir when relative.
  if (pathPart.startsWith('./') || pathPart.startsWith('../')) {
    try {
      const normalized = toPosixRelPath(repoRoot, path.resolve(docDir, pathPart));
      return `${normalized}${anchor}`;
    } catch {
      return clean;
    }
  }
  return clean;
}

export function extractMarkdownFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang = 'markdown',
): ExtractedFileRecord {
  const lines = source.split(/\r?\n/);
  const fm = parseFrontmatter(lines);
  const posixRel = relPath.replaceAll('\\', '/');
  const fileIsDecision =
    posixRel.toLowerCase() === '.besra/decisions.md' ||
    /(?:^|\/)adr\//i.test(posixRel) ||
    /(?:^|\/)(?:adr|decisions?|architecture[_-]decisions)(?:[_.-]|\.md$)/i.test(posixRel);

  const docSections: ExtractedDocSection[] = [];
  const edges: ExtractedEdge[] = [];
  const seenExtracted = new Set<string>();
  const seenInferred = new Set<string>();

  for (const entry of fm.appliesTo) {
    const resolved =
      entry.value.includes('/') || entry.value.includes('.')
        ? resolveDocTargetPath(repoRoot, relPath, entry.value)
        : entry.value;
    if (!seenExtracted.has(resolved)) {
      seenExtracted.add(resolved);
      edges.push({ toFqn: resolved, kind: 'documents', confidence: 'extracted', line: entry.line });
    }
  }

  let inFence = false;
  let current: { heading: string; slug: string; level: number; startLine: number; summary?: string } | null = null;

  const flushSection = (endLine: number): void => {
    if (!current) return;
    const secIsDecision = fileIsDecision || /^ADR[-_ ]?\d+/i.test(current.heading);
    docSections.push({
      heading: current.heading,
      slug: current.slug,
      level: current.level,
      startLine: current.startLine,
      endLine: Math.max(current.startLine, endLine),
      summary: current.summary ?? current.heading,
      status: fm.status,
      isDecision: secIsDecision,
    });
    current = null;
  };

  // Allow 1 level of balanced parens in paths (e.g., Next.js route groups like src/app/(app)/deal).
  const mdLinkRe = /\[[^\]]+\]\(((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\)/g;
  const backtickRe = /`([A-Za-z_][A-Za-z0-9_.:/-]{3,})`/g;

  for (let i = fm.bodyStartLine; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    const hMatch = /^(#{1,4})\s+(.+?)\s*#*$/.exec(trimmed);
    if (hMatch) {
      flushSection(i);
      const heading = stripInlineMarkdown(hMatch[2]!);
      current = {
        heading,
        slug: slugifyHeading(heading),
        level: hMatch[1]!.length,
        startLine: i + 1,
        summary: docSections.length === 0 && fm.summary ? fm.summary : undefined,
      };
      continue;
    }

    if (current && !current.summary && trimmed.length > 0 && !trimmed.startsWith('<!--') && !/^\|[\s:-]+\|/.test(trimmed)) {
      const cleaned = truncateSummary(trimmed.startsWith('|') ? trimmed.replace(/^\|+|\|+$/g, '').replace(/\s*\|\s*/g, ' — ') : trimmed);
      if (cleaned.length >= 6) {
        current.summary = cleaned;
      }
    }

    // Explicit Markdown file/anchor links -> confidence: 'extracted'
    mdLinkRe.lastIndex = 0;
    let lm: RegExpExecArray | null;
    while ((lm = mdLinkRe.exec(line)) !== null) {
      const href = lm[1]!.trim();
      if (/^(?:https?:|mailto:|tel:|#)/i.test(href)) continue;
      const target = resolveDocTargetPath(repoRoot, relPath, href);
      if (target && !seenExtracted.has(target)) {
        seenExtracted.add(target);
        edges.push({ toFqn: target, kind: 'documents', confidence: 'extracted', line: i + 1 });
      }
    }

    // Backticked symbol/entity mentions -> confidence: 'inferred' (deduped per section so intro mentions never swallow deep sections)
    const secKeyPrefix = `${current?.startLine ?? 0}:`;
    backtickRe.lastIndex = 0;
    let bm: RegExpExecArray | null;
    while ((bm = backtickRe.exec(line)) !== null) {
      const token = bm[1]!.trim();
      const lower = token.toLowerCase();
      const secTok = `${secKeyPrefix}${lower}`;
      if (STOPWORDS.has(lower) || seenExtracted.has(token) || seenInferred.has(secTok)) continue;
      seenInferred.add(secTok);
      edges.push({ toFqn: token, kind: 'documents', confidence: 'inferred', line: i + 1 });
    }
  }
  flushSection(lines.length);

  if (docSections.length === 0) {
    const baseName = path.basename(relPath, '.md');
    docSections.push({
      heading: baseName,
      slug: slugifyHeading(baseName),
      level: 1,
      startLine: 1,
      endLine: Math.max(1, lines.length),
      summary: fm.summary ?? baseName,
      status: fm.status,
      isDecision: fileIsDecision,
    });
  }

  return {
    relPath,
    lang,
    mtimeMs: stat.mtimeMs,
    byteSize: stat.byteSize,
    contentHash: sha1Hex(source),
    loc: countLines(source),
    layer: 'doc',
    parseError: null,
    symbols: [],
    edges,
    entities: [],
    entityRelations: [],
    loopIoSites: [],
    docSections,
  };
}
