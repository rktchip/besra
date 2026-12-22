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
  /^(?:\s*(?:ok\s+\d+\s+-|✓|✔|PASS\b|PASSED\b|---\s+PASS:|#\s*Subtest:.*pass\b)|\s*duration_ms:|\s*type:\s*'(?:test|suite)'|\s*\.\.\.$|\s*1\.\.\d+$)/i;

const BANNER_LINE_RE = /^(?:TAP version \d+|>\s+\S+@\S+\s+\S+|>\s+(?:tsc|node|vitest|jest|pytest|go test|cargo test|phpunit)\b|\s*[-=]{6,}\s*)$/;

const KEEP_SUMMARY_RE = /^(?:#\s*(?:tests|suites|pass|fail|cancelled|skipped|todo)\b|Tests:\s+|Test Suites:\s+|FAILED|FAIL\b|Error:|ERROR:|AssertionError|Expected|Actual|\+\s|\-\s|\d+\s+passed|\d+\s+failed)/i;

/**
 * Deterministically condenses noisy failed command/test/compiler output:
 * strips ANSI codes, drops passing test lines, deduplicates repeated diagnostics,
 * and collapses consecutive external stack frames while preserving repo file:line
 * references and expected/actual diffs.
 */
export function condenseCheckOutput(rawOutput: string): CondenseResult {
  const origBytes = utf8Bytes(rawOutput);
  const cleaned = rawOutput.replace(ANSI_RE, '').replace(/\r\n/g, '\n');
  const lines = cleaned.split('\n');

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
  const text = deduped.join('\n');
  const condensedBytes = utf8Bytes(text);
  const reductionPct =
    origBytes > 0 ? Math.max(0, Math.round(((origBytes - condensedBytes) / origBytes) * 100)) : 0;

  return { text, origBytes, condensedBytes, reductionPct };
}
