import * as path from 'node:path';
import { isExistingFileCached } from '../core/file-probe-cache.js';
import { inferLayer, toPosixRelPath } from '../core/paths.js';
import {
  countLines,
  sha1Hex,
  type ExtractedEdge,
  type ExtractedFileRecord,
  type ExtractedSymbol,
} from './protocol.js';

const PS_BUILTIN_VERBS_NOISE = new Set([
  'Write-Host', 'Write-Output', 'Write-Warning', 'Write-Error', 'Write-Verbose', 'Write-Debug',
  'Get-Date', 'Get-Item', 'Get-ChildItem', 'Get-Content', 'Set-Content', 'Add-Content',
  'Test-Path', 'Join-Path', 'Split-Path', 'Resolve-Path', 'New-Item', 'Remove-Item', 'Copy-Item',
  'Move-Item', 'New-Object', 'Add-Member', 'Select-Object', 'Where-Object', 'ForEach-Object',
  'Sort-Object', 'Group-Object', 'Measure-Object', 'ConvertTo-Json', 'ConvertFrom-Json',
  'Invoke-WebRequest', 'Invoke-RestMethod', 'Start-Sleep', 'Start-Process', 'Stop-Process',
  'Get-Process', 'Out-Null', 'Out-String', 'Format-Table', 'Format-List', 'Import-Module',
  'Export-ModuleMember', 'Get-NetIPAddress',
]);

