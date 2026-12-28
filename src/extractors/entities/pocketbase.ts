import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StoredFileStat } from '../../adapters/sqlite-store.js';
import {
  countLines,
  normalizeEntityName,
  sha1Hex,
  type ExtractedEdge,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedEntityRelation,
  type ExtractedFileRecord,
  type ExtractedLoopIo,
  type ExtractedSymbol,
} from '../protocol.js';
import type {
  EntityProvider,
  ProviderCheckContext,
  ProviderCheckFinding,
  SchemaDiffEntry,
  SchemaDiffOptions,
  SchemaDiffResult,
} from './protocol.js';

interface PbFieldDef {
  name: string;
  type: string;
  required?: boolean;
  values?: string[];
  options?: {
    values?: string[];
    collectionId?: string;
    maxSelect?: number | null;
  };
  collectionId?: string;
  maxSelect?: number | null;
}

interface PbCollection {
  id: string;
  name: string;
  type: string;
  system?: boolean;
  fields: PbFieldDef[];
  listRule: string | null;
  viewRule: string | null;
  createRule: string | null;
  updateRule: string | null;
  deleteRule: string | null;
}

const PB_SYSTEM_FIELDS = new Set(['id', 'created', 'updated', 'collectionId', 'collectionName', 'expand']);

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeCollectionRow(raw: Record<string, unknown>): PbCollection | null {
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || raw.system === 1 || raw.system === true || name.startsWith('_')) return null;

  // PocketBase v0.23+ uses `fields`; older PocketBase uses `schema`.
  const rawFields = raw.fields ?? raw.schema ?? [];
  const parsedFields = parseJsonSafe<PbFieldDef[]>(rawFields, []);
  const fields = Array.isArray(parsedFields)
    ? parsedFields.filter((f): f is PbFieldDef => Boolean(f && typeof f.name === 'string'))
    : [];

  const normRule = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : name,
    name,
    type: typeof raw.type === 'string' ? raw.type : 'base',
    system: false,
    fields,
    listRule: normRule(raw.listRule),
    viewRule: normRule(raw.viewRule),
    createRule: normRule(raw.createRule),
    updateRule: normRule(raw.updateRule),
    deleteRule: normRule(raw.deleteRule),
  };
}

function effectivePbDataMtime(dbPath: string): number {
  const baseMtime = Math.trunc(fs.statSync(dbPath).mtimeMs);
  const walPath = `${dbPath}-wal`;
  if (fs.existsSync(walPath)) {
    return Math.max(baseMtime, Math.trunc(fs.statSync(walPath).mtimeMs));
  }
  return baseMtime;
}

const PB_ROOT_PREFIXES = ['', 'pb', 'pocketbase', 'vendor'] as const;

function readTier1DataDb(repoRoot: string): { tier: string; collections: PbCollection[]; mtimeMs: number; byteSize: number } | null {
  for (const prefix of PB_ROOT_PREFIXES) {
    const base = prefix ? path.join(repoRoot, prefix) : repoRoot;
    const dbPath = path.join(base, 'pb_data', 'data.db');
    if (!fs.existsSync(dbPath)) continue;
    let db: DatabaseSync | null = null;
    try {
      const mtimeMs = effectivePbDataMtime(dbPath);
      const byteSize = fs.statSync(dbPath).size;
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000;');
      const cols = db.prepare('PRAGMA table_info(_collections)').all() as Array<{ name: string }>;
      if (cols.length === 0) continue;
      const fieldCol = cols.some((c) => c.name === 'fields')
        ? 'fields'
        : cols.some((c) => c.name === 'schema')
          ? 'schema'
          : null;
      if (!fieldCol) continue;
      const rows = db
        .prepare(
          `SELECT id, name, type, system, ${fieldCol} AS fields, listRule, viewRule, createRule, updateRule, deleteRule FROM _collections`,
        )
        .all() as Array<Record<string, unknown>>;
      const collections = rows.map(normalizeCollectionRow).filter((c): c is PbCollection => c !== null);
      const tier = prefix ? `${prefix}/pb_data/data.db` : 'pb_data/data.db';
      return { tier, collections, mtimeMs, byteSize };
    } catch {
      continue;
    } finally {
      if (db) db.close();
    }
  }
  return null;
}

