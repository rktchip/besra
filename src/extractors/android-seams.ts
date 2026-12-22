import * as fs from 'node:fs';
import * as path from 'node:path';
import { inferLayer, toPosixRelPath } from '../core/paths.js';
import {
  countLines,
  sha1Hex,
  type ExtractedEdge,
  type ExtractedFileRecord,
  type ExtractedSymbol,
} from './protocol.js';

function resolveGradleModuleBuildFile(repoRoot: string, absFile: string, moduleSpec: string): string | null {
  const segs = moduleSpec.replace(/^:+/, '').split(':').filter(Boolean);
  if (segs.length === 0) return null;
  let dir = path.dirname(absFile);
  const root = path.resolve(repoRoot);
  while (true) {
    for (const fname of ['build.gradle.kts', 'build.gradle']) {
      const candidate = path.join(dir, ...segs, fname);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        try {
          return toPosixRelPath(repoRoot, candidate);
        } catch {
          return null;
        }
      }
    }
    if (dir === root || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  return null;
}

/**
 * Extracts Gradle multi-module topology (`include(":core:model")`, `project(":feature:deals")`)
 * as `imports` edges between module build scripts so module cycles and impact work out of the box.
 */
export function extractGradleFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): ExtractedFileRecord {
  const absFile = path.resolve(repoRoot, relPath);
  const isSettings = /settings\.gradle/i.test(path.basename(relPath));
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const seenEdges = new Set<string>();

  if (!isSettings) {
    const modDir = path.posix.dirname(relPath);
    const modName = modDir === '.' ? ':root' : `:${modDir.replaceAll('/', ':')}`;
    symbols.push({
      fqn: `${relPath}#${modName}`,
      name: modName,
      kind: 'module',
      signature: `gradle module ${modName}`,
      startLine: 1,
      endLine: Math.max(1, countLines(source)),
      isExported: true,
      loc: Math.max(1, countLines(source)),
    });
  }

  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isSettings) {
      const incRe = /["'](:[A-Za-z0-9_.:-]+)["']/g;
      let m: RegExpExecArray | null;
      if (/\binclude\b/.test(line)) {
        while ((m = incRe.exec(line)) !== null) {
          const target = resolveGradleModuleBuildFile(repoRoot, absFile, m[1]!);
          if (target && target !== relPath && !seenEdges.has(target)) {
            seenEdges.add(target);
            edges.push({ toFqPath: target, toFqn: target, kind: 'imports', confidence: 'extracted', line: i + 1 });
          }
        }
      }
    } else {
      const projRe = /\bproject\s*\(\s*(?:path\s*=\s*)?["'](:[A-Za-z0-9_.:-]+)["']\s*\)/g;
      let m: RegExpExecArray | null;
      while ((m = projRe.exec(line)) !== null) {
        const target = resolveGradleModuleBuildFile(repoRoot, absFile, m[1]!);
        if (target && target !== relPath && !seenEdges.has(target)) {
          seenEdges.add(target);
          edges.push({ toFqPath: target, toFqn: target, kind: 'imports', confidence: 'extracted', line: i + 1 });
        }
      }
    }
  }

  return {
    relPath,
    lang: 'gradle',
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

/**
 * Extracts AndroidManifest.xml components (`activity`, `service`, `receiver`, `provider`)
 * and deep-link `<data android:scheme=...>` routes.
 */
export function extractAndroidManifestFile(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): ExtractedFileRecord {
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const compRe = /<(activity|service|receiver|provider)\b[^>]*android:name\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = compRe.exec(source)) !== null) {
    const line = countLines(source.slice(0, m.index));
    const kind = m[1]!.toLowerCase();
    const name = m[2]!.split('.').pop() ?? m[2]!;
    symbols.push({
      fqn: `${relPath}#${m[2]!}`,
      name,
      kind: 'route',
      signature: `<${kind} ${m[2]!}>`,
      startLine: line,
      endLine: line,
      isExported: true,
      loc: 1,
    });
  }
  const linkRe = /<data\b[^>]*android:scheme\s*=\s*["']([^"']+)["'](?:[^>]*android:host\s*=\s*["']([^"']+)["'])?/gi;
  while ((m = linkRe.exec(source)) !== null) {
    const line = countLines(source.slice(0, m.index));
    const uri = `${m[1]!}://${m[2] ?? ''}`;
    symbols.push({
      fqn: `${relPath}#${uri}`,
      name: uri,
      kind: 'route',
      signature: `deeplink ${uri}`,
      startLine: line,
      endLine: line,
      isExported: true,
      loc: 1,
    });
    edges.push({ toFqn: uri, kind: 'exposes_route', confidence: 'extracted', line });
  }

  return {
    relPath,
    lang: 'manifest',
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
