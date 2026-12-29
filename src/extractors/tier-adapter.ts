import { inferLayer, type SupportedLang } from '../core/paths.js';
import {
  countLines,
  sha1Hex,
  type EdgeKind,
  type ExtractedFileRecord,
  type SymbolKind,
} from './protocol.js';
import type { TierFileExtraction, TierSymbol, TierEdge } from './tier-types.js';

function mapTierSymbolKind(kind: TierSymbol['kind']): SymbolKind {
  switch (kind) {
    case 'function':
      return 'function';
    case 'method':
    case 'modifier':
      return 'method';
    case 'class':
    case 'enum':
    case 'contract':
      return 'class';
    case 'struct':
      return 'struct';
    case 'interface':
    case 'type':
      return 'interface';
    case 'event':
    case 'variable':
      return 'constant';
    case 'module':
    case 'component':
    case 'section':
    default:
      return 'module';
  }
}

function mapTierEdgeKind(kind: TierEdge['kind']): EdgeKind {
  switch (kind) {
    case 'calls':
      return 'calls';
    case 'extends':
      return 'extends';
    case 'implements':
      return 'implements';
    case 'imports':
    case 'renders':
    case 'includes':
    default:
      return 'imports';
  }
}

/**
 * Adapts a Tier 1 / Tier 2 portable extractor output (`TierFileExtraction`)
 * into Besra's canonical `ExtractedFileRecord` for `--no-native-binary` fallback.
 */
export function tierToExtractedFileRecord(
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
  lang: SupportedLang,
  tier: TierFileExtraction,
): ExtractedFileRecord {
  return {
    relPath,
    lang,
    mtimeMs: stat.mtimeMs,
    byteSize: stat.byteSize,
    contentHash: sha1Hex(source),
    loc: countLines(source),
    layer: inferLayer(relPath),
    parseError: null,
    symbols: tier.symbols.map((s) => ({
      fqn: `${relPath}#${s.fqn}`,
      name: s.name,
      kind: mapTierSymbolKind(s.kind),
      signature: s.signature ?? '',
      startLine: s.startLine,
      endLine: s.endLine,
      isExported: s.exported,
      loc: Math.max(1, s.endLine - s.startLine + 1),
    })),
    edges: tier.edges.map((e) => ({
      fromSymbolFqn: e.fromFqn ? `${relPath}#${e.fromFqn}` : undefined,
      toFqn: e.target,
      kind: mapTierEdgeKind(e.kind),
      confidence: e.typeOnly ? 'type_only' : 'extracted',
      line: e.line,
    })),
    entities: [],
    entityRelations: [],
    loopIoSites: [],
    hygieneIssues: [],
    reexports: [],
    callSites: [],
  };
}