function readTier2SchemaJson(repoRoot: string): { tier: string; collections: PbCollection[]; mtimeMs: number; byteSize: number } | null {
  for (const prefix of PB_ROOT_PREFIXES) {
    const base = prefix ? path.join(repoRoot, prefix) : repoRoot;
    const schemaPath = path.join(base, 'pb_schema.json');
    if (!fs.existsSync(schemaPath)) continue;
    try {
      const stat = fs.statSync(schemaPath);
      const raw = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as unknown;
      const arr = Array.isArray(raw)
        ? raw
        : raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown[] }).items)
          ? (raw as { items: unknown[] }).items
          : [];
      const collections = arr
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        .map(normalizeCollectionRow)
        .filter((c): c is PbCollection => c !== null);
      return {
        tier: prefix ? `${prefix}/pb_schema.json` : 'pb_schema.json',
        collections,
        mtimeMs: Math.trunc(stat.mtimeMs),
        byteSize: stat.size,
      };
    } catch {
      continue;
    }
  }
  return null;
}

function readTier3Migrations(repoRoot: string): { tier: string; collections: PbCollection[]; mtimeMs: number; byteSize: number } | null {
  let prefixFound = '';
  let migDir = '';
  let files: string[] = [];
  for (const prefix of PB_ROOT_PREFIXES) {
    const cand = prefix ? path.join(repoRoot, prefix, 'pb_migrations') : path.join(repoRoot, 'pb_migrations');
    if (!fs.existsSync(cand)) continue;
    const list = fs.readdirSync(cand).filter((f) => f.endsWith('.js')).sort();
    if (list.length > 0) {
      prefixFound = prefix;
      migDir = cand;
      files = list;
      break;
    }
  }
  if (!migDir || files.length === 0) return null;

  const collections = new Map<string, PbCollection>();
  let maxMtime = 0;
  let totalBytes = 0;

  for (const file of files) {
    const full = path.join(migDir, file);
    const stat = fs.statSync(full);
    maxMtime = Math.max(maxMtime, Math.trunc(stat.mtimeMs));
    totalBytes += stat.size;
    const src = fs.readFileSync(full, 'utf8');

    // Parse `new Collection({ name: "...", type: "...", fields/schema: [...], listRule: ... })`
    const colRe = /new\s+Collection\s*\(\s*(\{[\s\S]*?\})\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = colRe.exec(src)) !== null) {
      const block = m[1]!;
      const name = /name\s*:\s*['"]([^'"]+)['"]/.exec(block)?.[1];
      if (!name) continue;
      const id = /id\s*:\s*['"]([^'"]+)['"]/.exec(block)?.[1] ?? name;
      const type = /type\s*:\s*['"]([^'"]+)['"]/.exec(block)?.[1] ?? 'base';
      const ruleVal = (key: string): string | null => {
        const rm = new RegExp(`${key}\\s*:\\s*(null|['"]([^'"]*)['"])`).exec(block);
        if (!rm || rm[1] === 'null') return null;
        return rm[2] ?? '';
      };

      const fields: PbFieldDef[] = [];
      const fBlock = /(?:fields|schema)\s*:\s*\[([\s\S]*?)\]/.exec(block)?.[1] ?? '';
      const fEntryRe = /\{([^{}]*)\}/g;
      let fm: RegExpExecArray | null;
      while ((fm = fEntryRe.exec(fBlock)) !== null) {
        const fTxt = fm[1]!;
        const fName = /name\s*:\s*['"]([^'"]+)['"]/.exec(fTxt)?.[1];
        const fType = /type\s*:\s*['"]([^'"]+)['"]/.exec(fTxt)?.[1] ?? 'text';
        if (!fName) continue;
        const required = /required\s*:\s*true/.test(fTxt);
        const colId = /collectionId\s*:\s*['"]([^'"]+)['"]/.exec(fTxt)?.[1];
        const maxSelMatch = /maxSelect\s*:\s*(\d+)/.exec(fTxt);
        fields.push({
          name: fName,
          type: fType,
          required,
          ...(colId ? { collectionId: colId } : {}),
          ...(maxSelMatch ? { maxSelect: Number(maxSelMatch[1]) } : {}),
        });
      }

      collections.set(name, {
        id,
        name,
        type,
        fields,
        listRule: ruleVal('listRule'),
        viewRule: ruleVal('viewRule'),
        createRule: ruleVal('createRule'),
        updateRule: ruleVal('updateRule'),
        deleteRule: ruleVal('deleteRule'),
      });
    }
  }

  if (collections.size === 0) return null;
  return {
    tier: prefixFound ? `${prefixFound}/pb_migrations` : 'pb_migrations',
    collections: [...collections.values()],
    mtimeMs: maxMtime,
    byteSize: totalBytes,
  };
}

