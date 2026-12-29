import * as path from 'node:path';
import type tsType from 'typescript';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getTs } from '../core/lazy-ts.js';
import { parseSource, type WasmGrammarId } from '../extractors/wasm-loader.js';

export interface AstRenameHunk {
  target: string;
  replacement: string;
  startLine: number;
  endLine: number;
}

export interface AstRenameOptions {
  isMultiFile?: boolean;
  includeRe?: RegExp | null;
  excludeRe?: RegExp | null;
}

const TS_JS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

const WASM_EXT_MAP: Readonly<Record<string, WasmGrammarId>> = {
  '.rs': 'rust',
  '.py': 'python',
  '.pyi': 'python',
  '.go': 'go',
  '.php': 'php',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.cs': 'csharp',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.cu': 'cpp',
  '.cuh': 'cpp',
};

const TEXT_FALLBACK_EXTS = new Set(['.md', '.mdx', '.rst', '.txt', '.toml', '.yaml', '.yml', '.json']);

interface LineSpan {
  row: number; // 0-indexed line number
  startCol: number; // UTF-16 column start within line
  endCol: number; // UTF-16 column end within line
}

function buildLineHunks(
  fileLines: readonly string[],
  spans: readonly LineSpan[],
  target: string,
  replacement: string,
  opts: AstRenameOptions,
): AstRenameHunk[] {
  if (spans.length === 0) return [];
  const byRow = new Map<number, LineSpan[]>();
  for (const sp of spans) {
    let arr = byRow.get(sp.row);
    if (!arr) {
      arr = [];
      byRow.set(sp.row, arr);
    }
    arr.push(sp);
  }

  const out: AstRenameHunk[] = [];
  const sortedRows = [...byRow.keys()].sort((a, b) => a - b);
  for (const row of sortedRows) {
    const origLine = fileLines[row];
    if (origLine === undefined) continue;
    if (opts.includeRe && !opts.includeRe.test(origLine)) continue;
    if (opts.excludeRe && opts.excludeRe.test(origLine)) continue;

    // Deduplicate and apply right-to-left so earlier column offsets stay valid.
    const rowSpans = byRow.get(row)!.sort((a, b) => b.startCol - a.startCol);
    let nextLine = origLine;
    let lastStart = Number.POSITIVE_INFINITY;
    for (const sp of rowSpans) {
      if (sp.endCol > lastStart) continue;
      if (nextLine.slice(sp.startCol, sp.endCol) !== target) continue;
      nextLine = nextLine.slice(0, sp.startCol) + replacement + nextLine.slice(sp.endCol);
      lastStart = sp.startCol;
    }

    if (nextLine !== origLine) {
      out.push({
        target: origLine,
        replacement: nextLine,
        startLine: row + 1,
        endLine: row + 1,
      });
    }
  }
  return out;
}

function computeWholeWordFallback(
  fileLines: readonly string[],
  target: string,
  replacement: string,
  opts: AstRenameOptions,
): AstRenameHunk[] {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matchRe = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, 'g');
  const out: AstRenameHunk[] = [];
  for (let i = 0; i < fileLines.length; i++) {
    const origLine = fileLines[i]!;
    if (opts.includeRe && !opts.includeRe.test(origLine)) continue;
    if (opts.excludeRe && opts.excludeRe.test(origLine)) continue;
    const nextLine = origLine.replace(matchRe, () => replacement);
    if (nextLine !== origLine) {
      out.push({ target: origLine, replacement: nextLine, startLine: i + 1, endLine: i + 1 });
    }
  }
  return out;
}

function nodeContainsIdentifierTs(ts: typeof tsType, root: tsType.Node | undefined, target: string): boolean {
  if (!root) return false;
  let found = false;
  const walk = (n: tsType.Node): void => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === target) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(root);
  return found;
}

