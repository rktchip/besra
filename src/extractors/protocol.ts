import * as crypto from 'node:crypto';
import type { SupportedLang } from '../core/paths.js';

export type SymbolKind =
  | 'class'
  | 'interface'
  | 'struct'
  | 'dto'
  | 'function'
  | 'method'
  | 'route'
  | 'composable'
  | 'dao'
  | 'ai_tool'
  | 'constant'
  | 'module';

export type EdgeKind =
  | 'imports'
  | 'calls'
  | 'extends'
  | 'implements'
  | 'queries_entity'
  | 'mutates_entity'
  | 'exposes_route'
  | 'consumes_route'
  | 'provides_di'
  | 'injects_di'
  | 'documents';

export type EdgeConfidence = 'extracted' | 'inferred' | 'type_only';

export type EntitySourceKind =
  | 'sql_table'
  | 'laravel_migration'
  | 'eloquent_model'
  | 'orm_model'
  | 'prisma_model'
  | 'drizzle_table'
  | 'room_entity'
  | 'pocketbase_collection'
  | 'api_dto'
  | 'ai_schema';

export type EntityCardinality = '1:1' | '1:N' | 'N:1' | 'M:N' | 'maps_to';

export interface SymbolParamSpec {
  params: string[];
  minArgs: number;
  maxArgs: number | null;
  hasKwargs: boolean;
}

export interface ExtractedCallSite {
  calleeName: string;
  calleeFilePath: string;
  positionalCount: number;
  keywordNames: string[];
  hasStarArgs: boolean;
  hasDoubleStar: boolean;
  line: number;
}

export interface ExtractedHygieneIssue {
  kind: 'swallowed_error' | 'unreasoned_suppression' | 'env_key' | 'client_server_leak';
  line: number;
  snippet: string;
}

export interface ExtractedReexport {
  exportName: string;
  targetFilePath: string;
  origName: string;
  isStar: boolean;
  line: number;
}

export interface ExtractedSymbol {
  fqn: string;
  name: string;
  kind: SymbolKind;
  signature: string;
  startLine: number;
  endLine: number;
  isExported: boolean;
  bodyHash?: string;
  normAstHash?: string;
  loc: number;
  paramSpec?: SymbolParamSpec;
  shingles?: string[];
  lshBands?: string;
  constValue?: string;
  returnType?: string;
}

export interface ExtractedEdge {
  fromSymbolFqn?: string;
  toFqPath?: string;
  toFqn: string;
  kind: EdgeKind;
  confidence?: EdgeConfidence;
  line: number;
}

export interface ExtractedDocSection {
  heading: string;
  slug: string;
  level: number;
  startLine: number;
  endLine: number;
  summary: string;
  status: 'accepted' | 'draft' | 'deprecated';
  isDecision: boolean;
}

export interface ExtractedEntityField {
  name: string;
  type: string;
  required: boolean;
  pk?: boolean;
  refEntity?: string;
  refField?: string;
}

export interface ExtractedEntity {
  name: string;
  normName: string;
  sourceKind: EntitySourceKind;
  startLine: number;
  endLine: number;
  fields: ExtractedEntityField[];
  meta?: Record<string, unknown>;
}

export interface ExtractedEntityRelation {
  fromEntity: string;
  fromNorm: string;
  fromField: string;
  toEntity: string;
  toNorm: string;
  toField: string;
  cardinality: EntityCardinality;
  line: number;
}

export interface ExtractedLoopIo {
  symbolFqn?: string;
  line: number;
  ioKind: 'db_query' | 'orm_lazy' | 'http' | 'llm';
  snippet: string;
}

export interface ExtractedFileRecord {
  relPath: string;
  lang: SupportedLang;
  mtimeMs: number;
  byteSize: number;
  contentHash: string;
  loc: number;
  layer: string;
  parseError: string | null;
  symbols: ExtractedSymbol[];
  edges: ExtractedEdge[];
  entities: ExtractedEntity[];
  entityRelations: ExtractedEntityRelation[];
  loopIoSites: ExtractedLoopIo[];
  docSections?: ExtractedDocSection[];
  callSites?: ExtractedCallSite[];
  hygieneIssues?: ExtractedHygieneIssue[];
  reexports?: ExtractedReexport[];
}

const ENTITY_SUFFIX_RE =
  /(?:OutputSchema|InputSchema|ResponseDto|RequestDto|Entity|Dto|DTO|Model|Schema|Table|Record|Response|Request|Tool|Prompt|Prompts)$/;