export function resolvePocketBaseSchema(repoRoot: string): {
  tier: string;
  collections: PbCollection[];
  mtimeMs: number;
  byteSize: number;
} | null {
  return readTier1DataDb(repoRoot) ?? readTier2SchemaJson(repoRoot) ?? readTier3Migrations(repoRoot);
}

function buildRecordFromCollections(resolved: {
  tier: string;
  collections: PbCollection[];
  mtimeMs: number;
  byteSize: number;
}): ExtractedFileRecord {
  const nameById = new Map<string, string>();
  for (const col of resolved.collections) {
    nameById.set(col.id, col.name);
    nameById.set(col.name, col.name);
  }

  const entities: ExtractedEntity[] = [];
  const entityRelations: ExtractedEntityRelation[] = [];

  for (const col of resolved.collections) {
    const normName = normalizeEntityName(col.name);
    const fields: ExtractedEntityField[] = [];
    const selectEnums: Record<string, string[]> = {};
    const expandPaths: string[] = [];

    for (const f of col.fields) {
      if (f.name === 'id') {
        fields.push({ name: 'id', type: 'text', required: true, pk: true });
        continue;
      }
      const field: ExtractedEntityField = {
        name: f.name,
        type: f.type,
        required: Boolean(f.required),
      };
      if (f.type === 'select') {
        const vals = f.values ?? f.options?.values ?? [];
        if (vals.length > 0) selectEnums[f.name] = vals;
      }
      if (f.type === 'relation') {
        const targetId = f.collectionId ?? f.options?.collectionId ?? '';
        const targetName = nameById.get(targetId) ?? targetId;
        const maxSelect = f.maxSelect ?? f.options?.maxSelect ?? 1;
        if (targetName) {
          field.refEntity = targetName;
          field.refField = 'id';
          expandPaths.push(f.name);
          entityRelations.push({
            fromEntity: col.name,
            fromNorm: normName,
            fromField: f.name,
            toEntity: targetName,
            toNorm: normalizeEntityName(targetName),
            toField: 'id',
            cardinality: maxSelect === 1 ? 'N:1' : 'M:N',
            line: 1,
          });
        }
      }
      fields.push(field);
    }

    if (!fields.some((f) => f.name === 'id')) {
      fields.unshift({ name: 'id', type: 'text', required: true, pk: true });
    }

    entities.push({
      name: col.name,
      normName,
      sourceKind: 'pocketbase_collection',
      startLine: 1,
      endLine: 1,
      fields,
      meta: {
        provider: 'pocketbase',
        tier: resolved.tier,
        collectionType: col.type,
        rules: {
          list: col.listRule,
          view: col.viewRule,
          create: col.createRule,
          update: col.updateRule,
          delete: col.deleteRule,
        },
        ...(Object.keys(selectEnums).length > 0 ? { selectEnums } : {}),
        ...(expandPaths.length > 0 ? { expandPaths } : {}),
      },
    });
  }

  return {
    relPath: resolved.tier.endsWith('pb_migrations') ? `${resolved.tier}/_resolved.js` : resolved.tier,
    lang: resolved.tier.endsWith('.db') ? 'sql' : 'js',
    mtimeMs: resolved.mtimeMs,
    byteSize: resolved.byteSize,
    contentHash: sha1Hex(JSON.stringify(resolved.collections)),
    loc: resolved.collections.length,
    layer: 'schema',
    parseError: null,
    symbols: [],
    edges: [],
    entities,
    entityRelations,
    loopIoSites: [],
  };
}

