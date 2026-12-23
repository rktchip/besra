# Besra Real-Repo Dogfooding & 4-Arm Benchmark Protocol

> **Status:** Synthetic micro-benchmarks and Day-0 real-repo dogfooding (below) are verified. End-to-end multi-model LLM trajectory benchmarks are **not yet run** — do not cite token-savings claims until this protocol is executed and raw logs are checked in.

## 1. Benchmark Arms

Run every task identically across 4 arms (clean git checkout per run, no warm cross-arm cache):

1. **Baseline** — host agent's native tools only (`read_file`, `grep`/`rg`, `edit_file`, shell).
2. **`agy-fast`** — batched search/slice/edit/check MCP without Besra's code graph or anti-drift rules.
3. **Tectum** — deterministic anti-drift CLI workflow.
4. **Besra** — default 5-tool MCP (`--profile solo`), plus a separate **Besra `--local-llm`** arm on a small local model (7B–14B) testing the simplified 3-mode `arch_map` (`auto | file | compact`) and single-style `apply_edits`.

Test across at least **2 frontier models** (e.g., Claude + Gemini/GPT) and **1 local 7B–14B model**.

## 2. Task Set (10 Real Messy Tasks)

Avoid synthetic fixtures. Pick real commits/issues from active production-style repos:

- **5 Web / Backend / SQL / PocketBase Tasks** (e.g., `devtrack-port` or an active TS + SQL/Laravel/PocketBase app):
  1. Cross-stack field rename / addition across SQL schema, backend model, TS DTO, and tests.
  2. Fix an N+1 query inside a loop without changing behavior.
  3. Trace a multi-hop route -> service -> table bug and fix it with targeted tests.
  4. Multi-file refactor (3+ files) requiring an anchored batch edit.
  5. Debug a noisy multi-test failure without re-reading unchanged files.
- **5 Android / Kotlin or Polyglot Tasks**:
  6. Add a field to a Room entity + API DTO + Compose screen.
  7. Fix a broken cross-file call / signature mismatch.
  8. Break a circular dependency between two modules.
  9. Add a new endpoint/screen while respecting existing `.besra/decisions.md` invariants.
  10. Cold-session handoff: stop mid-task in Client A, finish in Client B using `.besra/handoff.md`.

## 3. Required Metrics (via `besra bench --compare`)

Record and publish **all** numbers — including tasks where Besra loses or ties:

| Metric | How Collected |
| :--- | :--- |
| Task pass rate (`x/10`) | Objective test suite / build pass |
| Total tokens (`in + out`) | Session transcript JSONL via `besra bench` |
| Uncached input tokens | Session transcript JSONL |
| Output tokens | Session transcript JSONL |
| Turn count | Session transcript JSONL |
| Wall-clock time (s) | Start-to-test-pass timer |
| Tool-adoption % | `%` of turns using Besra vs. raw grep / full reads |
| Blind large-file reads | Count of unbounded reads `> 300` LOC |
| False-positive rate | Manual classification of every `arch_check` finding |

## 4. Day-0 Real-Repo Dogfooding Log (2026-12-22)

Running `besra check --scope all` and `besra init` on 4 real codebases exposed real-world bugs that synthetic fixtures missed:

| Repo | Issue Found | Fix Applied | Before | After |
| :--- | :--- | :--- | :--- | :--- |
| `devtrack-port` (725 files) | 28.6 MB `legacy/schema.sql` MySQL dump parsed in full by WASM SQL | Strip `INSERT`/`REPLACE`/`COPY` data rows when `.sql > 512 KB` while keeping DDL/FKs | `15,341.8 ms` cold index | **`1,370.1 ms`** (11.2x faster; 2,759 syms, 4,705 edges, 53 entities) |
| `vendor/tectum` | `loop_io` fired on `Set.delete`, `Map.delete`, `crypto.createHash().update`; `drizzle` false-detected `cache-schema.ts` | Callee-only AST check + receiver allow/deny list + content-checked `drizzle` detect | `17` findings (`13` bogus `loop_io`) | **`4` findings** (`providers=none`, `0` false `loop_io`) |
| `vendor/agy-fast` | `swallowed_error` flagged documented `catch` blocks; `drizzle` false-detected `schema` filenames | Demoted `swallowed_error`, `duplicate_constant`, `broken_nav_route` to `--profile strict`; ignored commented `catch` blocks | `136` findings | **`27` findings** (`providers=none`, `0` `swallowed_error`) |
| `Besra` (self) | `sync.ts <-> guard.ts` circular import; SQLite FTS5 false `parse_error`; truncated `Runtime Manifest` script | Moved pure `findUnreasonedSuppressions` to `protocol.ts`; ignored SQLite FTS5/PRAGMA parser extensions; emit `npm test` / `npm run <script>` | `51` findings (`4` guard cycles) | **`21` findings** (`0` `swallowed_error`, 3 guard cycles removed) |

Known remaining real-repo items logged for follow-up:
- `src/store/schema.sql` still triggers a `parse_error` in Besra self-check (needs a check against the remaining SQLite syntax construct).
- `src/core/sync.ts -> registry.ts -> postgres-diff.ts -> sync.ts` is 1 remaining real cycle in Besra itself.
- `src/extractors/protocol.ts:337` matches an `@doc` example inside a JSDoc comment (`doc_drift`).