export function sha1Hex(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

export function computeNormalizedAstHash(tokens: readonly string[]): string {
  return sha1Hex(tokens.join('|')).slice(0, 16);
}

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const MINHASH_SEEDS: readonly number[] = [
  0x811c9dc5, 0x9e3779b1, 0x85ebca77, 0xc2b2ae3d,
  0x27d4eb2f, 0x165667b1, 0x9e3779b9, 0x7f4a7c15,
];

/**
 * Computes deduplicated 3-gram AST token shingles (capped at 96) and 4 deterministic
 * MinHash LSH band tokens (`b0:xxxx b1:xxxx b2:xxxx b3:xxxx`) for O(1)-band near-clone lookup.
 */
export function computeShinglesAndBands(
  tokens: readonly string[],
  k = 3,
): { shingles: string[]; lshBands: string } | null {
  if (tokens.length < k + 3) return null;
  const set = new Set<string>();
  for (let i = 0; i <= tokens.length - k; i++) {
    const gram = tokens.slice(i, i + k).join(',');
    set.add(fnv1a32(gram).toString(16).padStart(8, '0'));
    if (set.size >= 96) break;
  }
  if (set.size < 4) return null;
  const shingles = [...set].sort();

  const mins = new Uint32Array(8).fill(0xffffffff);
  for (const sh of shingles) {
    for (let s = 0; s < 8; s++) {
      const h = fnv1a32(sh, MINHASH_SEEDS[s]!);
      if (h < mins[s]!) mins[s] = h;
    }
  }
  const bands: string[] = [];
  for (let b = 0; b < 4; b++) {
    const v = ((mins[b * 2]! >>> 0) ^ Math.imul(mins[b * 2 + 1]!, 0x9e3779b1)) >>> 0;
    bands.push(`b${b}:${v.toString(16).padStart(8, '0')}`);
  }
  return { shingles, lshBands: bands.join(' ') };
}

export interface WasmSyntaxNodeLike {
  readonly type: string;
  readonly isNamed?: boolean;
  readonly namedChildren: ReadonlyArray<WasmSyntaxNodeLike | null>;
}

const DEFAULT_IDENT_NODE_TYPES = new Set([
  'identifier',
  'type_identifier',
  'field_identifier',
  'property_identifier',
  'shorthand_field_identifier',
  'namespace_identifier',
  'name',
  'simple_identifier',
]);

/**
 * Walks a web-tree-sitter node and emits structural tokens with identifiers
 * alpha-normalized to ID so structurally identical functions hash identically.
 */
export function normalizedWasmAstTokens(
  node: WasmSyntaxNodeLike | null | undefined,
  identTypes: ReadonlySet<string> = DEFAULT_IDENT_NODE_TYPES,
  maxTokens = 256,
): string[] {
  const tokens: string[] = [];
  if (!node) return tokens;

  const stack: WasmSyntaxNodeLike[] = [node];
  while (stack.length > 0 && tokens.length < maxTokens) {
    const cur = stack.pop()!;
    const t = cur.type;
    if (t === 'comment' || t === 'line_comment' || t === 'block_comment' || t === 'doc_comment') {
      continue;
    }
    if (identTypes.has(t)) {
      tokens.push('ID');
      continue;
    }
    tokens.push(t);
    const children = cur.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const ch = children[i];
      if (ch) stack.push(ch);
    }
  }
  return tokens;
}

export function singularizeWord(word: string): string {
  const lower = word.toLowerCase();
  if (lower.length <= 3) return lower;
  if (lower.endsWith('ies') && lower.length > 4) {
    return `${lower.slice(0, -3)}y`;
  }
  if (
    lower.endsWith('s') &&
    !lower.endsWith('ss') &&
    !lower.endsWith('us') &&
    !lower.endsWith('is') &&
    !lower.endsWith('os')
  ) {
    return lower.slice(0, -1);
  }
  return lower;
}

/**
 * Normalizes table/model/DTO/tool identifiers across SQL, PHP, TS, Android, and AI
 * into a canonical snake_case singular stem so vertical slices link cleanly.
 */
