import path from 'node:path';
import { findBlockEndLine, type TierEdge, type TierFileExtraction, type TierSymbol } from './tier-types.js';

/** Portable zero-dep fallback for Solidity (native uses solidity.rs). */
export function extractSolidityFile(filePath: string, src: string): TierFileExtraction {
  const mod = path.basename(filePath, path.extname(filePath));
  const lines = src.split(/\r?\n/);
  const symbols: TierSymbol[] = [];
  const edges: TierEdge[] = [];
  let currentContract: string | null = null;
  let currentEnd = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    if (currentContract && lineNo > currentEnd) currentContract = null;
    const trimmed = lines[i]!.trim();
    const fromFqn = currentContract ? `${mod}.${currentContract}` : mod;

    const imp = /^import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/.exec(trimmed);
    if (imp?.[1]) {
      edges.push({ fromFqn: mod, target: imp[1], kind: 'imports', line: lineNo });
      continue;
    }

    const cDecl = /^(?:abstract\s+)?(contract|interface|library)\s+([A-Za-z_][\w]*)(?:\s+is\s+([^{]+))?/.exec(trimmed);
    if (cDecl?.[2]) {
      const name = cDecl[2];
      const endLine = findBlockEndLine(lines, i);
      const fqn = `${mod}.${name}`;
      symbols.push({
        name,
        fqn,
        kind: cDecl[1] === 'interface' ? 'interface' : cDecl[1] === 'library' ? 'module' : 'contract',
        startLine: lineNo,
        endLine,
        signature: trimmed.slice(0, 160),
        exported: true,
      });
      if (cDecl[3]) {
        for (const base of cDecl[3]
          .split(',')
          .map((s) => s.trim().split('(')[0] ?? '')
          .filter(Boolean)) {
          edges.push({ fromFqn: fqn, target: base, kind: 'extends', line: lineNo });
        }
      }
      currentContract = name;
      currentEnd = endLine;
      continue;
    }

    const member = /^(function|modifier|event|error|struct|enum)\s+([A-Za-z_][\w]*)/.exec(trimmed);
    if (member?.[1] && member[2]) {
      const kw = member[1];
      const name = member[2];
      const endLine = trimmed.includes('{') ? findBlockEndLine(lines, i) : lineNo;
      symbols.push({
        name,
        fqn: `${fromFqn}.${name}`,
        kind:
          kw === 'function'
            ? currentContract
              ? 'method'
              : 'function'
            : kw === 'error'
              ? 'type'
              : (kw as TierSymbol['kind']),
        startLine: lineNo,
        endLine,
        signature: trimmed.slice(0, 160),
        exported: kw !== 'function' || /\b(?:external|public)\b/.test(trimmed),
      });
    }
  }

  return { language: 'solidity', symbols, edges };
}
