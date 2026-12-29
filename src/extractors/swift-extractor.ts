import path from 'node:path';
import { findBlockEndLine, type TierEdge, type TierFileExtraction, type TierSymbol } from './tier-types.js';

/** Portable zero-dep fallback for --no-native-binary mode (native uses swift.rs). */
export function extractSwiftFile(filePath: string, src: string): TierFileExtraction {
  const mod = path.basename(filePath, path.extname(filePath));
  const lines = src.split(/\r?\n/);
  const symbols: TierSymbol[] = [];
  const edges: TierEdge[] = [];
  let currentType: string | null = null;
  let currentTypeEnd = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    if (currentType && lineNo > currentTypeEnd) currentType = null;
    const trimmed = lines[i]!.trim();
    const fromFqn = currentType ? `${mod}.${currentType}` : mod;

    const imp = /^import\s+(?:struct\s+|class\s+|func\s+|enum\s+)?([A-Za-z_][\w.]*)/.exec(trimmed);
    if (imp?.[1]) {
      edges.push({ fromFqn: mod, target: imp[1], kind: 'imports', line: lineNo });
      continue;
    }

    const typeDecl =
      /^(?:(?:public|internal|open|private|fileprivate|final|indirect|@[\w()]+)\s+)*(class|struct|enum|protocol|actor|extension)\s+([A-Za-z_][\w]*)(?:<[^>]+>)?(?:\s*:\s*([^{]+))?/.exec(
        trimmed,
      );
    if (typeDecl) {
      const kw = typeDecl[1]!;
      const name = typeDecl[2]!;
      const endLine = findBlockEndLine(lines, i);
      const fqn = `${mod}.${name}`;
      symbols.push({
        name,
        fqn,
        kind:
          kw === 'protocol'
            ? 'interface'
            : kw === 'struct'
              ? 'struct'
              : kw === 'enum'
                ? 'enum'
                : kw === 'extension'
                  ? 'module'
                  : 'class',
        startLine: lineNo,
        endLine,
        signature: trimmed.slice(0, 160),
        exported: !/\b(?:file)?private\b/.test(trimmed),
      });
      if (typeDecl[3]) {
        for (const base of typeDecl[3]
          .split(',')
          .map((s) => s.trim().split('<')[0] ?? '')
          .filter(Boolean)) {
          edges.push({ fromFqn: fqn, target: base, kind: 'implements', line: lineNo });
        }
      }
      currentType = name;
      currentTypeEnd = endLine;
      continue;
    }

    const fnDecl =
      /^(?:(?:public|internal|open|private|fileprivate|static|class|override|mutating|nonisolated|@[\w()]+)\s+)*(?:func\s+([A-Za-z_][\w]*)|(init)\??\s*\()/.exec(
        trimmed,
      );
    if (fnDecl) {
      const name = fnDecl[1] ?? fnDecl[2]!;
      const endLine = findBlockEndLine(lines, i);
      symbols.push({
        name,
        fqn: `${fromFqn}.${name}`,
        kind: currentType ? 'method' : 'function',
        startLine: lineNo,
        endLine,
        signature: trimmed.slice(0, 160),
        exported: !/\b(?:file)?private\b/.test(trimmed),
      });
    }
  }

  return { language: 'swift', symbols, edges };
}