function computeTsAstSpans(
  relPath: string,
  content: string,
  target: string,
  isMultiFile: boolean,
): LineSpan[] {
  const ts = getTs();
  const ext = path.extname(relPath).toLowerCase();
  const scriptKind =
    ext === '.tsx'
      ? ts.ScriptKind.TSX
      : ext === '.jsx'
        ? ts.ScriptKind.JSX
        : ext === '.js' || ext === '.mjs' || ext === '.cjs'
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKind);

  // Determine whether the file declares or imports `target` as a top-level symbol/callable.
  let fileHasSymbolOrImport = false;
  for (const stmt of sf.statements) {
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name?.text === target
    ) {
      fileHasSymbolOrImport = true;
      break;
    }
    if (ts.isImportDeclaration(stmt) && nodeContainsIdentifierTs(ts, stmt.importClause, target)) {
      fileHasSymbolOrImport = true;
      break;
    }
  }

  const spans: LineSpan[] = [];
  const pushIdent = (id: tsType.Identifier): void => {
    const start = id.getStart(sf);
    const end = id.getEnd();
    const lc = sf.getLineAndCharacterOfPosition(start);
    const endLc = sf.getLineAndCharacterOfPosition(end);
    if (lc.line === endLc.line) {
      spans.push({ row: lc.line, startCol: lc.character, endCol: endLc.character });
    }
  };

  const shouldSkipIdent = (node: tsType.Identifier, shadowed: boolean): boolean => {
    const parent = node.parent;
    if (!parent) return false;

    // Skip interface/class/type field declarations & object literal keys.
    if (ts.isPropertySignature(parent) && parent.name === node) return true;
    if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
    if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
    if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) return true;
    if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
    if (ts.isEnumMember(parent) && parent.name === node) return true;
    if (ts.isLabeledStatement(parent) && parent.label === node) return true;

    // Property access `obj.target`: only rename when it's a method/namespace call `obj.target(...)`.
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
      const gp = parent.parent;
      const isCall = Boolean(gp && ts.isCallExpression(gp) && gp.expression === parent);
      return !isCall;
    }

    // Parameter names (`function f(target: number)`) are never the renamed symbol.
    if (ts.isParameter(parent) && parent.name === node) return true;

    // When shadowed by a local parameter or local var in this scope, skip bare value reads
    // while still renaming explicit calls, qualified names, type refs, and imports/exports.
    if (shadowed) {
      if (ts.isCallExpression(parent) && parent.expression === node) return false;
      if (ts.isNewExpression(parent) && parent.expression === node) return false;
      if (ts.isTypeReferenceNode(parent) && parent.typeName === node) return false;
      if (ts.isQualifiedName(parent)) return false;
      if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return false;
      return true;
    }

    return false;
  };

  const isFunctionLike = (n: tsType.Node): n is tsType.FunctionLikeDeclaration =>
    ts.isFunctionDeclaration(n) ||
    ts.isFunctionExpression(n) ||
    ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isConstructorDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n);

  const walk = (node: tsType.Node, shadowed: boolean, insideFn: boolean): void => {
    // Function-like scope: check if any parameter shadows `target`.
    if (isFunctionLike(node)) {
      const paramShadows = node.parameters.some(
        (p) => ts.isIdentifier(p.name) && p.name.text === target,
      );
      if ('name' in node && node.name && ts.isIdentifier(node.name) && node.name.text === target) {
        if (!shouldSkipIdent(node.name, shadowed)) pushIdent(node.name);
      }
      if (node.typeParameters) {
        for (const tp of node.typeParameters) walk(tp, shadowed, insideFn);
      }
      for (const p of node.parameters) {
        // Visit parameter type & default initializer, but skip the shadowed parameter name itself.
        if (p.type) walk(p.type, shadowed, true);
        if (p.initializer) walk(p.initializer, shadowed, true);
        if (ts.isIdentifier(p.name) && p.name.text !== target) {
          // Nothing to push.
        } else if (!ts.isIdentifier(p.name)) {
          walk(p.name, shadowed || paramShadows, true);
        }
      }
      if (node.type) walk(node.type, shadowed, true);
      if (node.body) walk(node.body, shadowed || paramShadows, true);
      return;
    }

    // Block scope: track local variable declarations that shadow `target` in subsequent statements.
    if (ts.isBlock(node)) {
      let localShadowed = shadowed;
      for (const stmt of node.statements) {
        if (insideFn && ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            const declaresTarget = ts.isIdentifier(decl.name) && decl.name.text === target;
            const rhsUsesTarget = nodeContainsIdentifierTs(ts, decl.initializer, target);
            if (declaresTarget && (fileHasSymbolOrImport || isMultiFile || rhsUsesTarget)) {
              // Visit type & initializer BEFORE shadowing so `const target = target(x)` renames RHS!
              if (decl.type) walk(decl.type, localShadowed, true);
              if (decl.initializer) walk(decl.initializer, localShadowed, true);
              localShadowed = true;
            } else {
              walk(decl, localShadowed, true);
            }
          }
          continue;
        }
        walk(stmt, localShadowed, insideFn);
      }
      return;
    }

    if (ts.isIdentifier(node) && node.text === target) {
      if (!shouldSkipIdent(node, shadowed)) pushIdent(node);
      return;
    }

    ts.forEachChild(node, (child) => walk(child, shadowed, insideFn));
  };

  walk(sf, false, false);
  return spans;
}

