import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { inferLayer, toPosixRelPath } from '../core/paths.js';
import {
  computeNormalizedAstHash,
  computeShinglesAndBands,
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
} from './protocol.js';
import { parseSource } from './wasm-loader.js';

interface Psr4Entry {
  prefix: string;
  dir: string;
}

const composerCache = new Map<string, { mtimeMs: number; entries: Psr4Entry[] }>();

function loadNearestPsr4(repoRoot: string, absFile: string): Psr4Entry[] {
  let dir = path.dirname(absFile);
  const root = path.resolve(repoRoot);
  while (true) {
    const candidate = path.join(dir, 'composer.json');
    if (fs.existsSync(candidate)) {
      try {
        const stat = fs.statSync(candidate);
        const cached = composerCache.get(candidate);
        if (cached && cached.mtimeMs === stat.mtimeMs) {
          return cached.entries;
        }
        const json = JSON.parse(fs.readFileSync(candidate, 'utf8')) as {
          autoload?: { 'psr-4'?: Record<string, string | string[]> };
          'autoload-dev'?: { 'psr-4'?: Record<string, string | string[]> };
        };
        const entries: Psr4Entry[] = [];
        const addMap = (map?: Record<string, string | string[]>): void => {
          if (!map) return;
          for (const [prefix, rel] of Object.entries(map)) {
            const dirs = Array.isArray(rel) ? rel : [rel];
            for (const d of dirs) {
              if (typeof d === 'string') {
                entries.push({ prefix, dir: path.resolve(dir, d) });
              }
            }
          }
        };
        addMap(json.autoload?.['psr-4']);
        addMap(json['autoload-dev']?.['psr-4']);
        entries.sort((a, b) => b.prefix.length - a.prefix.length);
        composerCache.set(candidate, { mtimeMs: stat.mtimeMs, entries });
        return entries;
      } catch {
        return [];
      }
    }
    if (dir === root || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  return [];
}

export function resolvePsr4Class(repoRoot: string, absFile: string, fqn: string): string | null {
  const clean = fqn.replace(/^\\+/, '');
  const entries = loadNearestPsr4(repoRoot, absFile);
  for (const entry of entries) {
    if (clean.startsWith(entry.prefix)) {
      const rest = clean.slice(entry.prefix.length).replaceAll('\\', '/');
      const target = path.join(entry.dir, `${rest}.php`);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        try {
          return toPosixRelPath(repoRoot, target);
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function unquotePhp(text: string): string {
  return text.replace(/^['"]|['"]$/g, '');
}

/**
 * Produces an identifier-normalized token sequence for PHP function bodies
 * so renamed clones (e.g. calculateWeightedDealScore vs computePipelineDealScore)
 * yield identical `normAstHash` values.
 */
function phpNormalizedAstTokens(body: SyntaxNode): string[] {
  const tokens: string[] = [];
  const skip = new Set(['comment', 'text']);
  const stack: SyntaxNode[] = [body];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (skip.has(node.type)) continue;
    if (node.type === 'variable_name') {
      tokens.push('$VAR');
      continue;
    }
    if (node.type === 'name' && node.parent?.type === 'variable_name') {
      continue;
    }
    tokens.push(node.type);
    if (node.namedChildCount === 0 && (node.type === 'integer' || node.type === 'float' || node.type === 'string_content')) {
      tokens.push(node.text);
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push(child);
    }
  }
  return tokens;
}

function extractStringArrayLiterals(rootNode: SyntaxNode): string[] {
  const out: string[] = [];
  const stack: SyntaxNode[] = [rootNode];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (n.type === 'string') {
      out.push(unquotePhp(n.text));
      continue;
    }
    for (let i = n.namedChildCount - 1; i >= 0; i--) {
      const c = n.namedChild(i);
      if (c) stack.push(c);
    }
  }
  return out;
}

const PHP_LOOP_TYPES = new Set(['foreach_statement', 'for_statement', 'while_statement', 'do_statement']);
const PHP_LOOP_IO_RE =
  /(?:DB::|::where\(|::find\(|::all\(|::query\(|->first\(|->get\(|->find\(|->save\(|->update\(|->delete\(|Http::|curl_exec\(|->customer\(\)|->activities\(\)|->deals\(\))/;
const PHP_RELATION_RE = /\$this->(hasMany|belongsTo|hasOne|belongsToMany)\s*\(\s*([A-Za-z_\\][A-Za-z0-9_\\]*)::class(?:\s*,\s*['"]([^'"]+)['"])?/;

export async function extractPhpFile(
  repoRoot: string,
  relPath: string,
  source: string,
  stat: { mtimeMs: number; byteSize: number },
): Promise<ExtractedFileRecord> {
  const absFile = path.resolve(repoRoot, relPath);
  const parsed = await parseSource('php', source);
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const entities: ExtractedEntity[] = [];
  const entityRelations: ExtractedEntityRelation[] = [];
  const loopIoSites: ExtractedLoopIo[] = [];

  try {
    const root = parsed.tree.rootNode;
    let namespace = '';
    const useMap = new Map<string, string>(); // shortName -> FQN

    const recordEntityRef = (rawName: string, line: number, fromSym?: string): void => {
      const norm = normalizeEntityName(rawName);
      if (!norm || norm.length < 2) return;
      if (!edges.some((e) => e.kind === 'queries_entity' && e.toFqn === norm && e.fromSymbolFqn === fromSym)) {
        edges.push({ fromSymbolFqn: fromSym, toFqn: norm, kind: 'queries_entity', confidence: 'inferred', line });
      }
    };

    const walkStack: SyntaxNode[] = [root];
    while (walkStack.length > 0) {
      const node = walkStack.pop()!;
      if (node.type === 'namespace_definition') {
        const nameNode = node.childForFieldName('name') ?? node.namedChildren.find((c) => c.type === 'namespace_name');
        if (nameNode) namespace = nameNode.text;
        continue;
      }

      if (node.type === 'namespace_use_declaration') {
        for (const clause of node.namedChildren) {
          if (clause.type !== 'namespace_use_clause') continue;
          const qn = clause.namedChildren.find((c) => c.type === 'qualified_name' || c.type === 'name');
          if (!qn) continue;
          const importedFqn = qn.text.replace(/^\\+/, '');
          const shortName = importedFqn.split('\\').pop() ?? importedFqn;
          useMap.set(shortName, importedFqn);
          const resolved = resolvePsr4Class(repoRoot, absFile, importedFqn);
          const line = clause.startPosition.row + 1;
          edges.push({
            toFqn: resolved ?? importedFqn,
            kind: 'imports',
            line,
          });
          if (importedFqn.includes('\\Models\\') || /(?:Model|Entity)$/.test(shortName)) {
            recordEntityRef(shortName, line);
          }
        }
        continue;
      }

      if (
        node.type === 'class_declaration' ||
        node.type === 'interface_declaration' ||
        node.type === 'trait_declaration'
      ) {
        const nameNode = node.childForFieldName('name');
        const className = nameNode?.text ?? 'Anonymous';
        const classFqn = namespace ? `${namespace}\\${className}` : className;
        const startLine = node.startPosition.row + 1;
        const endLine = node.endPosition.row + 1;
        const kind = node.type === 'interface_declaration' ? 'interface' : 'class';

        symbols.push({
          fqn: classFqn,
          name: className,
          kind,
          signature: `${kind} ${className}`,
          startLine,
          endLine,
          isExported: true,
          loc: Math.max(1, endLine - startLine + 1),
        });

        let tableName = '';
        let fillable: string[] = [];
        const props: ExtractedEntityField[] = [];
        const classHeaderText = source.slice(node.startIndex, Math.min(source.length, node.startIndex + 160));
        let isModel =
          /\/models\//i.test(relPath) ||
          /\bextends\s+(?:\\?[A-Za-z0-9_\\]+\\)?(?:Model|CActiveRecord|ActiveRecord)\b/.test(classHeaderText);

        // Parse PHPDoc `@property <scalar> $<name>` columns (Yii, Doctrine, Cake, Eloquent IDE helpers).
        // Skip class/array relation types (e.g. `Comment[]`, `Tracker`) and tag as `phpdoc:` so
        // virtual getters don't trigger false schema_drift errors while remaining visible on entity cards.
        if (isModel) {
          const docWindow = source.slice(Math.max(0, node.startIndex - 4000), node.startIndex);
          const lastDocStart = docWindow.lastIndexOf('/**');
          if (lastDocStart >= 0) {
            const docBlock = docWindow.slice(lastDocStart);
            const propRe = /@property(?:-(?:read|write))?\s+([^\s$]+)\s+\$([A-Za-z_][A-Za-z0-9_]*)/g;
            let pm: RegExpExecArray | null;
            while ((pm = propRe.exec(docBlock)) !== null) {
              const pType = pm[1]!;
              const pName = pm[2]!;
              if (/\[\]$/.test(pType) || /^[A-Z]/.test(pType) || pType.toLowerCase() === 'array') continue;
              if (!props.some((p) => p.name === pName)) {
                props.push({ name: pName, type: `phpdoc:${pType}`, required: !/null|\?/i.test(pType) });
              }
            }
          }
        }

        const body = node.childForFieldName('body');
        if (body) {
          for (const member of body.namedChildren) {
            if (member.type === 'property_declaration') {
              const typeNode = member.namedChildren.find(
                (c) => c.type === 'named_type' || c.type === 'optional_type' || c.type === 'primitive_type',
              );
              const propType = typeNode?.text ?? 'mixed';
              const required = !propType.startsWith('?');
              for (const el of member.namedChildren) {
                if (el.type !== 'property_element') continue;
                const varNode = el.namedChildren.find((c) => c.type === 'variable_name');
                const propName = varNode?.text.replace(/^\$/, '') ?? '';
                const init = el.namedChildren.find((c) => c !== varNode);
                if (propName === 'table' && init?.type === 'string') {
                  tableName = unquotePhp(init.text);
                  isModel = true;
                } else if (propName === 'fillable' && init) {
                  fillable = extractStringArrayLiterals(init);
                  isModel = true;
                } else if (propName && propName !== 'table' && propName !== 'fillable') {
                  // Untyped PHP properties (e.g. Yii `public $is_multiple = false;`) are usually view/form state, not DB columns.
                  const effType = typeNode ? propType : 'phpdoc:untyped';
                  props.push({ name: propName, type: effType, required });
                }
              }
            } else if (member.type === 'method_declaration') {
              const mNameNode = member.childForFieldName('name');
              const mName = mNameNode?.text ?? 'method';
              const mStart = member.startPosition.row + 1;
              const mEnd = member.endPosition.row + 1;
              const mFqn = `${classFqn}::${mName}`;
              const mBody = member.childForFieldName('body');
              const mLoc = Math.max(1, mEnd - mStart + 1);
              let normAstHash: string | undefined;
              let bodyHash: string | undefined;
              let shingles: string[] | undefined;
              let lshBands: string | undefined;
              if (mBody) {
                const mText = mBody.text;
                if (mName === 'tableName') {
                  const tm = /return\s+['"]([A-Za-z0-9_]+)['"]/.exec(mText);
                  if (tm?.[1]) {
                    tableName = tm[1];
                    isModel = true;
                  }
                } else if (mName === 'relations') {
                  const yiiRelRe = /self::(BELONGS_TO|HAS_MANY|HAS_ONE|MANY_MANY)\s*,\s*['"]([A-Za-z0-9_]+)['"]\s*,\s*['"]([A-Za-z0-9_]+)['"]/g;
                  let yrm: RegExpExecArray | null;
                  while ((yrm = yiiRelRe.exec(mText)) !== null) {
                    const relKind = yrm[1]!;
                    const targetModel = yrm[2]!;
                    const fkCol = yrm[3]!;
                    const thisNorm = normalizeEntityName(tableName || className);
                    const targetNorm = normalizeEntityName(targetModel);
                    if (relKind === 'BELONGS_TO') {
                      entityRelations.push({
                        fromEntity: tableName || className,
                        fromNorm: thisNorm,
                        fromField: fkCol,
                        toEntity: targetModel,
                        toNorm: targetNorm,
                        toField: 'id',
                        cardinality: 'N:1',
                        line: mStart,
                      });
                    } else if (relKind === 'HAS_MANY' || relKind === 'HAS_ONE') {
                      entityRelations.push({
                        fromEntity: targetModel,
                        fromNorm: targetNorm,
                        fromField: fkCol,
                        toEntity: tableName || className,
                        toNorm: thisNorm,
                        toField: 'id',
                        cardinality: relKind === 'HAS_ONE' ? '1:1' : 'N:1',
                        line: mStart,
                      });
                    }
                  }
                }
                bodyHash = sha1Hex(mText).slice(0, 16);
                if (mLoc >= 15) {
                  const toks = phpNormalizedAstTokens(mBody);
                  normAstHash = computeNormalizedAstHash(toks);
                  const sh = computeShinglesAndBands(toks);
                  if (sh) {
                    shingles = sh.shingles;
                    lshBands = sh.lshBands;
                  }
                }
              }
              const paramsNode = member.childForFieldName('parameters');
              symbols.push({
                fqn: mFqn,
                name: mName,
                kind: 'method',
                signature: `function ${mName}${paramsNode?.text.replace(/\s+/g, ' ') ?? '()'}`,
                startLine: mStart,
                endLine: mEnd,
                isExported: true,
                bodyHash,
                normAstHash,
                shingles,
                lshBands,
                loc: mLoc,
              });

              if (mBody) {
                const mText = mBody.text;
                const relMatch = PHP_RELATION_RE.exec(mText);
                if (relMatch) {
                  const relType = relMatch[1]!;
                  const relTarget = relMatch[2]!.split('\\').pop()!;
                  const currentEnt = tableName || className;
                  if (relType === 'hasMany' || relType === 'hasOne') {
                    // Child holds the foreign key pointing back to current entity's primary key.
                    const fk = relMatch[3] ?? `${normalizeEntityName(currentEnt)}_id`;
                    entityRelations.push({
                      fromEntity: relTarget,
                      fromNorm: normalizeEntityName(relTarget),
                      fromField: fk,
                      toEntity: currentEnt,
                      toNorm: normalizeEntityName(currentEnt),
                      toField: 'id',
                      cardinality: relType === 'hasOne' ? '1:1' : 'N:1',
                      line: mStart,
                    });
                  } else if (relType === 'belongsTo') {
                    const fk = relMatch[3] ?? `${normalizeEntityName(relTarget)}_id`;
                    entityRelations.push({
                      fromEntity: currentEnt,
                      fromNorm: normalizeEntityName(currentEnt),
                      fromField: fk,
                      toEntity: relTarget,
                      toNorm: normalizeEntityName(relTarget),
                      toField: 'id',
                      cardinality: 'N:1',
                      line: mStart,
                    });
                  } else {
                    const fk = relMatch[3] ?? `${normalizeEntityName(relTarget)}_id`;
                    entityRelations.push({
                      fromEntity: currentEnt,
                      fromNorm: normalizeEntityName(currentEnt),
                      fromField: fk,
                      toEntity: relTarget,
                      toNorm: normalizeEntityName(relTarget),
                      toField: 'id',
                      cardinality: 'M:N',
                      line: mStart,
                    });
                  }
                }

                // Scan for loop I/O inside method body
                const scanLoops = (n: SyntaxNode, inLoop: boolean): void => {
                  const nextInLoop = inLoop || PHP_LOOP_TYPES.has(n.type);
                  if (
                    nextInLoop &&
                    (n.type === 'member_call_expression' || n.type === 'scoped_call_expression')
                  ) {
                    const exprText = n.text.replace(/\s+/g, ' ').slice(0, 120);
                    if (PHP_LOOP_IO_RE.test(exprText)) {
                      const line = n.startPosition.row + 1;
                      const ioKind = exprText.includes('Http::') || exprText.includes('curl_exec')
                        ? 'http'
                        : /->(?:customer|activities|deals)\(\)/.test(exprText)
                          ? 'orm_lazy'
                          : 'db_query';
                      // Avoid double-reporting nested chain receivers on the exact same line
                      if (!loopIoSites.some((l) => l.line === line && l.symbolFqn === mFqn && l.snippet.includes(exprText.slice(0, 18)))) {
                        loopIoSites.push({ symbolFqn: mFqn, line, ioKind, snippet: exprText });
                      }
                    }
                  }
                  for (let i = 0; i < n.namedChildCount; i++) {
                    const c = n.namedChild(i);
                    if (c) scanLoops(c, nextInLoop);
                  }
                };
                scanLoops(mBody, false);

                // Link method to any imported entity model it references
                for (const [shortName, importedFqn] of useMap.entries()) {
                  if ((importedFqn.includes('\\Models\\') || /(?:Model|Entity)$/.test(shortName)) && mText.includes(shortName)) {
                    recordEntityRef(shortName, mStart, mFqn);
                  }
                }
              }
            }
          }
        }

        if (isModel) {
          const fields: ExtractedEntityField[] = [];
          const seenField = new Set<string>();
          for (const p of props) {
            seenField.add(p.name);
            fields.push(p);
          }
          for (const fn of fillable) {
            if (!seenField.has(fn)) {
              fields.push({ name: fn, type: 'mixed', required: true });
            }
          }
          const entName = tableName || className;
          entities.push({
            name: className,
            normName: normalizeEntityName(entName),
            sourceKind: 'eloquent_model',
            startLine,
            endLine,
            fields,
          });
        }

        // Laravel Schema::create migration check
        const schemaRe = /Schema::create\(\s*['"]([A-Za-z0-9_]+)['"]/g;
        let sm: RegExpExecArray | null;
        while ((sm = schemaRe.exec(node.text)) !== null) {
          const tbl = sm[1]!;
          entities.push({
            name: tbl,
            normName: normalizeEntityName(tbl),
            sourceKind: 'laravel_migration',
            startLine,
            endLine,
            fields: [],
          });
        }
        continue;
      }

      if (node.type === 'function_definition') {
        const fnName = node.childForFieldName('name')?.text ?? 'fn';
        const startLine = node.startPosition.row + 1;
        const endLine = node.endPosition.row + 1;
        const body = node.childForFieldName('body');
        const loc = Math.max(1, endLine - startLine + 1);
        const toks = body && loc >= 15 ? phpNormalizedAstTokens(body) : null;
        const sh = toks ? computeShinglesAndBands(toks) : null;
        symbols.push({
          fqn: namespace ? `${namespace}\\${fnName}` : fnName,
          name: fnName,
          kind: 'function',
          signature: `function ${fnName}()`,
          startLine,
          endLine,
          isExported: true,
          normAstHash: toks ? computeNormalizedAstHash(toks) : undefined,
          shingles: sh?.shingles,
          lshBands: sh?.lshBands,
          loc,
        });
        continue;
      }

      for (let i = node.namedChildCount - 1; i >= 0; i--) {
        const c = node.namedChild(i);
        if (c) walkStack.push(c);
      }
    }

    // Laravel Route::get/post/... detection
    const routeRe = /Route::(get|post|put|patch|delete)\(\s*['"]([^'"]+)['"]/gi;
    let rm: RegExpExecArray | null;
    while ((rm = routeRe.exec(source)) !== null) {
      const line = countLines(source.slice(0, rm.index));
      const sig = `${rm[1]!.toUpperCase()} ${rm[2]!}`;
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

    return {
      relPath,
      lang: 'php',
      mtimeMs: stat.mtimeMs,
      byteSize: stat.byteSize,
      contentHash: sha1Hex(source),
      loc: countLines(source),
      layer: inferLayer(relPath),
      parseError: root.hasError ? 'PHP syntax error detected' : null,
      symbols,
      edges,
      entities,
      entityRelations,
      loopIoSites,
    };
  } finally {
    parsed.dispose();
  }
}