export function normalizeEntityName(raw: string): string {
  let clean = raw.trim();
  // Strip namespace/package qualifiers
  const lastSep = Math.max(clean.lastIndexOf('\\'), clean.lastIndexOf('.'), clean.lastIndexOf('/'));
  if (lastSep >= 0) clean = clean.slice(lastSep + 1);
  // Strip leading action prefixes on tool names (update_deal -> deal)
  clean = clean.replace(/^(?:get|list|create|update|delete|upsert|fetch|summarize|analyze)_+/i, '');
  // Strip common DTO/Entity/Schema suffixes
  clean = clean.replace(ENTITY_SUFFIX_RE, '');
  // Convert camelCase / PascalCase to snake_case
  clean = clean
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase();
  // Strip trailing _analysis / _summary on AI schemas
  clean = clean.replace(/_(?:analysis|summary|payload|output|input)$/, '');
  if (!clean) return raw.trim().toLowerCase();
  const parts = clean.split('_').filter(Boolean);
  if (parts.length === 0) return clean;
  parts[parts.length - 1] = singularizeWord(parts[parts.length - 1]!);
  return parts.join('_');
}

export function countLines(text: string): number {
  if (text.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

/**
 * Extracts explicit inline code-to-doc links (`// @doc path/to/doc.md#slug` or `# @doc ...`).
 */
export function extractInlineDocTags(source: string): Array<{ target: string; line: number }> {
  const results: Array<{ target: string; line: number }> = [];
  if (!source.includes('@doc')) return results;
  const re = /(?:\/\/|#)\s*@doc\s+([^\s,;)]+)/;
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]!);
    const raw = m?.[1]?.trim();
    if (!raw) continue;
    if (/^https?:\/\//i.test(raw)) continue;
    results.push({ target: raw.replaceAll('\\', '/'), line: i + 1 });
  }
  return results;
}

const SUPPRESSION_RE = /(@ts-ignore|@ts-expect-error|eslint-disable(?:-next-line|-line)?|@Suppress\b|#\s*noqa\b|besra-ignore)(.*)$/i;
const RATIONALE_RE = /(?:--|:|because|reason\s*[:=])\s*[A-Za-z0-9]{2,}|\s+[A-Za-z][A-Za-z0-9_-]{3,}\s+[A-Za-z][A-Za-z0-9_-]{2,}/i;

/**
 * Shared single-source-of-truth scanner for lint/type/Besra suppressions lacking a trailing reason.
 */
export function findUnreasonedSuppressions(source: string): Array<{ line: number; snippet: string }> {
  const hits: Array<{ line: number; snippet: string }> = [];
  const lines = source.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!/(?:@ts-ignore|@ts-expect-error|eslint-disable|@Suppress|#\s*noqa|besra-ignore)/i.test(line)) continue;
    const m = SUPPRESSION_RE.exec(line);
    if (!m) continue;
    const tail = (m[2] ?? '').replace(/\*\/\s*$|-->\s*$|"\s*\)\s*$|\)\s*$/, '').trim();
    if (!RATIONALE_RE.test(tail)) {
      hits.push({ line: i + 1, snippet: line.trim().slice(0, 100) });
    }
  }
  return hits;
}

export interface BesraTsPrePass {
  isClientDirective: boolean;
  parseError: string | null;
  loopIoSites: ExtractedLoopIo[];
  hygieneIssues: ExtractedHygieneIssue[];
  hashByNameLine: ReadonlyMap<
    string,
    { bodyHash?: string; normAstHash?: string; shingles?: string[]; lshBands?: string }
  >;
}

/**
 * Extracts normalized `/api/...` paths from fetch/axios calls on a single line.
 * Tracks balanced `${...}` template expressions, cuts off `?`/`#` outside expressions,
 * and strips query-suffix interpolations like `/api/stats${params.size ? ...}` -> `/api/stats`.
 */
export function extractApiCallPathsFromLine(line: string): string[] {
  const out: string[] = [];
  const callRe = /\b(?:fetch|axios\.(?:get|post|put|patch|delete))\s*\(\s*(['"`])(\/api\/)/g;
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(line)) !== null) {
    const quote = m[1]!;
    const startIdx = m.index + m[0].length - m[2]!.length;
    let i = startIdx;
    let raw = '';
    let exprDepth = 0;

    while (i < line.length) {
      const ch = line[i]!;
      if (ch === '\\' && i + 1 < line.length) {
        raw += ch + line[i + 1]!;
        i += 2;
        continue;
      }
      if (quote === '`' && exprDepth === 0 && ch === '$' && line[i + 1] === '{') {
        raw += '${';
        exprDepth = 1;
        i += 2;
        continue;
      }
      if (exprDepth > 0) {
        raw += ch;
        if (ch === '{') exprDepth++;
        else if (ch === '}') exprDepth--;
        i++;
        continue;
      }
      if (ch === quote || ch === '?' || ch === '#') break;
      raw += ch;
      i++;
    }

    // Replace balanced `${...}` interpolations, and strip trailing unclosed `${...`.
    let norm = '';
    let j = 0;
    while (j < raw.length) {
      if (raw[j] === '$' && raw[j + 1] === '{') {
        const prev = norm.length > 0 ? norm[norm.length - 1]! : '';
        let k = j + 2;
        let d = 1;
        while (k < raw.length && d > 0) {
          if (raw[k] === '{') d++;
          else if (raw[k] === '}') d--;
          k++;
        }
        const exprBody = raw.slice(j + 2, d === 0 ? k - 1 : raw.length);
        if (prev === '/') {
          norm += '*';
        } else if (prev === '.') {
          norm += '*';
        } else if (d === 0 && /\?|query|qs|param|search/i.test(exprBody)) {
          // Query suffix attached directly after a path segment (e.g. `/api/stats${params.size ? ...}`).
        } else if (d !== 0) {
          // Unclosed multiline interpolation (e.g. `/api/stories/${story`).
          if (prev === '/') norm += '*';
        } else {
          // Inline suffix without slash/dot (e.g. `/api/items${suffix}`) -> ignore query suffix.
        }
        j = k;
        continue;
      }
      norm += raw[j]!;
      j++;
    }

    norm = norm.replace(/\/+$/, '');
    if (!norm) norm = '/api';
    if (norm.startsWith('/api')) out.push(norm);
  }
  return out;
}

const NON_CLASS_RETURN_TYPES = new Set([
  'None', 'Null', 'Void', 'Any', 'Unknown', 'Never', 'Object', 'String', 'Number', 'Boolean',
  'Symbol', 'BigInt', 'Error', 'Exception', 'Promise', 'Array', 'ReadonlyArray', 'Map', 'Set',
  'WeakMap', 'WeakSet', 'Record', 'Partial', 'Required', 'Pick', 'Omit', 'Date', 'RegExp',
  'Buffer', 'Uint8Array', 'Dict', 'List', 'Tuple', 'Callable', 'Iterable', 'Iterator',
  'Generator', 'Sequence', 'Mapping', 'Union', 'Optional', 'Final', 'Literal', 'Self', 'Type',
  'Vec', 'Option', 'Result', 'Box', 'Arc', 'Rc', 'HashMap', 'HashSet', 'BTreeMap', 'BTreeSet',
  'PathBuf', 'OsString', 'Cow', 'Future', 'Stream', 'Task', 'ValueTask', 'IEnumerable', 'IList',
  'IDictionary', 'Dictionary', 'Collection', 'CompletableFuture', 'Mono', 'Flux',
  'ResponseEntity', 'JsonResponse', 'HttpResponse', 'NextResponse', 'JSX', 'ReactNode',
  'ReactElement', 'FC', 'Component', 'Integer', 'Long', 'Double', 'Float', 'Short', 'Byte',
  'Char', 'Bool', 'Unit', 'Nothing', 'MutableList', 'MutableMap', 'MutableSet', 'Pair', 'Triple',
]);

const WRAPPER_RETURN_TYPES = new Set([
  'Optional', 'Option', 'Result', 'Promise', 'Task', 'ValueTask', 'Arc', 'Rc', 'Box', 'Pin',
  'Mutex', 'RwLock', 'RefCell', 'Cell', 'Cow', 'Annotated', 'Awaitable', 'CompletableFuture',
  'Mono', 'Flux', 'Readonly', 'NonNullable', 'Awaited', 'unique_ptr', 'shared_ptr', 'weak_ptr',
  'optional', 'expected', 'Ref', 'ComputedRef', 'ShallowRef',
]);

function unwrapReturnTypeExpr(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  // Strip trailing body/delimiter characters (`:`, `{`, `;`, `=`, `where ...`).
  s = s.replace(/\s+where\b.*$/i, '').replace(/[:{;=].*$/, '').trim();
  if (!s) return null;

  // Go multi-return tuple `(*Manager, error)` -> take first non-error element.
  if (s.startsWith('(') && s.endsWith(')')) {
    const inner = s.slice(1, -1).trim();
    const first = inner.split(',')[0]?.trim() ?? '';
    if (first) s = first;
  }

  // Union syntax `OrderService | None`, `None | OrderService`, `OrderService | null | undefined`.
  if (s.includes('|')) {
    const parts = s
      .split('|')
      .map((p) => p.trim())
      .filter((p) => p && !/^(?:none|null|undefined|nil|void|error)$/i.test(p));
    if (parts.length === 1) s = parts[0]!;
    else if (parts.length > 1) return null;
  }

  // Strip pointer/reference/nullable/quotes prefixes & suffixes (`&mut `, `&'a `, `*`, `?`, `dyn `, `impl `, `const `, quotes).
  for (let pass = 0; pass < 4; pass++) {
    s = s
      .replace(/^["']|["']$/g, '')
      .replace(/^(?:&'?\w*\s*mut\s+|&'?\w*\s+|mut\s+|dyn\s+|impl\s+|const\s+|volatile\s+|struct\s+|class\s+|enum\s+|\*+|\?+)/, '')
      .replace(/(?:\?|\*|&)+$/, '')
      .trim();

    // Unwrap wrapper generics: Optional[Foo], Result<Foo, Err>, Promise<Foo>, std::unique_ptr<Foo>.
    const genMatch = /^([A-Za-z_][A-Za-z0-9_.:<>]*?)\s*(?:<|\[)(.+)(?:>|\])$/.exec(s);
    if (genMatch) {
      const outerRaw = genMatch[1]!;
      const outer = outerRaw.split(/::|\./).pop() ?? outerRaw;
      const inner = genMatch[2]!.trim();
      if (WRAPPER_RETURN_TYPES.has(outer)) {
        // Take first top-level type argument (e.g. `T` in `Result<T, E>`).
        let depth = 0;
        let splitIdx = -1;
        for (let i = 0; i < inner.length; i++) {
          const ch = inner[i]!;
          if (ch === '<' || ch === '[' || ch === '(') depth++;
          else if (ch === '>' || ch === ']' || ch === ')') depth--;
          else if (ch === ',' && depth === 0) {
            splitIdx = i;
            break;
          }
        }
        s = (splitIdx >= 0 ? inner.slice(0, splitIdx) : inner).trim();
        continue;
      }
      // Generic class like `Repository<User>` -> use outer class `Repository`.
      s = outerRaw;
      break;
    }
    break;
  }

  // Strip namespace/module prefix (`models.OrderService`, `crate::svc::OrderService`, `std::...`).
  const base = s.split(/::|\./).pop()?.trim() ?? '';
  if (!/^[A-Z][A-Za-z0-9_]+$/.test(base)) return null;
  if (base.length < 3 || /^[A-Z0-9_]+$/.test(base)) return null;
  if (NON_CLASS_RETURN_TYPES.has(base)) return null;
  return base;
}

/**
 * Extracts a normalized non-primitive return type class/struct/interface name from a
 * function or method signature across Python, TS/JS, Rust, Go, Java, Kotlin, C#, PHP, and C/C++.
 */
export function extractReturnTypeFromSignature(
  signature: string,
  symbolName?: string,
  kind?: string,
): string | null {
  if (!signature) return null;
  if (kind && kind !== 'function' && kind !== 'method' && kind !== 'composable') return null;

  const closeParen = signature.lastIndexOf(')');
  if (closeParen >= 0) {
    const tail = signature.slice(closeParen + 1).trim();
    if (tail.startsWith('->')) {
      const hit = unwrapReturnTypeExpr(tail.slice(2));
      if (hit) return hit;
    } else if (tail.startsWith(':')) {
      const hit = unwrapReturnTypeExpr(tail.slice(1));
      if (hit) return hit;
    } else if (tail.length > 0 && !tail.startsWith('{') && !tail.startsWith('=>') && !tail.startsWith(';')) {
      // Go style: `func GetMgr() *Manager` or `func GetMgr() (*Manager, error)`
      const hit = unwrapReturnTypeExpr(tail);
      if (hit) return hit;
    }
  }

  // Leading return type style (Java / C# / C / C++): `public static OrderService getOrder(...)`
  if (symbolName) {
    const fnCallIdx = signature.indexOf(`${symbolName}(`);
    if (fnCallIdx > 0) {
      const prefix = signature
        .slice(0, fnCallIdx)
        .replace(
          /\b(?:public|private|protected|internal|static|final|async|virtual|override|inline|extern|const|constexpr|abstract|synchronized|sealed|readonly|unsafe|export|default|declare|pub|def|fn|func|function|fun|suspend)\b/g,
          ' ',
        )
        .trim();
      if (prefix) {
        const hit = unwrapReturnTypeExpr(prefix);
        if (hit) return hit;
      }
    }
  }

  return null;
}