const TS_IDENT_NODE_TYPES = new Set([
  'identifier',
  'type_identifier',
  'field_identifier',
  'property_identifier',
  'simple_identifier',
  'name',
]);

const TS_SKIP_SUBTREE_TYPES = new Set([
  'comment',
  'line_comment',
  'block_comment',
  'string',
  'string_literal',
  'raw_string_literal',
  'interpreted_string_literal',
  'char_literal',
  'string_content',
  'template_string',
  'encapsed_string',
  'heredoc_body',
  'nowdoc_body',
]);

const TS_FN_SCOPE_TYPES = new Set([
  'function_item',
  'function_definition',
  'function_declaration',
  'method_declaration',
  'method_definition',
  'closure_expression',
  'lambda',
  'func_literal',
  'anonymous_function',
  'arrow_function',
  'constructor_declaration',
]);

const TS_PARAM_TYPES = new Set([
  'parameter',
  'typed_parameter',
  'default_parameter',
  'typed_default_parameter',
  'formal_parameter',
  'parameter_declaration',
  'simple_parameter',
  'variadic_parameter_declaration',
]);

const TS_LOCAL_DECL_TYPES = new Set([
  'let_declaration',
  'short_var_declaration',
  'local_variable_declaration',
]);

const TS_BLOCK_TYPES = new Set([
  'block',
  'compound_statement',
  'statement_block',
  'function_body',
]);

function syntaxNodeContainsIdent(root: SyntaxNode | null, target: string): boolean {
  if (!root) return false;
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (TS_SKIP_SUBTREE_TYPES.has(n.type)) continue;
    if (n.childCount === 0) {
      if (TS_IDENT_NODE_TYPES.has(n.type) && n.text === target) return true;
      continue;
    }
    for (let i = n.childCount - 1; i >= 0; i--) {
      const c = n.child(i);
      if (c) stack.push(c);
    }
  }
  return false;
}

function getParamNameNode(param: SyntaxNode): SyntaxNode | null {
  const byField = param.childForFieldName('pattern') ?? param.childForFieldName('name');
  if (byField) return byField;
  // Python `typed_parameter` has first named identifier child as parameter name.
  for (let i = 0; i < param.namedChildCount; i++) {
    const c = param.namedChild(i);
    if (c && (c.type === 'identifier' || c.type === 'simple_identifier' || c.type === 'variable_name')) {
      return c;
    }
  }
  return null;
}

function getDeclPatternAndValue(decl: SyntaxNode): { lhs: SyntaxNode | null; rhs: SyntaxNode | null } {
  if (decl.type === 'let_declaration') {
    return { lhs: decl.childForFieldName('pattern'), rhs: decl.childForFieldName('value') };
  }
  if (decl.type === 'short_var_declaration' || decl.type === 'assignment') {
    return { lhs: decl.childForFieldName('left'), rhs: decl.childForFieldName('right') };
  }
  return { lhs: null, rhs: null };
}

