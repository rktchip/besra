import { inferLayer } from '../core/paths.js';
import {
  countLines,
  sha1Hex,
  type ExtractedEdge,
  type ExtractedFileRecord,
  type ExtractedHygieneIssue,
  type ExtractedSymbol,
} from './protocol.js';

/**
 * Pure-JS Terraform/HCL extractor: resources, modules, variables, outputs, and cross-refs.
 */
export function extractTerraformFile(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): ExtractedFileRecord {
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const seenRefs = new Set<string>();
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    const resM = /^resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/.exec(trimmed);
    if (resM) {
      const fqn = `${resM[1]!}.${resM[2]!}`;
      symbols.push({ fqn, name: fqn, kind: 'module', signature: `resource "${resM[1]!}" "${resM[2]!}"`, startLine: i + 1, endLine: i + 1, isExported: true, loc: 1 });
      continue;
    }
    const blockM = /^(module|variable|output|data)\s+"([^"]+)"(?:\s+"([^"]+)")?\s*\{/.exec(trimmed);
    if (blockM) {
      const kind = blockM[1]!;
      const fqn = blockM[3] ? `${kind}.${blockM[2]!}.${blockM[3]}` : `${kind}.${blockM[2]!}`;
      symbols.push({ fqn, name: fqn, kind: kind === 'variable' ? 'constant' : 'module', signature: `${kind} "${blockM[2]!}"`, startLine: i + 1, endLine: i + 1, isExported: kind === 'output' || kind === 'module', loc: 1 });
      continue;
    }
    const refRe = /\b((?:module|var|data)\.[A-Za-z_][A-Za-z0-9_]*)/g;
    let rm: RegExpExecArray | null;
    while ((rm = refRe.exec(line)) !== null) {
      const ref = rm[1]!;
      if (!seenRefs.has(ref)) {
        seenRefs.add(ref);
        edges.push({ toFqn: ref, kind: 'imports', confidence: 'extracted', line: i + 1 });
      }
    }
  }

  return {
    relPath,
    lang: 'terraform',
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
 * Pure-JS Docker Compose extractor: services, `depends_on` edges, ports, and `environment:` keys
 * fed into `env_drift` (zero secret values read or stored).
 */
export function extractDockerComposeFile(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): ExtractedFileRecord {
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const hygieneIssues: ExtractedHygieneIssue[] = [];
  const lines = source.split(/\r?\n/);

  let inServices = false;
  let svcIndent = -1;
  let curSvc = '';
  let inSection: '' | 'depends_on' | 'environment' = '';
  let secIndent = -1;
  const seenEnv = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;

    if (indent === 0) {
      inServices = /^services\s*:/.test(trimmed);
      curSvc = '';
      inSection = '';
      svcIndent = -1;
      continue;
    }
    if (!inServices) continue;

    if (svcIndent < 0 || indent <= svcIndent) {
      const m = /^([A-Za-z0-9_.-]+)\s*:/.exec(trimmed);
      if (m) {
        svcIndent = indent;
        curSvc = m[1]!;
        inSection = '';
        symbols.push({ fqn: `${relPath}#${curSvc}`, name: curSvc, kind: 'module', signature: `service ${curSvc}`, startLine: i + 1, endLine: i + 1, isExported: true, loc: 1 });
      }
      continue;
    }

    if (inSection && indent <= secIndent) inSection = '';
    if (/^depends_on\s*:/.test(trimmed)) {
      inSection = 'depends_on';
      secIndent = indent;
      continue;
    }
    if (/^environment\s*:/.test(trimmed)) {
      inSection = 'environment';
      secIndent = indent;
      continue;
    }

    if (inSection === 'depends_on' && curSvc) {
      const depM = /^-\s*([A-Za-z0-9_.-]+)|^([A-Za-z0-9_.-]+)\s*:/.exec(trimmed);
      const dep = depM?.[1] ?? depM?.[2];
      if (dep) edges.push({ fromSymbolFqn: `${relPath}#${curSvc}`, toFqn: dep, kind: 'imports', confidence: 'extracted', line: i + 1 });
    } else if (inSection === 'environment') {
      const envM = /^-\s*([A-Z][A-Z0-9_]{2,})|^([A-Z][A-Z0-9_]{2,})\s*:/.exec(trimmed);
      const key = envM?.[1] ?? envM?.[2];
      if (key && !seenEnv.has(key)) {
        seenEnv.add(key);
        hygieneIssues.push({ kind: 'env_key', line: i + 1, snippet: key });
      }
    }
  }

  return {
    relPath,
    lang: 'compose',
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
    hygieneIssues,
  };
}
