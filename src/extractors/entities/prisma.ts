import { inferLayer } from '../../core/paths.js';
import {
  countLines,
  normalizeEntityName,
  sha1Hex,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedEntityRelation,
  type ExtractedFileRecord,
} from '../protocol.js';
import type { EntityProvider } from './protocol.js';

export function extractPrismaFile(
  _repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): ExtractedFileRecord {
  const entities: ExtractedEntity[] = [];
  const entityRelations: ExtractedEntityRelation[] = [];
  const enumNames: string[] = [];

  const enumRe = /enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)\}/g;
  let em: RegExpExecArray | null;
  const enumSet = new Set<string>();
  while ((em = enumRe.exec(source)) !== null) {
    enumSet.add(em[1]!);
    enumNames.push(em[1]!);
  }

  const modelRe = /model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{([\s\S]*?)\}/g;
  let m: RegExpExecArray | null;
  while ((m = modelRe.exec(source)) !== null) {
    const modelName = m[1]!;
    const normName = normalizeEntityName(modelName);
    const startLine = countLines(source.slice(0, m.index));
    const endLine = startLine + countLines(m[0]) - 1;
    const bodyLines = m[2]!.split(/\r?\n/);
    const fields: ExtractedEntityField[] = [];
    const usedEnums: string[] = [];

    for (let i = 0; i < bodyLines.length; i++) {
      const line = bodyLines[i]!.trim();
      if (!line || line.startsWith('//') || line.startsWith('@@')) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 2) continue;
      const fieldName = parts[0]!;
      const rawType = parts[1]!;
      const baseType = rawType.replace(/[?[\]]/g, '');
      const required = !rawType.endsWith('?');
      const isPk = line.includes('@id');
      fields.push({ name: fieldName, type: rawType.replace('?', ''), required, pk: isPk || undefined });
      if (enumSet.has(baseType) && !usedEnums.includes(baseType)) usedEnums.push(baseType);

      const relMatch = /@relation\([^)]*fields:\s*\[([^\]]+)\][^)]*references:\s*\[([^\]]+)\]/i.exec(line);
      if (relMatch) {
        entityRelations.push({
          fromEntity: modelName,
          fromNorm: normName,
          fromField: relMatch[1]!.trim(),
          toEntity: baseType,
          toNorm: normalizeEntityName(baseType),
          toField: relMatch[2]!.trim(),
          cardinality: 'N:1',
          line: startLine + i,
        });
      }
    }

    entities.push({
      name: modelName,
      normName,
      sourceKind: 'prisma_model',
      startLine,
      endLine,
      fields,
      meta: { provider: 'prisma', ...(usedEnums.length > 0 ? { enums: usedEnums } : {}) },
    });
  }

  return {
    relPath,
    lang: 'prisma',
    mtimeMs: stat.mtimeMs,
    byteSize: stat.byteSize,
    contentHash: sha1Hex(source),
    loc: countLines(source),
    layer: inferLayer(relPath),
    parseError: null,
    symbols: [],
    edges: [],
    entities,
    entityRelations,
    loopIoSites: [],
  };
}

export const prismaProvider: EntityProvider = {
  id: 'prisma',
  label: 'Prisma Schema',
  detect(_repoRoot, relFiles) {
    return relFiles.some((f) => f.toLowerCase().endsWith('.prisma'));
  },
};
