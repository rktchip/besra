import path from 'node:path';
import type { TierEdge, TierFileExtraction, TierSymbol } from './tier-types.js';

/** Portable zero-dep fallback for --no-native-binary mode (native uses ruby.rs). */
export function extractRubyFile(filePath: string, src: string): TierFileExtraction {
  const mod = path.basename(filePath, path.extname(filePath));
  const lines = src.split(/\r?\n/);
  const symbols: TierSymbol[] = [];
  const edges: TierEdge[] = [];
  const scope: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i]!.trim();
    const cur = scope.length ? `${mod}::${scope.join('::')}` : mod;

    const req = /^require(?:_relative)?\s*\(?\s*['"]([^'"]+)['"]/.exec(trimmed);
    if (req?.[1]) {
      edges.push({ fromFqn: cur, target: req[1], kind: 'imports', line: lineNo });
      continue;
    }

    const inc = /^(?:include|extend|prepend)\s+([A-Z][\w:]*)/.exec(trimmed);
    if (inc?.[1]) {
      edges.push({ fromFqn: cur, target: inc[1], kind: 'implements', line: lineNo });
      continue;
    }

    const cm = /^(module|class)\s+([A-Z][\w:]*)(?:\s*<\s*([A-Z][\w:]*))?/.exec(trimmed);
    if (cm?.[2]) {
      const fqn = `${cur}::${cm[2]}`;
      symbols.push({
        name: cm[2],
        fqn,
        kind: cm[1] === 'module' ? 'module' : 'class',
        startLine: lineNo,
        endLine: lineNo,
        signature: trimmed.slice(0, 160),
        exported: true,
      });
      if (cm[3]) edges.push({ fromFqn: fqn, target: cm[3], kind: 'extends', line: lineNo });
      scope.push(cm[2]);
      continue;
    }

    const def = /^def\s+(?:self\.)?([a-zA-Z_][\w?!]*)/.exec(trimmed);
    if (def?.[1]) {
      symbols.push({
        name: def[1],
        fqn: `${cur}#${def[1]}`,
        kind: scope.length ? 'method' : 'function',
        startLine: lineNo,
        endLine: lineNo,
        signature: trimmed.slice(0, 160),
        exported: !def[1].startsWith('_'),
      });
    } else if (trimmed === 'end' && scope.length > 0) {
      scope.pop();
    }
  }

  return { language: 'ruby', symbols, edges };
}