function isTreeSitterFieldOrPropertySkip(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;

  // Rust / C / C++ / Go `field_identifier`
  if (node.type === 'field_identifier') {
    // Allow `obj.target(...)` method call: `call_expression(function: field_expression(field: field_identifier))`
    if (parent.type === 'field_expression') {
      const gp = parent.parent;
      if (gp && gp.type === 'call_expression' && gp.childForFieldName('function')?.id === parent.id) {
        return false;
      }
    }
    // Allow `s.Method()` in Go: `call_expression(function: selector_expression(field: field_identifier))`
    if (parent.type === 'selector_expression') {
      const gp = parent.parent;
      if (gp && gp.type === 'call_expression' && gp.childForFieldName('function')?.id === parent.id) {
        return false;
      }
    }
    // Skip struct/class field declarations (`pub elapsed_ms: u64`), field initializers (`M { elapsed_ms: v }`),
    // field patterns, and non-call field accesses (`s.elapsed_ms`).
    return true;
  }

  if (node.type === 'shorthand_field_identifier') return true;

  // Python `obj.attr`: rename only when it is a call `obj.attr(...)`.
  if (parent.type === 'attribute' && parent.childForFieldName('attribute')?.id === node.id) {
    const gp = parent.parent;
    const isCall = Boolean(gp && gp.type === 'call' && gp.childForFieldName('function')?.id === parent.id);
    return !isCall;
  }

  // Python keyword argument name: `fn(elapsed_ms=5)` -> skip `elapsed_ms`.
  if (parent.type === 'keyword_argument' && parent.childForFieldName('name')?.id === node.id) {
    return true;
  }

  // Go struct literal key (`M{elapsed_ms: v}`) & non-call selector (`s.elapsed_ms`).
  if (parent.type === 'keyed_element' && parent.child(0)?.id === node.id) return true;
  if (parent.type === 'selector_expression' && parent.childForFieldName('field')?.id === node.id) {
    const gp = parent.parent;
    const isCall = Boolean(gp && gp.type === 'call_expression' && gp.childForFieldName('function')?.id === parent.id);
    return !isCall;
  }

  // Java / C# / Kotlin / PHP field/property declarations & non-call member accesses.
  if (
    parent.type === 'field_declaration' ||
    parent.type === 'property_declaration' ||
    parent.type === 'field_initializer' ||
    parent.type === 'shorthand_field_initializer' ||
    parent.type === 'field_pattern' ||
    parent.type === 'pair'
  ) {
    const keyNode = parent.childForFieldName('name') ?? parent.childForFieldName('field') ?? parent.childForFieldName('key');
    if (keyNode?.id === node.id) return true;
  }

  if (
    (parent.type === 'field_access' || parent.type === 'member_access_expression') &&
    (parent.childForFieldName('field')?.id === node.id || parent.childForFieldName('name')?.id === node.id)
  ) {
    const gp = parent.parent;
    const isCall = Boolean(
      gp && (gp.type === 'method_invocation' || gp.type === 'invocation_expression' || gp.type === 'call_expression'),
    );
    return !isCall;
  }

  // Rust macro `token_tree` (e.g. `format!("{}", f.elapsed_ms)` or `Event { elapsed_ms: compute() }`):
  // macros tokenize arguments flatly without `field_expression` / `field_initializer` nodes.
  if (parent.type === 'token_tree') {
    const prevText = node.previousSibling?.text;
    const nextText = node.nextSibling?.text;
    if (prevText === '.' && !(nextText && nextText.startsWith('('))) {
      return true;
    }
    if (nextText === ':') {
      return true;
    }
  }

  // Parameter declaration names (`fn f(elapsed_ms: u64)` / `def f(elapsed_ms):`).
  if (TS_PARAM_TYPES.has(parent.type)) {
    const pName = getParamNameNode(parent);
    if (pName?.id === node.id) return true;
  }

  return false;
}

