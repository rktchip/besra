# Besra Audit & Edit Cookbook

Match the question class to the single highest-leverage call (`<= 8.8 KB`):

| Question Class | Best Call | Why |
|---|---|---|
| **First-pass feature / pattern audit** | `batch_search({ queries: [{ type: "packet", pattern: "<fn_or_regex>", path: "src" }] })` | Returns complete serve-ranked **Hit Index**, **1-2 hop Provenance**, **Graph Callers**, **Linked Tests**, and **Context + Doc Comments** in 1 turn. |
| **Concept / intent discovery** | `batch_search({ queries: [{ type: "intent", pattern: "authentication token refresh" }] })` | Pure-SQLite Porter-stemmed FTS5 + identifier-split search over paths, symbols, entities, docs, and live matches (`0` native binaries). |
| **Syntax / constant sweep** | `batch_search({ queries: [{ type: "regex", pattern: "kType\|== 39", path: "src/..." }] })` | Serve-ranked hits with per-file & per-directory hidden footers (`dirs: ...`). |
| **Call sites + pointer args** | `batch_search({ queries: [{ type: "callers_of", pattern: "<fn>", kind: "call" }] })` | Filters out header prototypes/comments; attaches enclosing fn + local arg origins. |
| **Where does a pointer/field get filled?** | `batch_search({ queries: [{ type: "fills_of", pattern: "ex_ptr", path: "src" }] })` | Finds non-null direct writes, `&var` / mutator out-arg calls, and 2-hop writes inside helpers. |
| **Where is a field written or read?** | `batch_search({ queries: [{ type: "writers_of", pattern: "x" }, { type: "readers_of", pattern: "x" }] })` | Separates mutations from read sites, annotated with `[EnclosingFn]`. |
| **Outgoing calls from a function** | `batch_search({ queries: [{ type: "callees_of", pattern: "Cls::fn" }] })` | SQLite call edges + live CUDA/macro body fallback. |
| **Targeted file structure** | `arch_map({ mode: "file", paths: ["a.cpp", "b.hpp"] })` | AST skeletons with exact line spans for up to 8 files in one turn. |
| **Doc outline or domain rules** | `arch_map({ mode: "docs", target: "docs/spec.md" })` | Exact section tree when given a doc path, or repo-wide FTS5 search for a keyword. |
| **Exact implementation slice** | `read_slices({ symbols: ["Ns::Cls::fn"], lineRanges: ["file.cpp:10-60"] })` | Qualified C++/Rust symbols, ambiguity list (`path#sym`), and `continue at` resume pointers. |
| **Pre-PR tests on a committed branch** | `run_checks({ affectedTests: true, basis: "vs-merge-base" })` | Resolves `working-tree`, `staged`, `vs-ref`, or `vs-merge-base` against `main`/`master`. |
