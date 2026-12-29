import path from 'node:path';
import { findBlockEndLine, type TierEdge, type TierFileExtraction, type TierSymbol } from './tier-types.js';

/** Portable zero-dep fallback for --no-native-binary mode (native uses dart.rs). */
export function extractDartFile(filePath: string, src: string): TierFileExtraction {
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

    const imp = /^(?:import|export|part(?:\s+of)?)\s+['"]([^'"]+)['"]/.exec(trimmed);
    if (imp?.[1]) {
      edges.push({ fromFqn: mod, target: imp[1], kind: 'imports', line: lineNo });
      continue;
    }

    const cls =
      /^(?:(?:abstract|base|final|interface|sealed|mixin)\s+)*(class|mixin|extension|enum)\s+([A-Za-z_][\w]*)(?:<[^>]+>)?(.*)$/.exec(
        trimmed,
      );
    if (cls) {
      const kw = cls[1]!;
      const name = cls[2]!;
      const rest = cls[3] ?? '';
      const endLine = findBlockEndLine(lines, i);
      const fqn = `${mod}.${name}`;
      symbols.push({
        name,
        fqn,
        kind: kw === 'enum' ? 'enum' : kw === 'mixin' || kw === 'extension' ? 'interface' : 'class',
        startLine: lineNo,
        endLine,
        signature: trimmed.slice(0, 160),
        exported: !name.startsWith('_'),
      });
      const extMatch = /\bextends\s+([A-Za-z_][\w]*)/.exec(rest);
      if (extMatch?.[1]) edges.push({ fromFqn: fqn, target: extMatch[1], kind: 'extends', line: lineNo });
      const withImpl = /\b(?:with|implements)\s+([^{]+)/.exec(rest);
      if (withImpl?.[1]) {
        for (const t of withImpl[1]
          .split(',')
          .map((s) => s.trim().split(/[< ]/)[0] ?? '')
          .filter(Boolean)) {
          edges.push({ fromFqn: fqn, target: t, kind: 'implements', line: lineNo });
        }
      }
      currentType = name;
      currentTypeEnd = endLine;
      continue;
    }

    const fn =
      /^(?:static\s+)?(?:Future<[^>]+>|Stream<[^>]+>|void|[A-Z][\w<>?]*|[a-z_][\w<>?]*)\s+([a-zA-Z_][\w]*)\s*\([^;]*\)\s*(?:async\s*)?(?:\{|=>)/.exec(
        trimmed,
      );
    if (fn?.[1] && !['if', 'for', 'while', 'switch', 'catch'].includes(fn[1])) {
      const name = fn[1];
      const endLine = trimmed.includes('{') ? findBlockEndLine(lines, i) : lineNo;
      symbols.push({
        name,
        fqn: `${fromFqn}.${name}`,
        kind: currentType ? 'method' : 'function',
        startLine: lineNo,
        endLine,
        signature: trimmed.slice(0, 160),
        exported: !name.startsWith('_'),
      });
    }
  }

  return { language: 'dart', symbols, edges };
}
