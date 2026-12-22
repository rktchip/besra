import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  normalizeEntityName,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedEntityRelation,
} from '../protocol.js';
import type { EntityProvider } from './protocol.js';

const EFCORE_MARKER_RE =
  /\b(?:DbContext|DbSet<|Microsoft\.EntityFrameworkCore|OnModelCreating|HasForeignKey)\b|\[ForeignKey\(/;

export function hasEfCoreMarkers(source: string): boolean {
  return EFCORE_MARKER_RE.test(source);
}

function readHeadSafe(absPath: string, maxBytes = 8192): string {
  try {
    const fd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const read = fs.readSync(fd, buf, 0, maxBytes, 0);
      return buf.subarray(0, read).toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function extractEfCoreEntities(
  _relPath: string,
  source: string,
): { entities: ExtractedEntity[]; entityRelations: ExtractedEntityRelation[] } {
  const entities: ExtractedEntity[] = [];
  const entityRelations: ExtractedEntityRelation[] = [];
  if (!hasEfCoreMarkers(source)) return { entities, entityRelations };

  const lines = source.split(/\r?\n/);
  const dbContextRe = /\bclass\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?:[A-Za-z0-9_.]*\.)?DbContext\b/;
  const dbSetRe = /\bDbSet<\s*([A-Za-z_][A-Za-z0-9_]*)\s*>\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const tableAttrRe = /\[\s*Table\(\s*"([^"]+)"/;
  const classRe = /\b(?:public|internal)?\s*(?:sealed|partial)?\s*class\s+([A-Za-z_][A-Za-z0-9_]*)\b/;
  const propRe = /^\s*public\s+(?:virtual\s+)?([A-Za-z_][A-Za-z0-9_<>?.,\s]*?)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{\s*get;/;
  const fkAttrRe = /\[\s*ForeignKey\(\s*"([^"]+)"\s*\)\s*\]/;

  const dbSetNames = new Set<string>();
  const ctxMatch = dbContextRe.exec(source);
  const ctxName = ctxMatch?.[1];
  for (let i = 0; i < lines.length; i++) {
    const dm = dbSetRe.exec(lines[i]!);
    if (dm?.[1] && dm[2]) {
      dbSetNames.add(dm[1]);
      entities.push({
        name: dm[1],
        normName: normalizeEntityName(dm[1]),
        sourceKind: 'orm_model',
        startLine: i + 1,
        endLine: i + 1,
        fields: [],
        meta: {
          orm: 'efcore',
          dbSet: dm[2],
          ...(ctxName ? { dbContext: ctxName } : {}),
        },
      });
    }
  }

  let pendingTable: string | undefined;
  let pendingKey = false;
  let pendingFk: string | undefined;
  let currentClass: {
    name: string;
    table?: string;
    startLine: number;
    fields: ExtractedEntityField[];
    rels: ExtractedEntityRelation[];
  } | null = null;
  let braceDepth = 0;
  let classDepth = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    const tm = tableAttrRe.exec(trimmed);
    if (tm?.[1]) pendingTable = tm[1];
    if (/\[\s*Key\s*\]/.test(trimmed)) pendingKey = true;
    const fkm = fkAttrRe.exec(trimmed);
    if (fkm?.[1]) pendingFk = fkm[1];

    const cm = classRe.exec(line);
    if (cm?.[1] && !dbContextRe.test(line)) {
      const name = cm[1];
      if (pendingTable || dbSetNames.has(name) || /\[\s*(?:Key|ForeignKey)\b/.test(source)) {
        currentClass = {
          name,
          table: pendingTable,
          startLine: i + 1,
          fields: [],
          rels: [],
        };
        classDepth = braceDepth + (line.includes('{') ? 1 : 0);
      }
      pendingTable = undefined;
    }

    if (currentClass) {
      const pm = propRe.exec(line);
      if (pm?.[1] && pm[2]) {
        const type = pm[1].trim();
        const name = pm[2];
        const nullable = type.endsWith('?');
        const isPk = pendingKey || /^Id$/i.test(name);
        const refEntity = pendingFk ? name : undefined;
        currentClass.fields.push({
          name,
          type,
          required: isPk || !nullable,
          pk: isPk,
          refEntity: pendingFk ? type.replace(/\?$/, '') : undefined,
          refField: pendingFk ? 'Id' : undefined,
        });
        if (pendingFk && !/^(?:int|long|string|Guid|bool|decimal|double|float)\??$/i.test(type)) {
          currentClass.rels.push({
            fromEntity: currentClass.table ?? currentClass.name,
            fromNorm: normalizeEntityName(currentClass.table ?? currentClass.name),
            fromField: pendingFk,
            toEntity: type.replace(/\?$/, ''),
            toNorm: normalizeEntityName(type.replace(/\?$/, '')),
            toField: 'Id',
            cardinality: 'N:1',
            line: i + 1,
          });
        } else if (refEntity && /Id$/i.test(name) && name.length > 2) {
          const target = name.slice(0, -2);
          currentClass.rels.push({
            fromEntity: currentClass.table ?? currentClass.name,
            fromNorm: normalizeEntityName(currentClass.table ?? currentClass.name),
            fromField: name,
            toEntity: target,
            toNorm: normalizeEntityName(target),
            toField: 'Id',
            cardinality: 'N:1',
            line: i + 1,
          });
        }
        pendingKey = false;
        pendingFk = undefined;
      }
    }

    for (const ch of line) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        if (currentClass && classDepth >= 0 && braceDepth < classDepth) {
          if (currentClass.fields.length > 0 && !dbSetNames.has(currentClass.name)) {
            entities.push({
              name: currentClass.name,
              normName: normalizeEntityName(currentClass.table ?? currentClass.name),
              sourceKind: 'orm_model',
              startLine: currentClass.startLine,
              endLine: i + 1,
              fields: currentClass.fields,
              meta: {
                orm: 'efcore',
                ...(currentClass.table ? { table: currentClass.table } : {}),
              },
            });
          } else if (currentClass.fields.length > 0) {
            const existing = entities.find((e) => e.name === currentClass!.name && e.fields.length === 0);
            if (existing) {
              existing.startLine = currentClass.startLine;
              existing.endLine = i + 1;
              existing.fields = currentClass.fields;
              if (currentClass.table) existing.meta = { ...(existing.meta ?? {}), table: currentClass.table };
            }
          }
          entityRelations.push(...currentClass.rels);
          currentClass = null;
          classDepth = -1;
        }
      }
    }
  }

  return { entities, entityRelations };
}

export const efCoreProvider: EntityProvider = {
  id: 'efcore',
  label: 'EF Core',
  detect(repoRoot, relFiles) {
    let checked = 0;
    for (const rel of relFiles) {
      if (!rel.toLowerCase().endsWith('.cs')) continue;
      const head = readHeadSafe(path.join(repoRoot, rel));
      if (hasEfCoreMarkers(head)) return true;
      checked++;
      if (checked >= 200) break;
    }
    return false;
  },
};
