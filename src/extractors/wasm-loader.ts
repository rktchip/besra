import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { Language, Parser, type Tree } from 'web-tree-sitter';

export type CoreWasmGrammar = 'php' | 'kotlin' | 'java' | 'sql';
export type PolyglotWasmGrammar = 'python' | 'go' | 'rust' | 'csharp' | 'c' | 'cpp';
export type WasmGrammarId = CoreWasmGrammar | PolyglotWasmGrammar;

export interface LoadedGrammar {
  id: WasmGrammarId;
  language: Language;
  abiVersion: number;
  wasmPath: string;
  byteLength: number;
}

export interface ParsedTree {
  tree: Tree;
  grammar: LoadedGrammar;
  dispose: () => void;
}

const MIN_ABI_VERSION = 13;
const MAX_ABI_VERSION = 15;

export const CORE_WASM_GRAMMARS: readonly CoreWasmGrammar[] = ['php', 'kotlin', 'java', 'sql'];
export const ALL_WASM_GRAMMARS: readonly WasmGrammarId[] = [
  ...CORE_WASM_GRAMMARS,
  'python',
  'go',
  'rust',
  'csharp',
  'c',
  'cpp',
];

const GRAMMAR_SPECIFIER: Readonly<Record<WasmGrammarId, string>> = {
  php: '@repomix/tree-sitter-wasms/out/tree-sitter-php.wasm',
  kotlin: '@repomix/tree-sitter-wasms/out/tree-sitter-kotlin.wasm',
  java: '@repomix/tree-sitter-wasms/out/tree-sitter-java.wasm',
  sql: '@lumis-sh/wasm-sql/tree-sitter-sql.wasm',
  python: '@repomix/tree-sitter-wasms/out/tree-sitter-python.wasm',
  go: '@repomix/tree-sitter-wasms/out/tree-sitter-go.wasm',
  rust: '@repomix/tree-sitter-wasms/out/tree-sitter-rust.wasm',
  csharp: '@repomix/tree-sitter-wasms/out/tree-sitter-c_sharp.wasm',
  c: '@repomix/tree-sitter-wasms/out/tree-sitter-c.wasm',
  cpp: '@repomix/tree-sitter-wasms/out/tree-sitter-cpp.wasm',
};

const require = createRequire(import.meta.url);
const grammarCache = new Map<WasmGrammarId, LoadedGrammar>();
const parserCache = new Map<WasmGrammarId, Parser>();
let runtimeInitPromise: Promise<void> | null = null;
let loadQueue: Promise<unknown> = Promise.resolve();

export function resolveGrammarPath(id: WasmGrammarId): string {
  return require.resolve(GRAMMAR_SPECIFIER[id]);
}

export function initWasmRuntime(): Promise<void> {
  if (!runtimeInitPromise) {
    runtimeInitPromise = Parser.init().catch((err: unknown) => {
      runtimeInitPromise = null;
      throw err;
    });
  }
  return runtimeInitPromise;
}

export async function loadGrammar(id: WasmGrammarId): Promise<LoadedGrammar> {
  const cached = grammarCache.get(id);
  if (cached) return cached;

  // Serialize loads to prevent web-tree-sitter WASM heap races on Node 20+.
  const next = loadQueue.then(async (): Promise<LoadedGrammar> => {
    const existing = grammarCache.get(id);
    if (existing) return existing;

    await initWasmRuntime();
    const wasmPath = resolveGrammarPath(id);
    const bytes = await fs.readFile(wasmPath);
    const language = await Language.load(bytes);
    const abiVersion = language.abiVersion;

    if (abiVersion < MIN_ABI_VERSION || abiVersion > MAX_ABI_VERSION) {
      throw new Error(
        `Unsupported ABI version ${abiVersion} for grammar "${id}" (${wasmPath}); expected ${MIN_ABI_VERSION}-${MAX_ABI_VERSION}.`,
      );
    }

    const loaded: LoadedGrammar = {
      id,
      language,
      abiVersion,
      wasmPath,
      byteLength: bytes.byteLength,
    };
    grammarCache.set(id, loaded);
    return loaded;
  });

  // Keep queue healthy even if one grammar load rejects.
  loadQueue = next.catch(() => undefined);
  return next;
}

export async function verifyCoreGrammars(): Promise<LoadedGrammar[]> {
  const results: LoadedGrammar[] = [];
  for (const id of CORE_WASM_GRAMMARS) {
    results.push(await loadGrammar(id));
  }
  return results;
}

export async function verifyAllWasmGrammars(): Promise<LoadedGrammar[]> {
  const results: LoadedGrammar[] = [];
  for (const id of ALL_WASM_GRAMMARS) {
    results.push(await loadGrammar(id));
  }
  return results;
}

export async function parseSource(id: WasmGrammarId, source: string): Promise<ParsedTree> {
  const grammar = await loadGrammar(id);
  let parser = parserCache.get(id);
  if (!parser) {
    parser = new Parser();
    parser.setLanguage(grammar.language);
    parserCache.set(id, parser);
  }
  const tree = parser.parse(source);
  if (!tree) {
    throw new Error(`Parser returned null tree for grammar "${id}".`);
  }
  let disposed = false;
  return {
    tree,
    grammar,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      tree.delete();
    },
  };
}
