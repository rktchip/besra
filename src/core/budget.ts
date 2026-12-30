export const ARCH_MAP_DEFAULT_BYTES = 12_288;
export const ARCH_MAP_HARD_MAX_BYTES = 24_576;
export const APPLY_EDITS_MAX_BYTES = 12_000;
export const TOOL_HARD_MAX_BYTES = 20_480;
export const READ_SLICES_BATCH_MAX_BYTES = 36_864;
export const READ_SLICES_SAFE_DEFAULT_BYTES = 9_600;
export const LOCAL_LLM_ARCH_MAP_MAX_BYTES = 3_072;
export const LOCAL_LLM_TOOL_MAX_BYTES = 4_096;
export const RESIDENT_MAX_TOKENS = 2_800;

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function estimateTokens(text: string): number {
  // Conservative estimate for JSON schemas + prose + code paths.
  return Math.ceil(utf8Bytes(text) / 3.5);
}

export function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (utf8Bytes(text) <= maxBytes) return text;
  const buf = Buffer.from(text, 'utf8');
  let end = maxBytes;
  // Walk back off any UTF-8 continuation byte (0b10xxxxxx).
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString('utf8');
}

export function enforceByteBudget(text: string, maxBytes: number, notice?: string): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  const footer = notice ?? `\n... [truncated to <= ${maxBytes} B]`;
  const footerBytes = utf8Bytes(footer);
  if (footerBytes >= maxBytes) {
    return sliceUtf8(text, maxBytes);
  }
  const head = sliceUtf8(text, maxBytes - footerBytes);
  return `${head}${footer}`;
}

export interface CardSection {
  heading: string;
  lines: string[];
  priority: number;
  /** Minimum lines to guarantee before filling remaining budget (default 1). */
  minLines?: number;
}

/**
 * Packs priority-ranked card sections into maxBytes while keeping every
 * high-priority section visible before expanding lower-priority lists.
 */
export function packCardSections(header: string, sections: CardSection[], maxBytes: number): string {
  const nonEmpty = sections.filter((s) => s.lines.length > 0);
  const byPriority = nonEmpty
    .map((sec, idx) => ({ sec, idx }))
    .sort((a, b) => a.sec.priority - b.sec.priority || a.idx - b.idx);

  const selected: string[][] = nonEmpty.map(() => []);
  const omitted: number[] = nonEmpty.map((s) => s.lines.length);
  const headingBytes = nonEmpty.map((s) => 2 + utf8Bytes(`## ${s.heading}`));
  const lineBytes = nonEmpty.map((s) => s.lines.map((l) => 1 + utf8Bytes(l)));
  const footerBytesFor = (rem: number): number => (rem > 0 ? 1 + utf8Bytes(`- ... +${rem} more`) : 0);

  let currentBytes = utf8Bytes(header);

  const tryAddLine = (idx: number, sec: CardSection, nextIdx: number): boolean => {
    const prevTaken = selected[idx]!.length;
    const prevOmitted = omitted[idx]!;
    const nextOmitted = sec.lines.length - (prevTaken + 1);
    const delta =
      (prevTaken === 0 ? headingBytes[idx]! : 0) +
      lineBytes[idx]![nextIdx]! +
      footerBytesFor(nextOmitted) -
      (prevTaken > 0 ? footerBytesFor(prevOmitted) : 0);
    if (currentBytes + delta > maxBytes) return false;
    selected[idx]!.push(sec.lines[nextIdx]!);
    omitted[idx] = nextOmitted;
    currentBytes += delta;
    return true;
  };

  const render = (): string => {
    const parts: string[] = [header];
    for (let i = 0; i < nonEmpty.length; i++) {
      const taken = selected[i]!;
      if (taken.length === 0) continue;
      parts.push(`\n## ${nonEmpty[i]!.heading}`);
      for (const line of taken) parts.push(line);
      if (omitted[i]! > 0) parts.push(`- ... +${omitted[i]} more`);
    }
    return parts.join('\n');
  };

  // Pass 1: reserve minLines (default 1) for every section in priority order.
  for (const { sec, idx } of byPriority) {
    const target = Math.min(sec.minLines ?? 1, sec.lines.length);
    for (let k = 0; k < target; k++) {
      if (!tryAddLine(idx, sec, k)) break;
    }
  }

  // Pass 2: fill remaining lines in priority order.
  for (const { sec, idx } of byPriority) {
    while (selected[idx]!.length < sec.lines.length) {
      if (!tryAddLine(idx, sec, selected[idx]!.length)) break;
    }
  }

  return enforceByteBudget(render(), maxBytes);
}
