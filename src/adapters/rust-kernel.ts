/**
 * Opt-in adapter wrapping vendor/spannercg-local-win's prebuilt codegraph-kernel.node.
 * MIT License — Copyright (c) 2026 Google LLC; Copyright (c) 2026 Colby Mchenry
 *
 * Rules:
 * - Default OFF (enabled only via --fast-kernel or .besra.json "fastKernel": true).
 * - NEVER compiles Rust and NEVER copies .node binaries into Besra's node_modules.
 * - Falls back silently to WASM on marker-bearing files, changed files in arch_check,
 *   parse errors, ABI mismatches, or missing binaries.
 */

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import { getDataDir, inferLayer, type SupportedLang } from '../core/paths.js';
import {
  countLines,
  sha1Hex,
  type ExtractedEdge,
  type ExtractedFileRecord,
  type ExtractedSymbol,
  type SymbolKind,
} from '../extractors/protocol.js';

const EXPECTED_ABI_VERSION = 2;
const NONE = 0xffffffff;
const META_SIZE = 36;
const NODE_ROW_SIZE = 96;
const REF_ROW_SIZE = 40;
const META_NODE_COUNT = 4;
const META_REF_COUNT = 12;
const META_ERRORS_OFF = 20;

interface KernelBuffers {
  meta: Buffer;
  nodes: Buffer;
  edges: Buffer;
  refs: Buffer;
  arena: Buffer;
}

interface KernelContractInfo {
  abiVersion: number;
  kernelVersion: string;
  nodeKinds: string[];
  edgeKinds: string[];
  languages: string[];
}

interface NativeKernelModule {
  extractFile(filePath: string, content: string, language: string): KernelBuffers;
  contractInfo(): KernelContractInfo;
}

export interface RustKernelProbeResult {
  available: boolean;
  path: string | null;
  kernelVersion: string | null;
  abiVersion: number | null;
  languages: string[];
  reason?: string;
}

const require = createRequire(import.meta.url);
const probeCache = new Map<string, { mod: NativeKernelModule | null; info: RustKernelProbeResult }>();

export function candidateKernelPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string[] {
  const candidates: string[] = [];
  const explicit = env.BESRA_KERNEL_PATH?.trim();
  if (explicit) {
    candidates.push(explicit);
    return candidates;
  }
  const joinPath = platform === 'win32' ? path.win32.join : path.posix.join;
  const platArch = `${platform}-${arch}`;
  const besraRoot = path.resolve(import.meta.dirname, '..', '..', '..');
  const rootForJoin = platform === 'win32' ? besraRoot : besraRoot.replaceAll('\\', '/');
  candidates.push(
    joinPath(rootForJoin, 'vendor', 'spannercg-local-win', 'codegraph-kernel', 'prebuilds', platArch, 'codegraph-kernel.node'),
  );
  candidates.push(joinPath(getDataDir(platform, env), 'kernel', platArch, 'codegraph-kernel.node'));
  if (platform === 'win32' && env.LOCALAPPDATA) {
    candidates.push(
      path.win32.join(env.LOCALAPPDATA, 'spannercg-local-win', 'codegraph-kernel', 'prebuilds', platArch, 'codegraph-kernel.node'),
    );
  }
  return candidates;
}

function loadKernelCached(env: NodeJS.ProcessEnv = process.env): { mod: NativeKernelModule | null; info: RustKernelProbeResult } {
  if (env.BESRA_KERNEL_DISABLE === '1') {
    return {
      mod: null,
      info: {
        available: false,
        path: null,
        kernelVersion: null,
        abiVersion: null,
        languages: [],
        reason: 'disabled via BESRA_KERNEL_DISABLE=1',
      },
    };
  }

  const key = `${env.BESRA_KERNEL_PATH ?? ''}|${env.BESRA_DATA_DIR ?? ''}|${env.LOCALAPPDATA ?? ''}`;
  const cached = probeCache.get(key);
  if (cached) return cached;

  const candidates = candidateKernelPaths(env);
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const mod = require(candidate) as NativeKernelModule;
      if (typeof mod?.extractFile !== 'function' || typeof mod?.contractInfo !== 'function') {
        continue;
      }
      const contract = mod.contractInfo();
      if (contract.abiVersion !== EXPECTED_ABI_VERSION) {
        const res = {
          mod: null,
          info: {
            available: false,
            path: candidate,
            kernelVersion: contract.kernelVersion,
            abiVersion: contract.abiVersion,
            languages: [],
            reason: `ABI mismatch (got ${contract.abiVersion}, expected ${EXPECTED_ABI_VERSION})`,
          },
        };
        probeCache.set(key, res);
        return res;
      }
      const res = {
        mod,
        info: {
          available: true,
          path: candidate,
          kernelVersion: contract.kernelVersion,
          abiVersion: contract.abiVersion,
          languages: contract.languages,
        },
      };
      probeCache.set(key, res);
      return res;
    } catch (err) {
      const res = {
        mod: null,
        info: {
          available: false,
          path: candidate,
          kernelVersion: null,
          abiVersion: null,
          languages: [],
          reason: err instanceof Error ? err.message : String(err),
        },
      };
      probeCache.set(key, res);
      return res;
    }
  }

  const missing = {
    mod: null,
    info: {
      available: false,
      path: null,
      kernelVersion: null,
      abiVersion: null,
      languages: [],
      reason: 'no prebuilt codegraph-kernel.node found (WASM fallback active)',
    },
  };
  probeCache.set(key, missing);
  return missing;
}

