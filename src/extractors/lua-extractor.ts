import path from 'node:path';
import type { TierEdge, TierFileExtraction, TierSymbol } from './tier-types.js';

/** Portable zero-dep fallback for Lua & Luau (native uses lua.rs). */
export function extractLuaFile(filePath: string, src: string): TierFileExtraction {
  const isLuau = filePath.toLowerCase().endsWith('.luau');
  const mod = path.basename(filePath, path.extname(filePath));
  const lines = src.split(/\r?\n/);
  const symbols: TierSymbol[] = [];
  const edges: TierEdge[] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i]!.trim();

    if (isLuau) {
      const ty = /^(export\s+)?type\s+([A-Za-z_][\w]*)/.exec(trimmed);
      if (ty?.[2]) {
        symbols.push({
          name: ty[2],
          fqn: `${mod}.${ty[2]}`,
          kind: 'type',
          startLine: lineNo,
          endLine: lineNo,
          signature: trimmed.slice(0, 160),
          exported: Boolean(ty[1]),
        });
      }
    }

    const req = /\brequire\s*\(?\s*['"]([^'"]+)['"]/.exec(trimmed);
    if (req?.[1]) {
      edges.push({ fromFqn: mod, target: req[1], kind: 'imports', line: lineNo });
    }

    const fn = /^(local\s+)?function\s+([A-Za-z_][\w.:]*)\s*\(/.exec(trimmed);
    if (fn?.[2]) {
      const rawName = fn[2];
      const short = rawName.split(/[.:]/).pop() ?? rawName;
      symbols.push({
        name: short,
        fqn: `${mod}.${rawName}`,
        kind: rawName.includes('.') || rawName.includes(':') ? 'method' : 'function',
        startLine: lineNo,
        endLine: lineNo,
        signature: trimmed.slice(0, 160),
        exported: !fn[1],
      });
    }
  }

  return { language: isLuau ? 'luau' : 'lua', symbols, edges };
}
