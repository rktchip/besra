import { utf8Bytes } from '../core/budget.js';

export interface CondenseResult {
  text: string;
  origBytes: number;
  condensedBytes: number;
  reductionPct: number;
}

// Strip ANSI SGR/OSC escape codes.
const ANSI_RE = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~])/g;

const EXTERNAL_FRAME_RE =
  /(?:node_modules[\\/]|vendor[\\/]|site-packages[\\/]|\.gradle[\\/]|node:internal[\\/]|\bat\s+(?:java\.|kotlin\.|sun\.|jdk\.)|^\s*runtime\/|^\s*testing\.tRunner)/i;

const PASS_LINE_RE =
  /^(?:\s*(?:ok\s+\d+\s+-|✓|✔|PASS\b|PASSED\b|---\s+PASS:|#\s*Subtest:.*pass\b|test\s+\S+\s+\.\.\.\s+(?:ok|ignored)\b|(?:Compiling|Checking|Blocking|Updating|Locking|Finished)\s+|running\s+\d+\s+tests?\b|Doc-tests\s+)|\s*duration_ms:|\s*type:\s*'(?:test|suite)'|\s*\.\.\.$|\s*1\.\.\d+$)/i;

const BANNER_LINE_RE = /^(?:TAP version \d+|>\s+\S+@\S+\s+\S+|>\s+(?:tsc|node|vitest|jest|pytest|go test|cargo test|phpunit)\b|\s*Running\s+(?:unittests|tests[\\/])|\s*[-=]{6,}\s*)$/;

const KEEP_SUMMARY_RE = /^(?:#\s*(?:tests|suites|pass|fail|cancelled|skipped|todo)\b|Tests:\s+|Test Suites:\s+|FAILED|FAIL\b|Error:|ERROR:|AssertionError|Expected|Actual|\+\s|\-\s|\d+\s+passed|\d+\s+failed|test result:)/i;

const WARNING_HDR_RE = /^(?:warning(?:\[[^\]]+\])?:\s|.*\bwarning\s+TS\d+:|.*:\d+:\d+:\s*warning:|.*\bwarning:\s)/i;
const WARNING_CTX_RE = /^(?:\s*-->\s|\s*\d*\s*\|\s|\s*(?:note|help):)/i;
const WARNING_SUMMARY_RE = /^\s*warning:\s+.*\bgenerated\s+\d+\s+warnings?\b/i;
const PASS_HDR_RE = /^(?:Checks:\s+\d+\/\d+\s+passed|##\s*\[PASS\]|-\s*\[PASS\b)/i;

const DIAG_TS_RE = /^([^\s:(][^:(]*\.[A-Za-z0-9]+)\(\d+,\d+\):|^([^\s:][^:]*\.[A-Za-z0-9]+):\d+:\d+\s*(?:-|:\s*(?:error|warning))/i;
const DIAG_RS_LOC_RE = /^\s*-->\s+([^:\s]+):\d+:\d+/;
const DIAG_PY_RE = /^\s*File\s+"([^"]+)",\s+line\s+\d+|^FAILED\s+([^:\s]+)::|^([^\s:][^:]*\.py):\d+:/;
const DIAG_RS_HDR_RE = /^(?:error(?:\[E\d+\])?:|warning(?:\[[^\]]+\])?:)\s/;
const DIAG_SUMMARY_RE = /^(?:Found\s+\d+\s+errors?\b|error:\s+could\s+not\s+compile\b|warning:\s+.*\bgenerated\b|===+\s*\d+\s+failed|\d+\s+failed,\s+\d+\s+passed)/i;
const normDiagPath = (p: string): string => p.trim().replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();

function prioritizeByTouchedFiles(lines: readonly string[], touchedFiles: readonly string[]): string[] {
  const touched = touchedFiles.map(normDiagPath).filter(Boolean);
  if (touched.length === 0) return [...lines];
  const matches = (f: string): boolean => touched.some((t) => f === t || f.endsWith(`/${t}`));
  type Block = { file: string | null; isTouched: boolean; rsHdr: boolean; lines: string[] };
  const pre: string[] = [];
  const trail: string[] = [];
  const blocks: Block[] = [];
  let cur: Block | null = null;
  for (const line of lines) {
    const t = line.trim();
    if (!t) { if (cur && !cur.rsHdr) cur = null; continue; }
    if (DIAG_SUMMARY_RE.test(t)) { cur = null; trail.push(line); continue; }
    const m = DIAG_TS_RE.exec(line) ?? DIAG_RS_LOC_RE.exec(line) ?? DIAG_PY_RE.exec(line);
    const f = m ? normDiagPath(m[1] ?? m[2] ?? m[3]!) : null;
    if (cur?.rsHdr && !cur.file && f && DIAG_RS_LOC_RE.test(line)) { cur.file = f; cur.isTouched = matches(f); cur.lines.push(line); continue; }
    if (DIAG_RS_HDR_RE.test(t)) { cur = { file: null, isTouched: false, rsHdr: true, lines: [line] }; blocks.push(cur); continue; }
    if (f) { cur = { file: f, isTouched: matches(f), rsHdr: false, lines: [line] }; blocks.push(cur); continue; }
    if (cur) cur.lines.push(line);
    else if (blocks.length === 0) pre.push(line);
    else blocks.push((cur = { file: null, isTouched: false, rsHdr: false, lines: [line] }));
  }
  const attr = blocks.filter((b) => b.file !== null);
  if (attr.length < 5 || !attr.some((b) => b.isTouched)) return [...lines];
  const out = [...pre, ...blocks.filter((b) => b.isTouched).flatMap((b) => b.lines)];
  const shown = new Set<string>();
  const omitted = new Set<string>();
  let collapsed = 0;
  for (const b of attr) {
    if (b.isTouched || !b.file) continue;
    if (!shown.has(b.file) && shown.size < 5) { shown.add(b.file); out.push(...b.lines); }
    else { collapsed++; omitted.add(b.file); }
  }
  if (collapsed > 0) out.push(`(+${collapsed} downstream error${collapsed === 1 ? '' : 's'} across ${omitted.size} untouched file${omitted.size === 1 ? '' : 's'}; pass raw: true for full output)`);
  for (const b of blocks) if (!b.file) out.push(...b.lines);
  return [...out, ...trail];
}

/**
 * Deterministically condenses noisy failed command/test/compiler output:
 * strips ANSI codes, drops passing test lines, deduplicates repeated diagnostics,
 * collapses consecutive external stack frames, and optionally sorts touched-file
 * diagnostics first while collapsing downstream cascades across untouched files.
 */
export function condenseCheckOutput(
  rawOutput: string,
  opts?: { touchedFiles?: readonly string[]; mode?: 'pass' | 'fail' },
): CondenseResult {
  const origBytes = utf8Bytes(rawOutput);
  const cleaned = rawOutput.replace(ANSI_RE, '').replace(/\r\n/g, '\n');
  const lines = cleaned.split('\n');

  if (opts?.mode === 'pass') {
    const out: string[] = [];
    const warnings: string[][] = [];
    let curWarn: string[] | null = null;
    let warnCtxLeft = 0;
    let droppedWarnings = 0;
    let sawWarnSummary = false;
    let extraNoise: string[] = [];

    const flushWarn = (): void => {
      if (curWarn) {
        if (warnings.length < 10) warnings.push(curWarn);
        else droppedWarnings++;
        curWarn = null;
        warnCtxLeft = 0;
      }
    };

    for (const rawLine of lines) {
      const line = rawLine.trimEnd();
      const trimmed = line.trim();
      if (!trimmed) {
        flushWarn();
        continue;
      }
      if (curWarn && warnCtxLeft > 0 && WARNING_CTX_RE.test(line)) {
        curWarn.push(line);
        warnCtxLeft--;
        continue;
      }
      flushWarn();
      if (WARNING_SUMMARY_RE.test(trimmed)) {
        sawWarnSummary = true;
        continue;
      }
      if (WARNING_HDR_RE.test(trimmed)) {
        curWarn = [line];
        warnCtxLeft = 3;
        continue;
      }
      if (PASS_HDR_RE.test(trimmed) || KEEP_SUMMARY_RE.test(trimmed)) {
        out.push(line);
        continue;
      }
      if (
        BANNER_LINE_RE.test(trimmed) ||
        EXTERNAL_FRAME_RE.test(line) ||
        PASS_LINE_RE.test(line) ||
        /^\$\s+\S+/.test(trimmed)
      ) {
        continue;
      }
      extraNoise.push(line);
    }
    flushWarn();

    const kept: string[] = [...out];
    if (origBytes <= 1_500 && extraNoise.length > 0) {
      kept.push(...extraNoise.slice(0, 20));
    }
    const seenWarn = new Set<string>();
    for (const w of warnings) {
      const key = w.map((l) => l.trim()).join('\n');
      if (seenWarn.has(key)) continue;
      seenWarn.add(key);
      kept.push(...w);
    }
    if (droppedWarnings > 0) {
      kept.push(`(+${droppedWarnings} more warning${droppedWarnings === 1 ? '' : 's'}; pass raw: true for full output)`);
    } else if (sawWarnSummary && warnings.length === 0) {
      kept.push('(compiler reported warnings; pass raw: true for full output)');
    }
    const text = kept.join('\n').trim();
    const condensedBytes = utf8Bytes(text);
    const reductionPct =
      origBytes > 0 ? Math.max(0, Math.round(((origBytes - condensedBytes) / origBytes) * 100)) : 0;
    return { text, origBytes, condensedBytes, reductionPct };
  }

  const stage1: string[] = [];
  let extFrameCount = 0;

  const flushExtFrames = (): void => {
    if (extFrameCount > 0) {
      stage1.push(`  [... ${extFrameCount} external frame${extFrameCount === 1 ? '' : 's'}]`);
      extFrameCount = 0;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (!trimmed) {
      flushExtFrames();
      if (stage1.length > 0 && stage1[stage1.length - 1] !== '') {
        stage1.push('');
      }
      continue;
    }

    if (BANNER_LINE_RE.test(trimmed)) {
      continue;
    }

    if (EXTERNAL_FRAME_RE.test(line)) {
      extFrameCount++;
      continue;
    }

    if (PASS_LINE_RE.test(line) && !KEEP_SUMMARY_RE.test(trimmed)) {
      continue;
    }

    flushExtFrames();
    stage1.push(line);
  }
  flushExtFrames();

  // Deduplicate identical repeated diagnostic lines, preserving order and appending (xN).
  const counts = new Map<string, number>();
  const firstIdx = new Map<string, number>();
  const deduped: string[] = [];

  for (const line of stage1) {
    const key = line.trim();
    if (!key) {
      if (deduped.length > 0 && deduped[deduped.length - 1] !== '') {
        deduped.push('');
      }
      continue;
    }
    const prevCount = counts.get(key) ?? 0;
    if (prevCount === 0) {
      counts.set(key, 1);
      firstIdx.set(key, deduped.length);
      deduped.push(line);
    } else {
      counts.set(key, prevCount + 1);
    }
  }

  for (const [key, count] of counts.entries()) {
    if (count > 1) {
      const idx = firstIdx.get(key);
      if (idx !== undefined && deduped[idx] !== undefined) {
        deduped[idx] = `${deduped[idx]} (x${count})`;
      }
    }
  }

  while (deduped.length > 0 && deduped[deduped.length - 1] === '') deduped.pop();
  const finalLines =
    opts?.touchedFiles && opts.touchedFiles.length > 0
      ? prioritizeByTouchedFiles(deduped, opts.touchedFiles)
      : deduped;
  const text = finalLines.join('\n');
  const condensedBytes = utf8Bytes(text);
  const reductionPct =
    origBytes > 0 ? Math.max(0, Math.round(((origBytes - condensedBytes) / origBytes) * 100)) : 0;

  return { text, origBytes, condensedBytes, reductionPct };
}