export function probeRustKernel(env: NodeJS.ProcessEnv = process.env): RustKernelProbeResult {
  return loadKernelCached(env).info;
}

export function resetRustKernelCache(): void {
  probeCache.clear();
}

const PHP_MARKER_RE =
  /\$table\b|\$fillable\b|\b(?:belongsTo|hasMany|hasOne|belongsToMany)\s*\(|Schema::|Route::|\b(?:foreach|for|while|do)\s*\(/;
const KOTLIN_MARKER_RE =
  /@(?:Entity|Dao|Query|Insert|Update|Delete|Composable|GET|POST|PUT|PATCH|DELETE)\b|\bdata\s+class\b|\bForeignKey\b/;
const JAVA_MARKER_RE =
  /@(?:GET|POST|PUT|PATCH|DELETE|Entity|Dao)\b|\b[A-Z]\w*(?:Dto|DTO|Entity)\b/;

export function canRouteToRustKernel(
  lang: SupportedLang,
  source: string,
  opts: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): boolean {
  if (!opts.fastKernel || opts.forceWasm) return false;
  if (lang !== 'php' && lang !== 'kotlin' && lang !== 'java') return false;
  const loaded = loadKernelCached(opts.env);
  if (!loaded.mod || !loaded.info.languages.includes(lang)) return false;

  // Keep Besra's custom signals intact by routing marker-bearing files to WASM.
  if (lang === 'php') {
    if (PHP_MARKER_RE.test(source)) return false;
    if (source.includes('function ') && countLines(source) >= 20) return false;
  } else if (lang === 'kotlin') {
    if (KOTLIN_MARKER_RE.test(source)) return false;
  } else if (lang === 'java') {
    if (JAVA_MARKER_RE.test(source)) return false;
  }
  return true;
}

function readArenaStr(arena: Buffer, row: Buffer, offset: number): string | undefined {
  const off = row.readUInt32LE(offset);
  if (off === NONE) return undefined;
  const len = row.readUInt32LE(offset + 4);
  if (off + len > arena.length) return undefined;
  return arena.toString('utf8', off, off + len);
}

function mapKernelKind(raw: string | undefined): SymbolKind {
  switch (raw) {
    case 'class':
    case 'enum':
    case 'trait':
      return 'class';
    case 'interface':
      return 'interface';
    case 'struct':
      return 'struct';
    case 'method':
    case 'constructor':
      return 'method';
    case 'constant':
      return 'constant';
    default:
      return 'function';
  }
}

export function tryExtractWithRustKernel(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang,
  opts: { fastKernel?: boolean; forceWasm?: boolean; env?: NodeJS.ProcessEnv },
): ExtractedFileRecord | null {
  if (!canRouteToRustKernel(lang, source, opts)) return null;
  const loaded = loadKernelCached(opts.env);
  if (!loaded.mod) return null;

  try {
    const contract = loaded.mod.contractInfo();
    const buffers = loaded.mod.extractFile(relPath, source, lang);
    if (!buffers || buffers.meta.length < META_SIZE) return null;
    if (buffers.meta.readUInt8(0) !== EXPECTED_ABI_VERSION) return null;
    // Defer any file with syntax/parse errors back to canonical WASM extraction.
    if (buffers.meta.readUInt32LE(META_ERRORS_OFF) !== NONE) return null;

    const nodeCount = buffers.meta.readUInt32LE(META_NODE_COUNT);
    const refCount = buffers.meta.readUInt32LE(META_REF_COUNT);
    const symbols: ExtractedSymbol[] = [];
    const edges: ExtractedEdge[] = [];

    for (let i = 0; i < nodeCount; i++) {
      const row = buffers.nodes.subarray(i * NODE_ROW_SIZE, (i + 1) * NODE_ROW_SIZE);
      const rawKind = contract.nodeKinds[row.readUInt8(0)];
      if (rawKind === 'file' || rawKind === 'module' || rawKind === 'namespace' || rawKind === 'package') {
        continue;
      }
      const name = readArenaStr(buffers.arena, row, 20);
      if (!name) continue;
      const fqn = readArenaStr(buffers.arena, row, 28) ?? name;
      const startLine = row.readUInt32LE(4);
      const endLine = Math.max(startLine, row.readUInt32LE(8));
      const signature = readArenaStr(buffers.arena, row, 52) ?? `${rawKind ?? 'fn'} ${name}`;
      symbols.push({
        fqn,
        name,
        kind: mapKernelKind(rawKind),
        signature,
        startLine,
        endLine,
        isExported: true,
        loc: Math.max(1, endLine - startLine + 1),
      });
    }

    for (let i = 0; i < refCount; i++) {
      const row = buffers.refs.subarray(i * REF_ROW_SIZE, (i + 1) * REF_ROW_SIZE);
      const kindIdx = row.readUInt8(4);
      const edgeKind = contract.edgeKinds[kindIdx];
      if (edgeKind !== 'imports') continue;
      const refName = readArenaStr(buffers.arena, row, 16);
      const line = row.readUInt32LE(8);
      if (refName) {
        edges.push({ toFqn: refName, kind: 'imports', line });
      }
    }

    return {
      relPath,
      lang,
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
  } catch {
    return null;
  }
}
