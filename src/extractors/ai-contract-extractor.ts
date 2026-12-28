import type ts from 'typescript';
import { getTs } from '../core/lazy-ts.js';
import {
  normalizeEntityName,
  type ExtractedEdge,
  type ExtractedEntity,
  type ExtractedEntityField,
  type ExtractedSymbol,
} from './protocol.js';
import type { TsExtraExtraction } from './ts-extractor.js';

function getLine(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function unwrapExpr(node: ts.Expression): ts.Expression {
  const ts = getTs();
  let cur = node;
  while (
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isParenthesizedExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function getObjProp(obj: ts.ObjectLiteralExpression, key: string, sf: ts.SourceFile): ts.Expression | undefined {
  const ts = getTs();
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = prop.name.getText(sf).replace(/['"`]/g, '');
    if (name === key) return unwrapExpr(prop.initializer);
  }
  return undefined;
}

function extractStringArray(expr: ts.Expression | undefined): string[] {
  const ts = getTs();
  if (!expr || !ts.isArrayLiteralExpression(expr)) return [];
  const out: string[] = [];
  for (const el of expr.elements) {
    if (ts.isStringLiteralLike(el)) out.push(el.text);
  }
  return out;
}

function extractJsonSchemaFields(obj: ts.ObjectLiteralExpression, sf: ts.SourceFile): ExtractedEntityField[] {
  const ts = getTs();
  const requiredSet = new Set(extractStringArray(getObjProp(obj, 'required', sf)));
  const propsExpr = getObjProp(obj, 'properties', sf);
  const fields: ExtractedEntityField[] = [];
  if (!propsExpr || !ts.isObjectLiteralExpression(propsExpr)) return fields;

  for (const prop of propsExpr.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const fieldName = prop.name.getText(sf).replace(/['"`]/g, '');
    const val = unwrapExpr(prop.initializer);
    let fieldType = 'any';
    if (ts.isObjectLiteralExpression(val)) {
      const tExpr = getObjProp(val, 'type', sf);
      if (tExpr && ts.isStringLiteralLike(tExpr)) fieldType = tExpr.text;
    }
    fields.push({
      name: fieldName,
      type: fieldType,
      required: requiredSet.has(fieldName),
    });
  }
  return fields;
}

function extractZodFields(call: ts.CallExpression, sf: ts.SourceFile): ExtractedEntityField[] {
  const ts = getTs();
  if (call.arguments.length === 0) return [];
  const arg0 = unwrapExpr(call.arguments[0]!);
  if (!ts.isObjectLiteralExpression(arg0)) return [];
  const fields: ExtractedEntityField[] = [];
  for (const prop of arg0.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const fieldName = prop.name.getText(sf).replace(/['"`]/g, '');
    const txt = prop.initializer.getText(sf);
    const required = !txt.includes('.optional(') && !txt.includes('.nullable(');
    const typeMatch = /^z\.([a-zA-Z]+)/.exec(txt);
    fields.push({ name: fieldName, type: typeMatch?.[1] ?? 'zod', required });
  }
  return fields;
}

/**
 * TypeScript AST hook extracting AI tool definitions (OpenAI/Gemini JSON Schema),
 * structured output schemas, Zod schemas, and prompt registries linked to CRM entities.
 */
export function extractAiContractsFromTs(
  sf: ts.SourceFile,
  relPath: string,
  importedEntities: ReadonlySet<string>,
): TsExtraExtraction {
  const ts = getTs();
  const symbols: ExtractedSymbol[] = [];
  const edges: ExtractedEdge[] = [];
  const entities: ExtractedEntity[] = [];

  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const decl of st.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      const constName = decl.name.text;
      const init = unwrapExpr(decl.initializer);
      const startLine = getLine(sf, st.getStart(sf));
      const endLine = getLine(sf, st.getEnd());

      // Pattern 1: OpenAI / Gemini LLM tool definition ({ type: 'function', function: { name, parameters } })
      if (ts.isObjectLiteralExpression(init)) {
        const typeProp = getObjProp(init, 'type', sf);
        const fnProp = getObjProp(init, 'function', sf);
        if (
          typeProp &&
          ts.isStringLiteralLike(typeProp) &&
          typeProp.text === 'function' &&
          fnProp &&
          ts.isObjectLiteralExpression(fnProp)
        ) {
          const fnNameExpr = getObjProp(fnProp, 'name', sf);
          const toolName = fnNameExpr && ts.isStringLiteralLike(fnNameExpr) ? fnNameExpr.text : constName;
          const paramsProp = getObjProp(fnProp, 'parameters', sf);
          const fields =
            paramsProp && ts.isObjectLiteralExpression(paramsProp)
              ? extractJsonSchemaFields(paramsProp, sf)
              : [];
          const normName = normalizeEntityName(toolName);

          symbols.push({
            fqn: `${relPath}#${constName}`,
            name: constName,
            kind: 'ai_tool',
            signature: `tool ${toolName}(${fields.filter((f) => f.required).map((f) => f.name).join(', ')})`,
            startLine,
            endLine,
            isExported: true,
            loc: Math.max(1, endLine - startLine + 1),
          });
          entities.push({
            name: constName,
            normName,
            sourceKind: 'ai_schema',
            startLine,
            endLine,
            fields,
          });
          edges.push({ fromSymbolFqn: `${relPath}#${constName}`, toFqn: normName, kind: 'queries_entity', confidence: 'inferred', line: startLine });
          continue;
        }

        // Pattern 2: Structured output JSON schema ({ entity?: 'deals', name?, type: 'object', required, properties })
        const propsProp = getObjProp(init, 'properties', sf);
        if (propsProp && ts.isObjectLiteralExpression(propsProp)) {
          const entityProp = getObjProp(init, 'entity', sf);
          const nameProp = getObjProp(init, 'name', sf);
          const fields = extractJsonSchemaFields(init, sf);
          const explicitEntity =
            entityProp && ts.isStringLiteralLike(entityProp)
              ? entityProp.text
              : nameProp && ts.isStringLiteralLike(nameProp)
                ? nameProp.text
                : constName;
          const normName = normalizeEntityName(explicitEntity);
          entities.push({
            name: constName,
            normName,
            sourceKind: 'ai_schema',
            startLine,
            endLine,
            fields,
          });
          edges.push({ toFqn: normName, kind: 'queries_entity', confidence: 'inferred', line: startLine });
          continue;
        }

        // Pattern 3: Prompt registry (*PROMPT* / *PROMPTS)
        if (/PROMPTS?$/i.test(constName)) {
          symbols.push({
            fqn: `${relPath}#${constName}`,
            name: constName,
            kind: 'ai_tool',
            signature: `prompts ${constName}`,
            startLine,
            endLine,
            isExported: true,
            loc: Math.max(1, endLine - startLine + 1),
          });
          const targets = importedEntities.size > 0 ? [...importedEntities] : [normalizeEntityName(constName)];
          for (const stem of targets) {
            edges.push({ fromSymbolFqn: `${relPath}#${constName}`, toFqn: stem, kind: 'queries_entity', confidence: 'inferred', line: startLine });
          }
          continue;
        }
      }

      // Pattern 4: Zod schema (const DealOutputSchema = z.object({ ... }))
      if (
        ts.isCallExpression(init) &&
        ts.isPropertyAccessExpression(init.expression) &&
        init.expression.expression.getText(sf) === 'z' &&
        init.expression.name.text === 'object'
      ) {
        const fields = extractZodFields(init, sf);
        if (fields.length > 0 && (/(?:Schema|Output|Tool|Input)$/i.test(constName) || relPath.includes('/ai/'))) {
          const normName = normalizeEntityName(constName);
          entities.push({
            name: constName,
            normName,
            sourceKind: 'ai_schema',
            startLine,
            endLine,
            fields,
          });
          edges.push({ toFqn: normName, kind: 'queries_entity', confidence: 'inferred', line: startLine });
        }
      }
    }
  }

  return { symbols, edges, entities, entityRelations: [] };
}
