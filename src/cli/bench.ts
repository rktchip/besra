import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  analyzePaths,
  formatCompareMarkdown,
  formatMetricsMarkdown,
  type AnalyzeOptions,
} from '../adapters/agy-fast.js';

interface ClaudeBenchMetrics {
  format: 'claude-code-jsonl';
  files: number;
  sessions: number;
  turns: number;
  toolCalls: number;
  besraCalls: number;
  rawFallbackCalls: number;
  blindLargeReads: number;
  adoptionPct: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

interface AdoptionMetrics {
  besraCalls: number;
  eagerBesraCalls: number;
  lazyBesraCalls: number;
  rawFallbackCalls: number;
  blindLargeReads: number;
  adoptionPct: number;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  peakContextTokens: number;
  toolCounts: Record<string, number>;
}

const BESRA_TOOL_RE = /^(?:mcp_+(?:besra_+)+(?:tool_+)?)?(?:arch_map|batch_search|read_slices|apply_edits|run_checks)$/i;
const RAW_FALLBACK_RE = /^(?:read|read_file|view_file|grep|grep_search|glob|bash|run_command)$/i;

function unquoteArg(val: unknown): string {
  if (typeof val !== 'string') return '';
  let s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s) as unknown;
      if (typeof parsed === 'string') s = parsed;
    } catch {
      s = s.slice(1, -1);
    }
  }
  return s;
}

function resolveTranscriptFile(targetPath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    return null;
  }
  if (stat.isFile()) return targetPath;
  if (stat.isDirectory()) {
    const candidates = [
      path.join(targetPath, '.system_generated', 'logs', 'transcript.jsonl'),
      path.join(targetPath, 'transcript.jsonl'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return null;
}

function findLatestAppTranscript(appRaw: string): string | null {
  const app = appRaw.trim().toLowerCase();
  const home = os.homedir();
  if (app === 'antigravity' || app === 'ag') {
    const brainDir = path.join(home, '.gemini', 'antigravity', 'brain');
    if (!fs.existsSync(brainDir)) return null;
    let best: { dir: string; mtime: number } | null = null;
    for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const dir = path.join(brainDir, ent.name);
      const tx = path.join(dir, '.system_generated', 'logs', 'transcript.jsonl');
      if (!fs.existsSync(tx)) continue;
      try {
        const mtime = fs.statSync(tx).mtimeMs;
        if (!best || mtime > best.mtime) best = { dir, mtime };
      } catch {
        // skip unreadable
      }
    }
    return best?.dir ?? null;
  }
  if (app === 'claude' || app === 'claude-code') {
    const projDir = path.join(home, '.claude', 'projects');
    if (!fs.existsSync(projDir)) return null;
    let bestFile: string | null = null;
    let bestMtime = -1;
    const walk = (dir: string, depth: number): void => {
      if (depth > 3) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
          try {
            const mtime = fs.statSync(full).mtimeMs;
            if (mtime > bestMtime) {
              bestMtime = mtime;
              bestFile = full;
            }
          } catch {
            // skip
          }
        }
      }
    };
    walk(projDir, 0);
    return bestFile;
  }
  return null;
}

function cleanCliPath(raw: string): string {
  // Windows CMD turns "...\folder\" into "...\folder"" (escaped closing quote).
  return raw.trim().replace(/^"+|"+$/g, '').trim();
}

function classifyToolCall(name: string, input: Record<string, unknown> | undefined): 'besra' | 'fallback' | 'other' {
  if (BESRA_TOOL_RE.test(name) || name.includes('besra')) return 'besra';
  if (name === 'call_mcp_tool') {
    const srv = unquoteArg(input?.ServerName ?? input?.server_name).toLowerCase();
    const tool = unquoteArg(input?.ToolName ?? input?.tool_name).toLowerCase();
    if (srv === 'besra' || BESRA_TOOL_RE.test(tool)) return 'besra';
    return 'other';
  }
  if (name === 'read_file' || name === 'Read' || name === 'view_file') {
    const target = unquoteArg(input?.Path ?? input?.path ?? input?.file_path).replaceAll('\\', '/').toLowerCase();
    if (target.includes('/mcp/besra/') || target.includes('/mcp/')) return 'other';
  }
  if ((name === 'Bash' || name === 'run_command') && typeof input?.command === 'string' && /\bbesra\s+/.test(input.command)) return 'besra';
  if (name === 'run_command') {
    const cmdLine = unquoteArg(input?.CommandLine);
    if (/\bbesra(?:\.cmd)?\s+/.test(cmdLine)) return 'besra';
  }
  if (RAW_FALLBACK_RE.test(name)) return 'fallback';
  return 'other';
}