function extractPbHooks(
  repoRoot: string,
  storedStats: ReadonlyMap<string, StoredFileStat>,
): ExtractedFileRecord[] {
  const records: ExtractedFileRecord[] = [];
  for (const prefix of PB_ROOT_PREFIXES) {
    const hooksDir = prefix ? path.join(repoRoot, prefix, 'pb_hooks') : path.join(repoRoot, 'pb_hooks');
    if (!fs.existsSync(hooksDir)) continue;
    for (const name of fs.readdirSync(hooksDir).sort()) {
      if (!name.endsWith('.pb.js')) continue;
      const relPath = prefix ? `${prefix}/pb_hooks/${name}` : `pb_hooks/${name}`;
      const abs = path.join(hooksDir, name);
      const stat = fs.statSync(abs);
      const prev = storedStats.get(relPath);
      if (prev && prev.mtimeMs === Math.trunc(stat.mtimeMs) && prev.byteSize === stat.size) {
        continue;
      }
      const source = fs.readFileSync(abs, 'utf8');
    const symbols: ExtractedSymbol[] = [];
    const edges: ExtractedEdge[] = [];
    const entities: ExtractedEntity[] = [];
    const loopIoSites: ExtractedLoopIo[] = [];

    const routeRe = /routerAdd\s*\(\s*['"]([A-Z]+)['"]\s*,\s*['"]([^'"]+)['"]/g;
    let rm: RegExpExecArray | null;
    while ((rm = routeRe.exec(source)) !== null) {
      const line = countLines(source.slice(0, rm.index));
      const sig = `${rm[1]!} ${rm[2]!}`;
      symbols.push({
        fqn: `${relPath}#${sig}`,
        name: sig,
        kind: 'route',
        signature: sig,
        startLine: line,
        endLine: line,
        isExported: true,
        loc: 1,
      });
    }

    // Extract bootstrap schema helper calls like ensureCollection("contacts", [ T("name"), N("count"), B("flag") ])
    const ensureRe = /ensureCollection\s*\(\s*['"]([A-Za-z0-9_]+)['"]\s*,\s*\[([\s\S]*?)\]/g;
    let em: RegExpExecArray | null;
    while ((em = ensureRe.exec(source)) !== null) {
      const colName = em[1]!;
      const body = em[2]!;
      const startLine = countLines(source.slice(0, em.index));
      const endLine = countLines(source.slice(0, em.index + em[0].length));
      const fields: ExtractedEntityField[] = [];
      const seenFld = new Set<string>();
      const helperFldRe = /\b([TLNB])\s*\(\s*['"]([A-Za-z0-9_]+)['"]/g;
      let fm: RegExpExecArray | null;
      while ((fm = helperFldRe.exec(body)) !== null) {
        const code = fm[1]!;
        const fname = fm[2]!;
        if (seenFld.has(fname)) continue;
        seenFld.add(fname);
        const ftype = code === 'N' ? 'number' : code === 'B' ? 'bool' : 'text';
        fields.push({ name: fname, type: ftype, required: false });
      }
      const objFldRe = /name\s*:\s*['"]([A-Za-z0-9_]+)['"]/g;
      while ((fm = objFldRe.exec(body)) !== null) {
        const fname = fm[1]!;
        if (seenFld.has(fname)) continue;
        seenFld.add(fname);
        fields.push({ name: fname, type: 'text', required: false });
      }
      entities.push({
        name: colName,
        normName: normalizeEntityName(colName),
        sourceKind: 'pocketbase_collection',
        startLine,
        endLine,
        fields,
        meta: { provider: 'pocketbase', source: 'pb_hooks' },
      });
    }

    const hookRe = /onRecord\w*\s*\([\s\S]*?,\s*['"]([A-Za-z0-9_]+)['"]\s*\)/g;
    let hm: RegExpExecArray | null;
    while ((hm = hookRe.exec(source)) !== null) {
      const line = countLines(source.slice(0, hm.index));
      edges.push({
        toFqn: normalizeEntityName(hm[1]!),
        kind: 'queries_entity',
        line,
      });
    }

    const lines = source.split(/\r?\n/);
    let loopDepth = 0;
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i]!;
      if (/\b(?:for|while)\s*\(/.test(ln) || /\.forEach\s*\(/.test(ln)) loopDepth++;
      if (loopDepth > 0 && /\$app\.find(?:RecordById|RecordsByFilter|FirstRecordByData)\s*\(/.test(ln)) {
        loopIoSites.push({ line: i + 1, ioKind: 'db_query', snippet: ln.trim().slice(0, 120) });
      }
      if (loopDepth > 0 && /\}\s*\)?;?$/.test(ln.trim())) loopDepth = Math.max(0, loopDepth - 1);
    }

    records.push({
      relPath,
      lang: 'js',
      mtimeMs: Math.trunc(stat.mtimeMs),
      byteSize: stat.size,
      contentHash: sha1Hex(source),
      loc: countLines(source),
      layer: 'api',
      parseError: null,
      symbols,
      edges,
      entities,
      entityRelations: [],
      loopIoSites,
    });
    }
  }
  return records;
}

function runPocketBaseChecks(ctx: ProviderCheckContext): ProviderCheckFinding[] {
  const findings: ProviderCheckFinding[] = [];
  const resolved = resolvePocketBaseSchema(ctx.repoRoot);
  if (!resolved || resolved.collections.length === 0) return findings;

  const colByName = new Map<string, PbCollection>();
  const colById = new Map<string, PbCollection>();
  for (const col of resolved.collections) {
    colByName.set(col.name, col);
    colById.set(col.id, col);
  }

  const scanFiles = ctx.allFiles.filter((rel) => {
    if (!/\.(?:[tj]sx?|pb\.js)$/.test(rel)) return false;
    if (ctx.changedFiles !== null && !ctx.changedFiles.has(rel)) return false;
    return true;
  });

  // Also include pb_hooks/*.pb.js if in scope across known PocketBase root prefixes.
  for (const prefix of PB_ROOT_PREFIXES) {
    const hooksDir = prefix ? path.join(ctx.repoRoot, prefix, 'pb_hooks') : path.join(ctx.repoRoot, 'pb_hooks');
    if (!fs.existsSync(hooksDir)) continue;
    for (const f of fs.readdirSync(hooksDir)) {
      if (!f.endsWith('.pb.js')) continue;
      const rel = prefix ? `${prefix}/pb_hooks/${f}` : `pb_hooks/${f}`;
      if (!scanFiles.includes(rel) && (ctx.changedFiles === null || ctx.changedFiles.has(rel))) {
        scanFiles.push(rel);
      }
    }
  }

  const checkFieldNames = (
    col: PbCollection,
    expr: string,
    rel: string,
    line: number,
    context: string,
  ): void => {
    const valid = new Set(col.fields.map((f) => f.name));
    for (const sf of PB_SYSTEM_FIELDS) valid.add(sf);

    // Extract field identifiers from filter/sort/fields clauses
    const cleaned = expr.replace(/'[^']*'|"[^"]*"/g, ' ');
    const tokens = cleaned.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? [];
    for (const tok of tokens) {
      if (/^(?:AND|OR|true|false|null|asc|desc|like|ilike|id|created|updated|expand)$/i.test(tok)) continue;
      if (tok.startsWith('@')) continue;
      if (!valid.has(tok)) {
        findings.push({
          rule: 'pb_schema_drift',
          severity: 'error',
          file: rel,
          line,
          message: `PocketBase collection "${col.name}" has no field "${tok}" (referenced in ${context}).`,
          fix: `Update field name or schema in ${resolved.tier}.`,
        });
      }
    }
  };

  for (const rel of scanFiles) {
    const abs = path.join(ctx.repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const source = fs.readFileSync(abs, 'utf8');
    const lines = source.split(/\r?\n/);

    // Track loop depth with brace counting for accurate pb_loop_io detection
    let inLoop = false;
    let loopBraceDepth = 0;
    let braceDepth = 0;

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      const lineNo = i + 1;
      const trimmed = lineText.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

      const startsLoop = /\b(?:for|while)\s*\(/.test(lineText) || /\.forEach\s*\(/.test(lineText);
      if (startsLoop && !inLoop) {
        inLoop = true;
        loopBraceDepth = braceDepth;
      }

      // 1. pb_loop_io
      if (
        inLoop &&
        (/pb\.collection\s*\([^)]+\)\s*\.\s*(?:getOne|getList|getFullList|getFirstListItem|create|update|delete)\s*\(/.test(
          lineText,
        ) ||
          /\$app\.find(?:RecordById|RecordsByFilter|FirstRecordByData)\s*\(/.test(lineText))
      ) {
        findings.push({
          rule: 'pb_loop_io',
          severity: 'warn',
          file: rel,
          line: lineNo,
          message: `PocketBase query/mutation inside loop: ${trimmed.slice(0, 80)}`,
          fix: 'Batch with getFullList/expand outside the loop.',
        });
      }

      // 2. pb_schema_drift & pb_expand_rule_risk
      const colCallRe = /pb\.collection\s*\(\s*['"]([A-Za-z0-9_]+)['"]\s*\)\.([A-Za-z0-9_]+)\s*\(([^;]*)/g;
      let cm: RegExpExecArray | null;
      while ((cm = colCallRe.exec(lineText)) !== null) {
        const colName = cm[1]!;
        const method = cm[2]!;
        const argsText = cm[3]!;
        const col = colByName.get(colName);
        if (!col) {
          findings.push({
            rule: 'pb_schema_drift',
            severity: 'error',
            file: rel,
            line: lineNo,
            message: `Unknown PocketBase collection "${colName}".`,
            fix: `Check collections in ${resolved.tier}.`,
          });
          continue;
        }

        const filterMatch = /\bfilter\s*:\s*['"`]([^'"`]+)['"`]/.exec(argsText);
        if (filterMatch) checkFieldNames(col, filterMatch[1]!, rel, lineNo, `${method} filter`);

        const sortMatch = /\bsort\s*:\s*['"`]([^'"`]+)['"`]/.exec(argsText);
        if (sortMatch) checkFieldNames(col, sortMatch[1]!, rel, lineNo, `${method} sort`);

        const fieldsMatch = /\bfields\s*:\s*['"`]([^'"`]+)['"`]/.exec(argsText);
        if (fieldsMatch) checkFieldNames(col, fieldsMatch[1]!, rel, lineNo, `${method} fields`);

        const expandMatch = /\bexpand\s*:\s*['"`]([^'"`]+)['"`]/.exec(argsText);
        if (expandMatch) {
          const expandItems = expandMatch[1]!.split(',').map((s) => s.trim()).filter(Boolean);
          for (const expField of expandItems) {
            const rootField = expField.split('.')[0]!;
            const fDef = col.fields.find((f) => f.name === rootField);
            if (!fDef) {
              findings.push({
                rule: 'pb_schema_drift',
                severity: 'error',
                file: rel,
                line: lineNo,
                message: `Collection "${col.name}" has no expand field "${rootField}".`,
              });
            } else if (fDef.type === 'relation') {
              const targetId = fDef.collectionId ?? fDef.options?.collectionId ?? '';
              const targetCol = colById.get(targetId) ?? colByName.get(targetId);
              if (targetCol && targetCol.viewRule === null) {
                findings.push({
                  rule: 'pb_expand_rule_risk',
                  severity: 'warn',
                  file: rel,
                  line: lineNo,
                  message: `Expand "${col.name}.${rootField}" targets "${targetCol.name}" whose viewRule is locked (null).`,
                  fix: `Grant viewRule on "${targetCol.name}" or fetch server-side.`,
                });
              }
            }
          }
        }
      }

      const opens = (lineText.match(/\{/g) ?? []).length;
      const closes = (lineText.match(/\}/g) ?? []).length;
      braceDepth = Math.max(0, braceDepth + opens - closes);
      if (inLoop && braceDepth <= loopBraceDepth && closes > 0) {
        inLoop = false;
      }
    }
  }

  return findings;
}

async function diffPocketBaseSchema(repoRoot: string, opts: SchemaDiffOptions): Promise<SchemaDiffResult> {
  const local = resolvePocketBaseSchema(repoRoot);
  if (!local) {
    throw new Error(`No local PocketBase schema found in ${repoRoot} (checked pb_data/data.db, pb_schema.json, pb_migrations/).`);
  }

  let remoteSource = '';
  let remoteRaw: unknown;
  if (opts.remoteFile) {
    const abs = path.resolve(repoRoot, opts.remoteFile);
    remoteSource = opts.remoteFile;
    remoteRaw = JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
  } else {
    const url = (opts.remoteUrl ?? process.env.PB_REMOTE_URL ?? '').replace(/\/+$/, '');
    if (!url) {
      throw new Error('PocketBase schema diff requires --remote-url <url>, PB_REMOTE_URL, or --remote-file <path>.');
    }
    remoteSource = `${url}/api/collections`;
    const headers: Record<string, string> = {};
    const token = opts.token ?? process.env.PB_REMOTE_TOKEN;
    if (token) headers.Authorization = `Bearer ${token}`;
    const resp = await fetch(remoteSource, { headers });
    if (!resp.ok) {
      throw new Error(`Remote PocketBase fetch failed (${resp.status} ${resp.statusText}): ${remoteSource}`);
    }
    remoteRaw = (await resp.json()) as unknown;
  }

  const remoteArr = Array.isArray(remoteRaw)
    ? remoteRaw
    : remoteRaw && typeof remoteRaw === 'object' && Array.isArray((remoteRaw as { items?: unknown[] }).items)
      ? (remoteRaw as { items: unknown[] }).items
      : [];
  const remoteCols = remoteArr
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    .map(normalizeCollectionRow)
    .filter((c): c is PbCollection => c !== null);

  const localMap = new Map(local.collections.map((c) => [c.name, c]));
  const remoteMap = new Map(remoteCols.map((c) => [c.name, c]));
  const entries: SchemaDiffEntry[] = [];

  for (const [name, lCol] of localMap) {
    const rCol = remoteMap.get(name);
    if (!rCol) {
      entries.push({ kind: 'collection_removed', target: name, detail: 'exists locally, missing on remote' });
      continue;
    }
    const lFields = new Map(lCol.fields.map((f) => [f.name, f]));
    const rFields = new Map(rCol.fields.map((f) => [f.name, f]));
    for (const [fName, lf] of lFields) {
      const rf = rFields.get(fName);
      if (!rf) entries.push({ kind: 'field_removed', target: `${name}.${fName}`, detail: `local ${lf.type}, missing on remote` });
      else if (lf.type !== rf.type || Boolean(lf.required) !== Boolean(rf.required)) {
        entries.push({
          kind: 'field_changed',
          target: `${name}.${fName}`,
          detail: `local(${lf.type}${lf.required ? '*' : ''}) vs remote(${rf.type}${rf.required ? '*' : ''})`,
        });
      }
    }
    for (const [fName, rf] of rFields) {
      if (!lFields.has(fName)) {
        entries.push({ kind: 'field_added', target: `${name}.${fName}`, detail: `remote ${rf.type}, missing locally` });
      }
    }
    for (const ruleKey of ['listRule', 'viewRule', 'createRule', 'updateRule', 'deleteRule'] as const) {
      if (lCol[ruleKey] !== rCol[ruleKey]) {
        entries.push({
          kind: 'rule_changed',
          target: `${name}.${ruleKey}`,
          detail: `local=${JSON.stringify(lCol[ruleKey])} vs remote=${JSON.stringify(rCol[ruleKey])}`,
        });
      }
    }
  }
  for (const name of remoteMap.keys()) {
    if (!localMap.has(name)) {
      entries.push({ kind: 'collection_added', target: name, detail: 'exists on remote, missing locally' });
    }
  }

  return { provider: 'pocketbase', localSource: local.tier, remoteSource, entries };
}

export const pocketbaseProvider: EntityProvider = {
  id: 'pocketbase',
  label: 'PocketBase',
  detect(repoRoot) {
    for (const prefix of PB_ROOT_PREFIXES) {
      const base = prefix ? path.join(repoRoot, prefix) : repoRoot;
      if (
        fs.existsSync(path.join(base, 'pb_data', 'data.db')) ||
        fs.existsSync(path.join(base, 'pb_schema.json')) ||
        (fs.existsSync(path.join(base, 'pb_migrations')) &&
          fs.readdirSync(path.join(base, 'pb_migrations')).some((f) => f.endsWith('.js'))) ||
        (fs.existsSync(path.join(base, 'pb_hooks')) &&
          fs.readdirSync(path.join(base, 'pb_hooks')).some((f) => f.endsWith('.pb.js')))
      ) {
        return true;
      }
    }
    return false;
  },
  async extractRepo(repoRoot, storedStats) {
    const out: ExtractedFileRecord[] = [];
    const resolved = resolvePocketBaseSchema(repoRoot);
    if (resolved) {
      const syntheticPath = resolved.tier.endsWith('pb_migrations') ? `${resolved.tier}/_resolved.js` : resolved.tier;
      const prev = storedStats.get(syntheticPath);
      if (!prev || prev.mtimeMs !== resolved.mtimeMs || prev.byteSize !== resolved.byteSize) {
        out.push(buildRecordFromCollections(resolved));
      }
    }
    out.push(...extractPbHooks(repoRoot, storedStats));
    return out;
  },
  runChecks: runPocketBaseChecks,
  diffSchema: diffPocketBaseSchema,
};
