export interface TierSymbol {
  name: string;
  fqn: string;
  kind:
    | 'function'
    | 'method'
    | 'class'
    | 'struct'
    | 'interface'
    | 'enum'
    | 'module'
    | 'contract'
    | 'event'
    | 'modifier'
    | 'type'
    | 'variable'
    | 'component'
    | 'section';
  startLine: number;
  endLine: number;
  signature?: string;
  exported: boolean;
}

export interface TierEdge {
  fromFqn: string;
  target: string;
  kind: 'imports' | 'calls' | 'extends' | 'implements' | 'renders' | 'includes';
  line: number;
  typeOnly?: boolean;
}

export interface TierFileExtraction {
  language: string;
  symbols: TierSymbol[];
  edges: TierEdge[];
}

export function lineAtOffset(src: string, idx: number): number {
  let line = 1;
  const max = Math.min(idx, src.length);
  for (let i = 0; i < max; i++) {
    if (src.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function findBlockEndLine(lines: string[], startLineIdx: number): number {
  let depth = 0;
  let seenOpen = false;
  for (let i = startLineIdx; i < lines.length; i++) {
    const line = lines[i]!;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '{') {
        depth++;
        seenOpen = true;
      } else if (ch === '}') {
        depth--;
        if (seenOpen && depth <= 0) return i + 1;
      }
    }
  }
  return Math.min(lines.length, startLineIdx + 1);
}
