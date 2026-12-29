import path from 'node:path';
import { lineAtOffset, type TierEdge, type TierFileExtraction, type TierSymbol } from './tier-types.js';

export interface SfcScriptBlock {
  isTs: boolean;
  startLine: number;
  paddedSource: string;
}

export interface SfcSplit {
  blocks: SfcScriptBlock[];
  templateComponents: Array<{ name: string; line: number }>;
}

/**
 * Splits `.vue`, `.svelte`, and `.astro` files into virtual TS/JS buffers with
 * exact 1-based line preservation (leading newline padding) so they can be fed
 * straight into Besra's existing `ts-extractor.ts` / TS Tree-sitter parser.
 */
export function splitSfcSource(filePath: string, src: string): SfcSplit {
  const ext = path.extname(filePath).toLowerCase();
  const blocks: SfcScriptBlock[] = [];
  let scanFrom = 0;

  if (ext === '.astro') {
    const fmMatch = /^\uFEFF?\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
    if (fmMatch) {
      const bodyStart = src.indexOf('\n', fmMatch.index) + 1;
      const startLine = lineAtOffset(src, bodyStart);
      blocks.push({
        isTs: true,
        startLine,
        paddedSource: '\n'.repeat(startLine - 1) + fmMatch[1],
      });
      scanFrom = fmMatch.index + fmMatch[0].length;
    }
  }

  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  scriptRe.lastIndex = scanFrom;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(src)) !== null) {
    const attrs = m[1] ?? '';
    const body = m[2] ?? '';
    if (!body.trim()) continue;
    const bodyStart = m.index + m[0].indexOf('>') + 1;
    const startLine = lineAtOffset(src, bodyStart);
    const isTs = ext === '.astro' || /\blang\s*=\s*["']tsx?["']/i.test(attrs);
    blocks.push({
      isTs,
      startLine,
      paddedSource: '\n'.repeat(startLine - 1) + body,
    });
  }

  const templateComponents: Array<{ name: string; line: number }> = [];
  const compRe = /<([A-Z][A-Za-z0-9_.]*)(?=[\s/>])/g;
  while ((m = compRe.exec(src)) !== null) {
    const name = m[1]!;
    if (name === 'DOCTYPE' || name === 'Fragment' || name === 'Slot') continue;
    templateComponents.push({ name, line: lineAtOffset(src, m.index) });
  }

  return { blocks, templateComponents };
}

export function extractSfcFile(
  filePath: string,
  src: string,
  delegateTsExtractor?: (virtualPath: string, paddedSource: string) => { symbols: TierSymbol[]; edges: TierEdge[] },
): TierFileExtraction {
  const ext = path.extname(filePath).toLowerCase().slice(1);
  const stem = path.basename(filePath, path.extname(filePath));
  const totalLines = Math.max(1, src.split(/\r?\n/).length);
  const split = splitSfcSource(filePath, src);

  const symbols: TierSymbol[] = [
    {
      name: stem,
      fqn: stem,
      kind: 'component',
      startLine: 1,
      endLine: totalLines,
      signature: `<${stem} /> (${ext} SFC)`,
      exported: true,
    },
  ];
  const edges: TierEdge[] = split.templateComponents.map((c) => ({
    fromFqn: stem,
    target: c.name,
    kind: 'renders',
    line: c.line,
  }));

  if (delegateTsExtractor) {
    for (const blk of split.blocks) {
      const virtualPath = `${filePath}.${blk.isTs ? 'ts' : 'js'}`;
      const sub = delegateTsExtractor(virtualPath, blk.paddedSource);
      symbols.push(...sub.symbols);
      edges.push(...sub.edges);
    }
  } else {
    for (const blk of split.blocks) {
      const impRe = /import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
      let im: RegExpExecArray | null;
      while ((im = impRe.exec(blk.paddedSource)) !== null) {
        edges.push({
          fromFqn: stem,
          target: im[1]!,
          kind: 'imports',
          line: lineAtOffset(blk.paddedSource, im.index),
        });
      }
      const fnRe = /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
      let fm: RegExpExecArray | null;
      while ((fm = fnRe.exec(blk.paddedSource)) !== null) {
        const line = lineAtOffset(blk.paddedSource, fm.index);
        symbols.push({
          name: fm[1]!,
          fqn: `${stem}.${fm[1]}`,
          kind: 'function',
          startLine: line,
          endLine: line,
          exported: fm[0].startsWith('export'),
        });
      }
    }
  }

  return { language: ext, symbols, edges };
}