function resolvePsDotSource(repoRoot: string, relPath: string, rawTarget: string): string | null {
  const clean = rawTarget.replaceAll('\\', '/').replace(/^\.\//, '').trim();
  if (!clean || !clean.toLowerCase().endsWith('.ps1')) return null;
  const dir = path.posix.dirname(relPath);
  const candidates = [
    dir === '.' ? clean : path.posix.normalize(`${dir}/${clean}`),
    clean,
  ];
  for (const cand of candidates) {
    if (cand.startsWith('..')) continue;
    const abs = path.resolve(repoRoot, cand);
    if (isExistingFileCached(abs)) {
      try {
        return toPosixRelPath(repoRoot, abs);
      } catch {
        // outside repo
      }
    }
  }
  return null;
}

/**
 * Lightweight zero-dependency PowerShell (.ps1 / .psm1) extractor:
 * extracts `function`/`filter` declarations, dot-source imports, HTTP bridge routes,
 * `/api/...` cross-layer calls, and `Verb-Noun` internal call edges.
 */
export function extractPowerShellFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): ExtractedFileRecord {
  const lines = source.split(/\r?\n/);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const seenImports = new Set<string>();
  const seenRoutes = new Set<string>();
  const seenCalls = new Set<string>();

  const fnDeclRe = /^\s*(?:function|filter)\s+([A-Za-z_][A-Za-z0-9_-]*)\s*(?:\([^)]*\))?\s*\{?/i;
  const dotJoinRe = /^\s*\.\s*\(\s*Join-Path\s+\S+\s+['"]([^'"]+\.ps1)['"]\s*\)/i;
  const dotDirectRe = /^\s*\.\s+['"]?(?:\$PSScriptRoot[\\/]|(?:\.[\\/]))?([^'"\s]+\.ps1)['"]?/i;
  const routeEqRe = /\$path\s+-eq\s+['"](\/api\/[^'"]+)['"](?:.*?-eq\s+['"]([A-Z]+)['"])?/i;
  const routeMatchRe = /\$path\s+-match\s+['"]\^?(\/api\/[^'"$]+)\$?['"](?:.*?-eq\s+['"]([A-Z]+)['"])?/i;
  const apiCallRe = /-(?:Path|Uri)\s+['"`](\/api\/[^'"`?\s]+)/gi;
  const cmdCallRe = /\b([A-Z][a-z]+-[A-Z][A-Za-z0-9]+)\b/g;

  let activeFn: { name: string; fqn: string; startLine: number; depth: number; opened: boolean } | null = null;
  let inBlockComment = false;

  const countBraces = (ln: string): number => {
    let delta = 0;
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < ln.length; i++) {
      const ch = ln[i]!;
      if (!inSingle && !inDouble && ch === '#') break;
      if (ch === '`' && inDouble) { i++; continue; }
      if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
      if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
      if (!inSingle && !inDouble) {
        if (ch === '{') delta++;
        else if (ch === '}') delta--;
      }
    }
    return delta;
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (inBlockComment) {
      if (trimmed.includes('#>')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('<#')) {
      if (!trimmed.includes('#>')) inBlockComment = true;
      continue;
    }
    if (!trimmed || trimmed.startsWith('#')) continue;

    // 1. Dot-source imports
    const dm = dotJoinRe.exec(raw) ?? dotDirectRe.exec(raw);
    if (dm?.[1]) {
      const target = resolvePsDotSource(repoRoot, relPath, dm[1]);
      if (target && target !== relPath && !seenImports.has(target)) {
        seenImports.add(target);
        edges.push({ toFqPath: target, toFqn: target, kind: 'imports', confidence: 'extracted', line: lineNum });
      }
    }

    // 2. Function declarations
    const fm: RegExpExecArray | null = !activeFn ? fnDeclRe.exec(raw) : null;
    if (fm?.[1]) {
      const name: string = fm[1];
      const fqn = `${relPath}#${name}`;
      const delta = countBraces(raw);
      activeFn = { name, fqn, startLine: lineNum, depth: delta, opened: raw.includes('{') };
      if (activeFn.opened && activeFn.depth <= 0) {
        symbols.push({
          fqn,
          name,
          kind: 'function',
          signature: `function ${name}`,
          startLine: lineNum,
          endLine: lineNum,
          isExported: true,
          loc: 1,
        });
        activeFn = null;
      }
      continue;
    }

    if (activeFn) {
      const delta = countBraces(raw);
      if (raw.includes('{')) activeFn.opened = true;
      activeFn.depth += delta;
      if (activeFn.opened && activeFn.depth <= 0) {
        symbols.push({
          fqn: activeFn.fqn,
          name: activeFn.name,
          kind: 'function',
          signature: `function ${activeFn.name}`,
          startLine: activeFn.startLine,
          endLine: lineNum,
          isExported: true,
          loc: Math.max(1, lineNum - activeFn.startLine + 1),
        });
        activeFn = null;
      }
    }

    // 3. HTTP route handlers (e.g. bridge.ps1 `$path -eq "/api/contacts/sync-outlook"`)
    const rm = routeEqRe.exec(raw) ?? routeMatchRe.exec(raw);
    if (rm?.[1]) {
      const method = (rm[2] ?? 'ANY').toUpperCase();
      const normPath = rm[1].replace(/\([^)]+\)/g, '*').replace(/\/+$/, '');
      const sig = `${method} ${normPath}`;
      if (!seenRoutes.has(sig)) {
        seenRoutes.add(sig);
        symbols.push({
          fqn: `${relPath}#${sig}`,
          name: sig,
          kind: 'route',
          signature: sig,
          startLine: lineNum,
          endLine: lineNum,
          isExported: true,
          loc: 1,
        });
      }
    }

    // 4. API seam calls (e.g. `Invoke-PbApi -Method "GET" -Path "/api/cbre/contacts/sync-plan"`)
    apiCallRe.lastIndex = 0;
    let am: RegExpExecArray | null;
    while ((am = apiCallRe.exec(raw)) !== null) {
      const normApi =
        am[1]!
          .replace(/(?<=[A-Za-z0-9_-])(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]+\})$/, '')
          .replace(/\$\([^)]+\)/g, '*')
          .replace(/\$\{[^}]+\}|\$[A-Za-z0-9_]+/g, '*')
          .replace(/\/+$/, '') || '/api';
      const target = `api:${normApi}`;
      const callKey = `${activeFn?.fqn ?? ''}|${target}`;
      if (!seenCalls.has(callKey)) {
        seenCalls.add(callKey);
        edges.push({ fromSymbolFqn: activeFn?.fqn, toFqn: target, kind: 'calls', confidence: 'extracted', line: lineNum });
      }
    }

    // 5. Internal Verb-Noun command calls
    cmdCallRe.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = cmdCallRe.exec(raw)) !== null) {
      const callee = cm[1]!;
      if (PS_BUILTIN_VERBS_NOISE.has(callee)) continue;
      if (activeFn && callee === activeFn.name) continue;
      const callKey = `${activeFn?.fqn ?? ''}|${callee}`;
      if (!seenCalls.has(callKey)) {
        seenCalls.add(callKey);
        edges.push({ fromSymbolFqn: activeFn?.fqn, toFqn: callee, kind: 'calls', confidence: 'extracted', line: lineNum });
      }
    }
  }

  if (activeFn) {
    symbols.push({
      fqn: activeFn.fqn,
      name: activeFn.name,
      kind: 'function',
      signature: `function ${activeFn.name}`,
      startLine: activeFn.startLine,
      endLine: lines.length,
      isExported: true,
      loc: Math.max(1, lines.length - activeFn.startLine + 1),
    });
  }

  return {
    relPath,
    lang: 'powershell',
    mtimeMs: stat.mtimeMs,
    byteSize: stat.byteSize,
    contentHash: sha1Hex(source),
    loc: countLines(source),
    layer: inferLayer(relPath),
    parseError: null,
    symbols,
    edges,
    entities: [],
    entityRelations: [],
    loopIoSites: [],
  };
}