function isBlindFullRead(name: string, input: Record<string, unknown> | undefined): boolean {
  if (name !== 'Read' && name !== 'read_file' && name !== 'view_file') return false;
  if (!input) return true;
  const target = unquoteArg(input.Path ?? input.path ?? input.file_path).replaceAll('\\', '/').toLowerCase();
  if (target.includes('/mcp/')) return false;
  return input.offset === undefined && input.limit === undefined && input.StartLine === undefined && input.EndLine === undefined;
}

function scanAntigravityAdoption(paths: readonly string[]): AdoptionMetrics {
  let besraCalls = 0;
  let eagerBesraCalls = 0;
  let lazyBesraCalls = 0;
  let rawFallbackCalls = 0;
  let blindLargeReads = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let peakContextTokens = 0;
  const toolCounts: Record<string, number> = {};

  for (const p of paths) {
    const file = resolveTranscriptFile(p);
    if (!file) continue;
    const raw = fs.readFileSync(file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try { obj = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (obj.type === 'PLANNER_RESPONSE') {
        const inp = Number(obj.input_tokens ?? 0);
        const cr = Number(obj.cache_read_tokens ?? 0);
        const out = Number(obj.output_tokens ?? 0);
        uncachedInputTokens += inp;
        cacheReadTokens += cr;
        outputTokens += out;
        peakContextTokens = Math.max(peakContextTokens, inp + cr);
      }
      const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      for (const c of calls) {
        if (!c || typeof c !== 'object') continue;
        const rec = c as { name?: string; args?: Record<string, unknown>; input?: Record<string, unknown> };
        const name = rec.name ?? '';
        const inp = rec.args ?? rec.input;
        const kind = classifyToolCall(name, inp);
        if (kind === 'besra') {
          besraCalls++;
          if (name === 'call_mcp_tool') {
            lazyBesraCalls++;
            const tn = unquoteArg(inp?.ToolName ?? inp?.tool_name) || 'mcp';
            toolCounts[tn] = (toolCounts[tn] ?? 0) + 1;
          } else {
            eagerBesraCalls++;
            const tn = name.replace(/^mcp_(?:besra_)+(?:tool_)?/i, '');
            toolCounts[tn] = (toolCounts[tn] ?? 0) + 1;
          }
        } else if (kind === 'fallback') {
          rawFallbackCalls++;
        }
        if (isBlindFullRead(name, inp)) blindLargeReads++;
      }
    }
  }
  const denom = besraCalls + rawFallbackCalls;
  return {
    besraCalls,
    eagerBesraCalls,
    lazyBesraCalls,
    rawFallbackCalls,
    blindLargeReads,
    adoptionPct: denom > 0 ? Math.round((besraCalls / denom) * 100) : 0,
    uncachedInputTokens,
    cacheReadTokens,
    outputTokens,
    peakContextTokens,
    toolCounts,
  };
}

function formatPctDelta(a: number, b: number): string {
  if (a === 0) return b === 0 ? '0.0%' : 'n/a';
  const pct = ((b - a) / a) * 100;
  return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

function formatBesraCompareSummary(base: AdoptionMetrics, trial: AdoptionMetrics): string {
  const breakdown = Object.entries(trial.toolCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}:${v}`)
    .join(', ');
  return [
    '',
    '## Besra Token & Adoption Delta',
    '',
    '| Metric | baseline | besra | Change |',
    '| :--- | ---: | ---: | ---: |',
    `| Uncached input tokens | ${base.uncachedInputTokens.toLocaleString('en-US')} | ${trial.uncachedInputTokens.toLocaleString('en-US')} | ${formatPctDelta(base.uncachedInputTokens, trial.uncachedInputTokens)} |`,
    `| Cache read tokens | ${base.cacheReadTokens.toLocaleString('en-US')} | ${trial.cacheReadTokens.toLocaleString('en-US')} | ${formatPctDelta(base.cacheReadTokens, trial.cacheReadTokens)} |`,
    `| Output tokens | ${base.outputTokens.toLocaleString('en-US')} | ${trial.outputTokens.toLocaleString('en-US')} | ${formatPctDelta(base.outputTokens, trial.outputTokens)} |`,
    `| Peak context (tokens) | ${base.peakContextTokens.toLocaleString('en-US')} | ${trial.peakContextTokens.toLocaleString('en-US')} | ${formatPctDelta(base.peakContextTokens, trial.peakContextTokens)} |`,
    `| Besra tool calls (eager / lazy) | ${base.besraCalls} (${base.eagerBesraCalls}/${base.lazyBesraCalls}) | ${trial.besraCalls} (${trial.eagerBesraCalls}/${trial.lazyBesraCalls}) | ${breakdown || '-'} |`,
    `| Adoption % / Blind full reads | ${base.adoptionPct}% / ${base.blindLargeReads} | ${trial.adoptionPct}% / ${trial.blindLargeReads} | - |`,
  ].join('\n');
}

type DetectedTranscriptFormat = 'claude-code' | 'antigravity' | 'unsupported';

function sniffJsonlFormat(targetPath: string): DetectedTranscriptFormat {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    return 'unsupported';
  }
  if (stat.isDirectory()) return 'antigravity';
  if (!stat.isFile()) return 'unsupported';

  let content: string;
  try {
    content = fs.readFileSync(targetPath, 'utf8');
  } catch {
    return 'unsupported';
  }
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 20);
  if (lines.length === 0) return 'unsupported';

  let parsedAny = false;
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      parsedAny = true;
      const t = obj.type;
      const msg = obj.message;
      if (
        (t === 'assistant' || t === 'user') &&
        msg &&
        typeof msg === 'object' &&
        !Array.isArray(msg)
      ) {
        return 'claude-code';
      }
      if (
        typeof obj.step_index === 'number' ||
        typeof obj.role === 'string' ||
        'tool_calls' in obj ||
        'planner_response' in obj ||
        'source' in obj
      ) {
        return 'antigravity';
      }
    } catch {
      return 'unsupported';
    }
  }
  return parsedAny ? 'unsupported' : 'unsupported';
}

function analyzeClaudeCodeJsonl(paths: readonly string[]): ClaudeBenchMetrics {
  let turns = 0;
  let toolCalls = 0;
  let besraCalls = 0;
  let rawFallbackCalls = 0;
  let blindLargeReads = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreateTokens = 0;
  const sessionIds = new Set<string>();

  for (const p of paths) {
    const raw = fs.readFileSync(p, 'utf8');
    let sawSession = false;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const obj = JSON.parse(trimmed) as {
        type?: string;
        sessionId?: string;
        message?: {
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
          content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }>;
        };
      };
      if (obj.sessionId) {
        sessionIds.add(obj.sessionId);
        sawSession = true;
      }
      if (obj.type === 'assistant') {
        turns++;
        const usage = obj.message?.usage;
        if (usage) {
          inputTokens += Number(usage.input_tokens ?? 0);
          outputTokens += Number(usage.output_tokens ?? 0);
          cacheReadTokens += Number(usage.cache_read_input_tokens ?? 0);
          cacheCreateTokens += Number(usage.cache_creation_input_tokens ?? 0);
        }
        if (Array.isArray(obj.message?.content)) {
          for (const block of obj.message.content) {
            if (block?.type === 'tool_use') {
              toolCalls++;
              const name = block.name ?? '';
              const kind = classifyToolCall(name, block.input);
              if (kind === 'besra') besraCalls++;
              else if (kind === 'fallback') rawFallbackCalls++;
              if (isBlindFullRead(name, block.input)) blindLargeReads++;
            }
          }
        }
      }
    }
    if (!sawSession) sessionIds.add(p);
  }

  const denom = besraCalls + rawFallbackCalls;
  return {
    format: 'claude-code-jsonl',
    files: paths.length,
    sessions: sessionIds.size,
    turns,
    toolCalls,
    besraCalls,
    rawFallbackCalls,
    blindLargeReads,
    adoptionPct: denom > 0 ? Math.round((besraCalls / denom) * 100) : 0,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
  };
}

function formatClaudeMetricsMarkdown(m: ClaudeBenchMetrics): string {
  return [
    '# Besra Bench (Claude Code JSONL)',
    `- Files: ${m.files} | Sessions: ${m.sessions}`,
    `- Assistant turns: ${m.turns} | Tool calls: ${m.toolCalls}`,
    `- Adoption: ${m.adoptionPct}% (besra=${m.besraCalls}, raw_fallback=${m.rawFallbackCalls}, blind_full_reads=${m.blindLargeReads})`,
    `- Tokens: input=${m.inputTokens}, output=${m.outputTokens}, cache_read=${m.cacheReadTokens}, cache_create=${m.cacheCreateTokens}`,
  ].join('\n');
}

function formatClaudeCompareMarkdown(base: ClaudeBenchMetrics, trial: ClaudeBenchMetrics): string {
  const delta = (a: number, b: number): string => {
    const diff = b - a;
    const sign = diff > 0 ? '+' : '';
    return `${a} -> ${b} (${sign}${diff})`;
  };
  return [
    '# Besra A/B Comparison (Claude Code JSONL)',
    `- Turns: ${delta(base.turns, trial.turns)}`,
    `- Tool calls: ${delta(base.toolCalls, trial.toolCalls)}`,
    `- Input tokens: ${delta(base.inputTokens, trial.inputTokens)}`,
    `- Output tokens: ${delta(base.outputTokens, trial.outputTokens)}`,
    `- Cache read tokens: ${delta(base.cacheReadTokens, trial.cacheReadTokens)}`,
  ].join('\n');
}

function brandBenchMarkdown(md: string): string {
  return md
    .replaceAll('# agy-fast Transcript Benchmark', '# Besra Transcript Benchmark')
    .replaceAll('Sessions using agy-fast', 'Sessions using Besra')
    .replaceAll('agy-fast avg packing', 'Besra batch packing')
    .replaceAll('(agy-fast:', '(besra:')
    .replaceAll('agy-fast MCP spills', 'Besra MCP spills')
    .replaceAll('agy-fast budget truncations', 'Besra budget truncations')
    .replaceAll('agy-fast maxResults caps', 'Besra maxResults caps')
    .replaceAll('agy-fast tool errors', 'Besra tool errors')
    .replaceAll('agy-fast verify failures', 'Besra verify failures')
    .replaceAll('agy-fast dispatch', 'Besra batch dispatch')
    .replaceAll('agy-fast tool calls', 'Besra tool calls')
    .replaceAll('agy-fast health', 'Besra health');
}

export async function runBesraBench(args: string[]): Promise<{ text: string; exitCode: number }> {
  const jsonMode = args.includes('--json');
  const compareIdx = args.indexOf('--compare');
  const opts: AnalyzeOptions = {};

  const recentIdx = args.indexOf('--recent');
  if (recentIdx >= 0 && args[recentIdx + 1]) {
    const n = Number.parseInt(args[recentIdx + 1]!, 10);
    if (Number.isFinite(n) && n > 0) opts.recent = n;
  }

  if (compareIdx >= 0) {
    const basePath = args[compareIdx + 1] ? cleanCliPath(args[compareIdx + 1]!) : undefined;
    const trialPath = args[compareIdx + 2] ? cleanCliPath(args[compareIdx + 2]!) : undefined;
    if (!basePath || !trialPath) {
      return {
        text: 'Usage: besra bench --compare <baseline-path> <trial-path> [--json]\n',
        exitCode: 1,
      };
    }
    const baseFmt = sniffJsonlFormat(basePath);
    const trialFmt = sniffJsonlFormat(trialPath);
    if (baseFmt === 'unsupported' || trialFmt === 'unsupported') {
      return {
        text: `Unsupported transcript format (baseline=${baseFmt}, trial=${trialFmt}). Supported: Antigravity JSONL transcripts and Claude Code JSONL session logs.\n`,
        exitCode: 1,
      };
    }
    if (baseFmt === 'claude-code' && trialFmt === 'claude-code') {
      const base = analyzeClaudeCodeJsonl([basePath]);
      const trial = analyzeClaudeCodeJsonl([trialPath]);
      if (jsonMode) {
        return { text: `${JSON.stringify({ baseline: base, trial }, null, 2)}\n`, exitCode: 0 };
      }
      return { text: `${formatClaudeCompareMarkdown(base, trial)}\n`, exitCode: 0 };
    }
    const base = await analyzePaths([basePath], opts);
    const trial = await analyzePaths([trialPath], opts);
    const baseAdopt = scanAntigravityAdoption([basePath]);
    const trialAdopt = scanAntigravityAdoption([trialPath]);
    if (jsonMode) {
      return { text: `${JSON.stringify({ baseline: { ...base, besra: baseAdopt }, trial: { ...trial, besra: trialAdopt } }, null, 2)}\n`, exitCode: 0 };
    }
    return {
      text: `${brandBenchMarkdown(formatCompareMarkdown(base, trial, { title: '# Besra A/B Comparison', before: 'baseline', after: 'besra' }))}${formatBesraCompareSummary(baseAdopt, trialAdopt)}\n`,
      exitCode: 0,
    };
  }

  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--recent') {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    const cleaned = cleanCliPath(a);
    const lower = cleaned.toLowerCase();
    if (lower === 'antigravity' || lower === 'ag' || lower === 'claude' || lower === 'claude-code') {
      const latest = findLatestAppTranscript(lower);
      if (!latest) {
        return {
          text: `No recent transcript found for "${cleaned}".\n`,
          exitCode: 1,
        };
      }
      paths.push(latest);
      continue;
    }
    paths.push(cleaned);
  }
  if (paths.length === 0) {
    return {
      text: 'Usage: besra bench <antigravity|ag|claude|transcript-path...> [--recent N] [--json]\n       besra bench --compare <baseline> <trial> [--json]\n',
      exitCode: 1,
    };
  }

  const formats = paths.map((p) => ({ path: p, format: sniffJsonlFormat(p) }));
  const bad = formats.find((f) => f.format === 'unsupported');
  if (bad) {
    return {
      text: `Unsupported transcript format in "${bad.path}". Supported: Antigravity JSONL transcripts and Claude Code JSONL session logs.\n`,
      exitCode: 1,
    };
  }

  if (formats.every((f) => f.format === 'claude-code')) {
    const metrics = analyzeClaudeCodeJsonl(paths);
    if (jsonMode) {
      return { text: `${JSON.stringify(metrics, null, 2)}\n`, exitCode: 0 };
    }
    return { text: `${formatClaudeMetricsMarkdown(metrics)}\n`, exitCode: 0 };
  }

  const metrics = await analyzePaths(paths, opts);
  const adoption = scanAntigravityAdoption(paths);
  if (jsonMode) {
    return { text: `${JSON.stringify({ ...metrics, adoption }, null, 2)}\n`, exitCode: 0 };
  }
  const adoptLine =
    `\n- Besra Adoption: ${adoption.adoptionPct}% (besra=${adoption.besraCalls} [eager=${adoption.eagerBesraCalls}, lazy=${adoption.lazyBesraCalls}], raw_fallback=${adoption.rawFallbackCalls}, blind_full_reads=${adoption.blindLargeReads})` +
    `\n- Tokens: uncached_in=${adoption.uncachedInputTokens.toLocaleString('en-US')}, cache_read=${adoption.cacheReadTokens.toLocaleString('en-US')}, output=${adoption.outputTokens.toLocaleString('en-US')}, peak_ctx=${adoption.peakContextTokens.toLocaleString('en-US')}`;
  return { text: `${brandBenchMarkdown(formatMetricsMarkdown(metrics))}${adoptLine}\n`, exitCode: 0 };
}
