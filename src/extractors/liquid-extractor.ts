import path from 'node:path';
import { lineAtOffset, type TierEdge, type TierFileExtraction, type TierSymbol } from './tier-types.js';

export function extractLiquidFile(filePath: string, src: string): TierFileExtraction {
  const stem = path.basename(filePath, path.extname(filePath));
  const totalLines = Math.max(1, src.split(/\r?\n/).length);
  const symbols: TierSymbol[] = [
    {
      name: stem,
      fqn: stem,
      kind: 'section',
      startLine: 1,
      endLine: totalLines,
      signature: `liquid:${stem}`,
      exported: true,
    },
  ];
  const edges: TierEdge[] = [];

  const tagRe = /\{%-?\s*([a-z_]+)\b([\s\S]*?)-?%\}/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(src)) !== null) {
    const kw = m[1]!.toLowerCase();
    const rest = (m[2] ?? '').trim();
    const line = lineAtOffset(src, m.index);

    if (kw === 'render' || kw === 'include' || kw === 'section' || kw === 'sections' || kw === 'layout') {
      const targetMatch = /^['"]([^'"]+)['"]|^([A-Za-z0-9_-]+)/.exec(rest);
      const raw = targetMatch?.[1] ?? targetMatch?.[2];
      if (raw && raw !== 'none') {
        const normalized =
          kw === 'render' || kw === 'include'
            ? `snippets/${raw}.liquid`
            : kw === 'section'
              ? `sections/${raw}.liquid`
              : kw === 'sections'
                ? `sections/${raw}.json`
                : `layout/${raw}.liquid`;
        edges.push({
          fromFqn: stem,
          target: normalized,
          kind: kw === 'render' ? 'renders' : kw === 'include' ? 'includes' : 'imports',
          line,
        });
      }
    } else if (kw === 'assign') {
      const varName = rest.split('=')[0]?.trim();
      if (varName && /^[A-Za-z0-9_-]+$/.test(varName)) {
        symbols.push({
          name: varName,
          fqn: `${stem}.${varName}`,
          kind: 'variable',
          startLine: line,
          endLine: line,
          signature: `assign ${varName}`,
          exported: false,
        });
      }
    } else if (kw === 'capture') {
      const varName = rest.split(/\s+/)[0]?.trim();
      if (varName && /^[A-Za-z0-9_-]+$/.test(varName)) {
        symbols.push({
          name: varName,
          fqn: `${stem}.${varName}`,
          kind: 'variable',
          startLine: line,
          endLine: line,
          signature: `capture ${varName}`,
          exported: false,
        });
      }
    } else if (kw === 'schema') {
      const endIdx = src.indexOf('endschema', m.index + m[0].length);
      const endLine = endIdx >= 0 ? lineAtOffset(src, endIdx) : line;
      symbols.push({
        name: 'schema',
        fqn: `${stem}.schema`,
        kind: 'type',
        startLine: line,
        endLine,
        signature: '{% schema %}',
        exported: true,
      });
    }
  }

  return { language: 'liquid', symbols, edges };
}
