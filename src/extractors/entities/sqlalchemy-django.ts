import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  normalizeEntityName,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedEntityRelation,
} from '../protocol.js';
import type { EntityProvider } from './protocol.js';

const PY_ORM_MARKER_RE =
  /\b(?:from\s+sqlalchemy|import\s+sqlalchemy|declarative_base|DeclarativeBase|mapped_column|from\s+django\.db|models\.Model)\b/;

export function hasPythonOrmMarkers(source: string): boolean {
  return PY_ORM_MARKER_RE.test(source);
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

export function extractPythonOrmEntities(
  _relPath: string,
  source: string,
): { entities: ExtractedEntity[]; entityRelations: ExtractedEntityRelation[] } {
  const entities: ExtractedEntity[] = [];
  const entityRelations: ExtractedEntityRelation[] = [];
  if (!hasPythonOrmMarkers(source)) return { entities, entityRelations };

  const lines = source.split(/\r?\n/);
  const classRe = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*:/;
  const tablenameRe = /^\s+__tablename__\s*=\s*['"]([^'"]+)['"]/;
  const saFieldRe = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*Mapped\[([^\]]+)\])?\s*=\s*(?:Column|mapped_column)\((.*)\)/;
  const saFkRe = /ForeignKey\(\s*['"]([^'"]+)['"]/;
  const saRelRe = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*[^=]+)?\s*=\s*relationship\(\s*['"]([^'"]+)['"]/;
  const djFieldRe = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*models\.([A-Za-z]+Field)\((.*)\)/;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const match = classRe.exec(line);
    if (!match) {
      i++;
      continue;
    }
    const className = match[1]!;
    const bases = match[2]!;
    const isDjango = /\bmodels\.Model\b/.test(bases);
    const isSqlAlchemy = /\b(?:Base|DeclarativeBase|db\.Model)\b/.test(bases);
    if (!isDjango && !isSqlAlchemy) {
      i++;
      continue;
    }

    const startLine = i + 1;
    let endLine = startLine;
    let tableName: string | undefined;
    const fields: ExtractedEntityField[] = [];
    const pendingRels: ExtractedEntityRelation[] = [];

    let j = i + 1;
    while (j < lines.length) {
      const bodyLine = lines[j]!;
      if (bodyLine.trim().length > 0 && !/^\s/.test(bodyLine)) break;
      endLine = j + 1;

      const tMatch = tablenameRe.exec(bodyLine);
      if (tMatch?.[1]) {
        tableName = tMatch[1];
        j++;
        continue;
      }

      if (isSqlAlchemy) {
        const sf = saFieldRe.exec(bodyLine);
        if (sf) {
          const fname = sf[1]!;
          const mappedType = sf[2]?.trim();
          const args = sf[3] ?? '';
          const pk = /primary_key\s*=\s*True/.test(args);
          const nullableFalse = /nullable\s*=\s*False/.test(args);
          const isOptionalType = mappedType ? /\|\s*None|Optional\[/.test(mappedType) : false;
          const fkMatch = saFkRe.exec(args);
          let refEntity: string | undefined;
          let refField: string | undefined;
          if (fkMatch?.[1]) {
            const parts = fkMatch[1].split('.');
            refEntity = parts[0];
            refField = parts[1] ?? 'id';
          }
          fields.push({
            name: fname,
            type: mappedType ?? (args.split(',')[0]?.trim() || 'column'),
            required: pk || (nullableFalse && !isOptionalType),
            pk,
            refEntity,
            refField,
          });
          if (refEntity) {
            pendingRels.push({
              fromEntity: tableName ?? className,
              fromNorm: normalizeEntityName(tableName ?? className),
              fromField: fname,
              toEntity: refEntity,
              toNorm: normalizeEntityName(refEntity),
              toField: refField ?? 'id',
              cardinality: 'N:1',
              line: j + 1,
            });
          }
          j++;
          continue;
        }
        const sr = saRelRe.exec(bodyLine);
        if (sr?.[1] && sr[2]) {
          // Track relationship metadata only if no explicit FK column already links it.
          fields.push({ name: sr[1], type: `rel<${sr[2]}>`, required: false, refEntity: sr[2] });
        }
      } else if (isDjango) {
        const df = djFieldRe.exec(bodyLine);
        if (df) {
          const fname = df[1]!;
          const ftype = df[2]!;
          const args = df[3] ?? '';
          const pk = /primary_key\s*=\s*True/.test(args);
          const nullable = /\bnull\s*=\s*True/.test(args);
          const firstArg = args.split(',')[0]?.trim() ?? '';
          const targetMatch = /^['"]?([A-Za-z_][A-Za-z0-9_.]*)['"]?/.exec(firstArg);
          const isFk = ftype === 'ForeignKey' || ftype === 'OneToOneField' || ftype === 'ManyToManyField';
          const refEntity = isFk && targetMatch?.[1] && targetMatch[1] !== 'self' ? targetMatch[1] : undefined;
          fields.push({
            name: fname,
            type: ftype,
            required: pk || (!nullable && ftype !== 'ManyToManyField'),
            pk,
            refEntity,
            refField: refEntity ? 'id' : undefined,
          });
          if (refEntity) {
            pendingRels.push({
              fromEntity: className,
              fromNorm: normalizeEntityName(className),
              fromField: fname,
              toEntity: refEntity,
              toNorm: normalizeEntityName(refEntity),
              toField: 'id',
              cardinality: ftype === 'ManyToManyField' ? 'M:N' : ftype === 'OneToOneField' ? '1:1' : 'N:1',
              line: j + 1,
            });
          }
        }
      }
      j++;
    }

    // Skip empty DeclarativeBase subclasses (e.g. `class Base(DeclarativeBase): pass`).
    if (fields.length === 0 && !tableName && /\bDeclarativeBase\b/.test(bases)) {
      i = j;
      continue;
    }

    const displayName = tableName ?? className;
    entities.push({
      name: className,
      normName: normalizeEntityName(displayName),
      sourceKind: 'orm_model',
      startLine,
      endLine,
      fields,
      meta: {
        orm: isDjango ? 'django' : 'sqlalchemy',
        ...(tableName ? { table: tableName } : {}),
      },
    });
    for (const rel of pendingRels) {
      entityRelations.push(rel);
    }
    i = j;
  }

  return { entities, entityRelations };
}

export const sqlalchemyDjangoProvider: EntityProvider = {
  id: 'sqlalchemy-django',
  label: 'SQLAlchemy / Django ORM',
  detect(repoRoot, relFiles) {
    let checked = 0;
    for (const rel of relFiles) {
      const lower = rel.toLowerCase();
      if (!lower.endsWith('.py') && !lower.endsWith('.pyi')) continue;
      const head = readHeadSafe(path.join(repoRoot, rel));
      if (hasPythonOrmMarkers(head)) return true;
      checked++;
      if (checked >= 200) break;
    }
    return false;
  },
};