function isCallOrQualifiedOrType(node: SyntaxNode): boolean {
  if (node.type === 'type_identifier') return true;
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === 'scoped_identifier' || parent.type === 'scoped_type_identifier' || parent.type === 'use_list' || parent.type === 'use_declaration') {
    return true;
  }
  if ((parent.type === 'call_expression' || parent.type === 'call') && parent.childForFieldName('function')?.id === node.id) {
    return true;
  }
  if (parent.type === 'token_tree') {
    const nextText = node.nextSibling?.text;
    if (nextText && nextText.startsWith('(')) {
      return true;
    }
  }
  return false;
}

function resolveUtf16SpanOnLine(origLine: string, node: SyntaxNode, target: string): LineSpan | null {
  const row = node.startPosition.row;
  if (row !== node.endPosition.row) return null;
  const col = node.startPosition.column;
  const endCol = node.endPosition.column;
  // Fast path: UTF-16 columns already match (ASCII lines & modern web-tree-sitter).
  if (origLine.slice(col, endCol) === target) {
    return { row, startCol: col, endCol };
  }
  // UTF-8 byte-column fallback for lines containing non-ASCII characters before the token.
  const buf = Buffer.from(origLine, 'utf8');
  if (col >= 0 && endCol <= buf.length && buf.subarray(col, endCol).toString('utf8') === target) {
    const startUtf16 = buf.subarray(0, col).toString('utf8').length;
    return { row, startCol: startUtf16, endCol: startUtf16 + target.length };
  }
  return null;
}

async function computeWasmAstSpans(
  grammarId: WasmGrammarId,
  content: string,
  fileLines: readonly string[],
  target: string,
  isMultiFile: boolean,
): Promise<LineSpan[]> {
  const parsed = await parseSource(grammarId, content);
  try {
    const root = parsed.tree.rootNode;

    // Check if the file has any top-level symbol definition or import mentioning `target`.
    let fileHasSymbolOrImport = false;
    for (let i = 0; i < root.namedChildCount; i++) {
      const c = root.namedChild(i);
      if (!c) continue;
      if (
        c.type === 'use_declaration' ||
        c.type === 'import_statement' ||
        c.type === 'import_from_statement' ||
        c.type === 'import_declaration' ||
        c.type === 'function_item' ||
        c.type === 'function_definition' ||
        c.type === 'function_declaration' ||
        c.type === 'class_definition' ||
        c.type === 'struct_item' ||
        c.type === 'enum_item' ||
        c.type === 'trait_item' ||
        c.type === 'type_item'
      ) {
        if (syntaxNodeContainsIdent(c, target)) {
          fileHasSymbolOrImport = true;
          break;
        }
      }
    }

    const spans: LineSpan[] = [];

    const walk = (node: SyntaxNode, shadowed: boolean, insideFn: boolean): void => {
      if (TS_SKIP_SUBTREE_TYPES.has(node.type)) return;

      // Function / method scope: detect parameters shadowing `target`.
      if (TS_FN_SCOPE_TYPES.has(node.type)) {
        const paramsNode = node.childForFieldName('parameters');
        let paramShadows = false;
        if (paramsNode) {
          for (let i = 0; i < paramsNode.namedChildCount; i++) {
            const p = paramsNode.namedChild(i);
            if (!p) continue;
            if (p.type === 'identifier' && p.text === target) {
              paramShadows = true;
              break;
            }
            if (TS_PARAM_TYPES.has(p.type)) {
              const pName = getParamNameNode(p);
              if (pName && pName.text === target) {
                paramShadows = true;
                break;
              }
            }
          }
        }
        const bodyNode = node.childForFieldName('body');
        for (let i = 0; i < node.childCount; i++) {
          const child = node.child(i);
          if (!child) continue;
          if (paramsNode && child.id === paramsNode.id) {
            // Walk parameters (skips param names via isTreeSitterFieldOrPropertySkip, still renames param types!).
            for (let pi = 0; pi < paramsNode.childCount; pi++) {
              const pChild = paramsNode.child(pi);
              if (!pChild) continue;
              // Bare Python parameter `def f(elapsed_ms):` is an `identifier` directly under `parameters`.
              if (pChild.type === 'identifier' && pChild.text === target) continue;
              walk(pChild, shadowed, true);
            }
          } else if (bodyNode && child.id === bodyNode.id) {
            walk(child, shadowed || paramShadows, true);
          } else {
            walk(child, shadowed, insideFn);
          }
        }
        return;
      }

      // Block scope: track local `let` / assignment statements shadowing `target` for subsequent statements.
      if (TS_BLOCK_TYPES.has(node.type)) {
        let localShadowed = shadowed;
        for (let i = 0; i < node.childCount; i++) {
          const stmt = node.child(i);
          if (!stmt) continue;
          // Handle Rust `let_declaration`, Go `short_var_declaration`, and Python `expression_statement > assignment`.
          const declNode =
            TS_LOCAL_DECL_TYPES.has(stmt.type)
              ? stmt
              : stmt.type === 'expression_statement' && stmt.namedChildCount === 1 && stmt.namedChild(0)?.type === 'assignment'
                ? stmt.namedChild(0)!
                : null;
          if (insideFn && declNode) {
            const { lhs, rhs } = getDeclPatternAndValue(declNode);
            const lhsIsTarget = Boolean(lhs && lhs.type === 'identifier' && lhs.text === target);
            const rhsUsesTarget = syntaxNodeContainsIdent(rhs, target);
            if (lhsIsTarget && (fileHasSymbolOrImport || isMultiFile || rhsUsesTarget)) {
              // Walk everything in declNode EXCEPT lhs, using pre-shadow state so `let elapsed_ms = elapsed_ms(t)` renames RHS!
              for (let di = 0; di < declNode.childCount; di++) {
                const dc = declNode.child(di);
                if (!dc || (lhs && dc.id === lhs.id)) continue;
                walk(dc, localShadowed, true);
              }
              localShadowed = true;
              continue;
            }
          }
          walk(stmt, localShadowed, insideFn);
        }
        return;
      }

      if (node.childCount === 0) {
        if (TS_IDENT_NODE_TYPES.has(node.type) && node.text === target) {
          if (isTreeSitterFieldOrPropertySkip(node)) return;
          if (shadowed && !isCallOrQualifiedOrType(node)) return;
          const origLine = fileLines[node.startPosition.row];
          if (origLine !== undefined) {
            const sp = resolveUtf16SpanOnLine(origLine, node, target);
            if (sp) spans.push(sp);
          }
        }
        return;
      }

      for (let i = 0; i < node.childCount; i++) {
        const c = node.child(i);
        if (c) walk(c, shadowed, insideFn);
      }
    };

    walk(root, false, false);
    return spans;
  } finally {
    parsed.dispose();
  }
}

/**
 * Computes exact AST-backed identifier rename hunks for `relPath`, renaming definitions,
 * imports, calls, and type references while skipping struct/class fields, object/struct
 * literal keys, non-call member accesses, shadowed parameters/locals, comments, and strings.
 */
export async function computeAstRenameHunks(
  relPath: string,
  content: string,
  target: string,
  replacement: string,
  opts: AstRenameOptions = {},
): Promise<AstRenameHunk[]> {
  if (!content || !target || target === replacement || !content.includes(target)) return [];
  const fileLines = content.split(/\r?\n/);
  const ext = path.extname(relPath).toLowerCase();

  if (TS_JS_EXTS.has(ext)) {
    const spans = computeTsAstSpans(relPath, content, target, Boolean(opts.isMultiFile));
    return buildLineHunks(fileLines, spans, target, replacement, opts);
  }

  const grammarId = WASM_EXT_MAP[ext];
  if (grammarId) {
    const spans = await computeWasmAstSpans(grammarId, content, fileLines, target, Boolean(opts.isMultiFile));
    return buildLineHunks(fileLines, spans, target, replacement, opts);
  }

  if (TEXT_FALLBACK_EXTS.has(ext)) {
    return computeWholeWordFallback(fileLines, target, replacement, opts);
  }

  return computeWholeWordFallback(fileLines, target, replacement, opts);
}
