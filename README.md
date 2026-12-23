# Besra

A local-first MCP server and CLI that gives AI coding agents a fast codebase map, batched search/slice/edit tools, and deterministic drift checks — backed by a pure-JS + WebAssembly core (zero native npm builds; optional prebuilt Rust accelerator outside `node_modules`), metadata-only local `node:sqlite`, and zero background daemons.

> **Project status (`v0.1.0`):** Local indexing, tool plumbing, and Day-0 dogfooding on 4 real repos are tested (`93/93` unit/integration tests passing). **End-to-end multi-model LLM token-savings benchmarks are not yet run** — see [docs/BENCHMARK_PROTOCOL.md](docs/BENCHMARK_PROTOCOL.md) for the 10-task, 4-arm evaluation plan and real-repo dogfooding results.

## Install

Requires **Node.js >= 22.18 LTS** (`node:sqlite` built-in). Optional: `ripgrep` (`rg`) for faster search.

```bash
# Recommended: self-contained npm package (~385 KB, zero vendored repos)
npm i -g besra
# or run directly
npx besra init
```

Initialize inside any project directory to warm the local SQLite index and write fenced rules (`AGENTS.md`):

```bash
cd /path/to/your-project
besra init                          # auto-detect stacks, DBs & clients
besra init --profile strict --hooks # opt-in stricter checks & guard hooks
besra doctor                        # verify SQLite WAL+FTS5, WASM & timings
```

*(On Windows PowerShell with default `Restricted` ExecutionPolicy, run `besra.cmd` instead of `besra`.)*

### Optional: Build from Source / Multi-Client Installer

If you want to build from the git repo (which clones 3 read-only MIT submodules used for dev/reference) and interactively wire multiple global MCP clients:

```powershell
# Windows 11
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```bash
# macOS / Linux
./install.sh
```

## What the Agent Actually Receives

### 1. `arch_map(target="Deal")` — One Composite Card

```text
# Besra Entity: Deal (stem: deal)

## Schema
- [sql_table] deals (sql/001_init_crm.sql:9-18) [id,customer_id,title,amount_cents,stage,expected_close_date?,owner_email,created_at]

## Provider Meta
- [room_entity] DealEntity: table=deals

## Relations
- deals.customer_id -> customers.id (N:1; 001_init_crm.sql:11, Deal.php:29, CustomerEntity.kt:16, Customer.php:23)
- <- deal_activities.deal_id -> deals.id (N:1; 001_init_crm.sql:22, Deal.php:34, DealActivity.php:25)

## Backend
- [php model] Deal (php/src/Models/Deal.php:7-48) [id,customer_id,title,amount_cents,stage,expected_close_date?,owner_email]
- [php method] loadOpenDealSummaries (php/src/Services/DealService.php:18)

## DTOs & Clients
- [kotlin api_dto] DealDto (android/.../DealDto.kt:8-16) [id,customer_id,title,amount_cents,stage,expected_close_date?,owner_email]
- [ts api_dto] DealDto (ts/src/dto/deal.ts:11-20) [id,customer_id,title,amount_cents,stage,expected_close_date?,owner_email,created_at]
- [kotlin room_entity] DealEntity (android/.../CustomerEntity.kt:16-36) [id,customer_id,title,amount_cents,stage,expected_close_date?,owner_email,created_at]

## Why / Docs
- [extracted] .besra/decisions.md:7-10 — "Store deal amounts in integer cents (amount_cents) across all layers."
- [extracted] docs/workflows/deals.md:6-9 — "Canonical deal pipeline transitions and cross-stack DTO contract."

## Linked Tests
- ts/tests/deals.test.ts
```

### 2. `apply_edits` — Anchored Line-Range Edit (No Giant `oldText` Echo)

```json
{
  "edits": [{
    "path": "src/services/deal.ts",
    "hunks": [{
      "startLine": 42,
      "endLine": 55,
      "firstLine": "export function formatAmount(",
      "lastLine": "}",
      "replacement": "export function formatAmount(cents: number): string {\n  return `$${(cents / 100).toFixed(2)}`;\n}"
    }]
  }],
  "verify": "npm test"
}
```

Returns a compact 1-line delta (`[delta] +3/-14 LOC (1 file) | clean`) plus an undo ID (`besra undo <id>`). If a hunk fails to match, all files stay untouched and Besra returns a 12-line closest-match window to avoid a separate `read_file` turn.

### 3. `run_checks` — Condensed Failure Output

ANSI banners, passing lines, duplicate diagnostics, and external `node_modules/`/`vendor/` stack frames are collapsed while preserving repo `file:line` frames and assertion diffs (`raw: true` returns the full output up to 8.8 KB):

```text
# Input: 40 repeating test/error lines with ANSI codes & node_modules frames
# Output:
Error: Boom (x40)
[... 40 external frames collapsed]
```

## 5 MCP Tools (4 in `--readonly`)

| Tool | Cap | Purpose |
| :--- | :--- | :--- |
| `arch_map` | `<= 2.5 KB` (`auto`), `<= 3.0 KB` default | Repo overview `()` with Runtime Manifest, or composite `auto` card `(target)`. Supports explicit modes (`compact`, `area`, `flow`, `entity`, `reuse`, `docs`, `path`, `file`, `impact`, `handoff`) and `queries[]` batching (up to 4). |
| `batch_search` | `<= 8.8 KB` | Runs 1–20 `text`, `regex`, `glob`, `fuzzy`, or read-only `git` queries in parallel. Excludes lockfiles, minified assets, `@generated`, `pb_data/`, and `.env*` inside ripgrep (`includeGenerated: true` overrides). |
| `read_slices` | `<= 8.8 KB` | Reads symbols or `[start, end]` line ranges with session deduplication. Blocks `.env` / secret files. |
| `apply_edits` | atomic | Multi-file atomic edits (verbatim or anchored line-range), rollback, 12-line mismatch hint, inline `verify`, LOC/drift telemetry, and `besra undo <id>`. Omitted in `--readonly`. |
| `run_checks` | `<= 8.8 KB` | Runs 1–12 checks in parallel + `affectedTests: true` + `arch_check` (`scope: "changed"`). Includes a 45 s soft timeout and diagnostic condenser. |

### Lean Modes for Small Models & Short Tasks
- **`--local-llm`:** Simplifies `arch_map` to **3 explicit modes** (`auto`, `file`, `compact` — no `queries[]`) and `apply_edits` to a **single verbatim edit style** (`target` + `replacement`), with `<= 1.5 KB` cards (`~450–550` resident tokens total).
- **`--mode cli`:** Uses `besra map` / `besra check` directly from the shell with **0 MCP schema tokens**.

## Check Rules: Conservative Default vs. `--profile strict`

After dogfooding Besra on 4 real repos, noisy syntactic heuristics were moved out of the default profile so clean codebases aren't buried in false alarms:

- **Default (`--profile solo`, `scope: "changed"`):** `parse_error`, `type_duplicate`, `function_clone`, `cycle`, `loop_io` *(receiver-checked)*, `schema_drift`, `doc_drift`, `env_drift`, `client_server_boundary` *(plus PocketBase rules `pb_schema_drift`, `pb_expand_rule_risk`, `pb_loop_io` only when PocketBase is detected)*.
- **Strict / Opt-In (`--profile strict`):** `swallowed_error` *(ignores commented `catch` blocks)*, `duplicate_constant`, `broken_nav_route`, `layers`, `forbid_multi_writer_state`, `size_caps`, `broken_call` *(TS + pure-WASM Python)*, `dead_export`, `unreasoned_suppression`, `ratchet`.

## Day-0 Real-Repo Measurements

These are **local indexing and check-noise measurements**, not end-to-end LLM trajectory benchmarks:

| Repo | Measurement | Result |
| :--- | :--- | :--- |
| `devtrack-port` (725 files incl. 28.6 MB MySQL dump) | Cold `besra init` | **`1,370.1 ms`** (down from `15,341.8 ms` after skipping `INSERT` rows on SQL dumps `> 512 KB`) — 2,759 symbols, 4,705 edges, 53 entities |
| `vendor/tectum` | `arch_check --scope all` (solo) | **`4` findings** (down from `17`; `0` false `loop_io`) |
| `vendor/agy-fast` | `arch_check --scope all` (solo) | **`27` findings** (down from `136`; `providers=none`, `0` `swallowed_error`) |
| Synthetic 5,000-file polyglot stress | Cold / 1-file sync + check | `~2.0 s` cold / `~9–16 ms` 1-file sync + check (`~1.1 ms` impact, `~2.7 ms` file skeleton) |
| Packaging | `npm pack --dry-run` | `~385 KB` tarball, `0` vendored repos, `0` `.node` binaries in `node_modules` |

## Client Support Tiers

- **Tier 1 (tested MCP + rules):** Antigravity, Claude Code, Cursor, Codex.
- **Best-effort scaffolds (`besra init --client <name>`):** Windsurf, Cline, Roo, Copilot, Gemini CLI, OpenCode, Aider, Zed, Continue, Amazon Q, Junie, local. All Markdown rules merge safely inside `<!-- besra:start --> ... <!-- besra:end -->` fences.

## Known Limitations & Tradeoffs

- **Node `>= 22.18` `node:sqlite`:** Still flagged experimental on Node 22 LTS and is synchronous-only. Besra passes `--no-warnings=ExperimentalWarning` in MCP server args, though `besra.cmd` invoked directly in a Windows terminal still prints Node's warning until Node stabilizes `node:sqlite`.
- **Tree-sitter vs. LSP:** Outside TypeScript, Besra uses pure-WASM syntactic extraction (`web-tree-sitter`). It indexes 11 languages (`TS`, `JS`, `Python`, `PHP`, `Kotlin`, `Java`, `SQL`, `Go`, `Rust`, `C#`, `C/C++`) with zero external runtimes, plus 9 auto-detected DB/ORM adapters (`sql-ddl`, `prisma`, `drizzle`, `laravel`, `android-room`, `pocketbase`, `sqlalchemy-django`, `efcore`, `postgres-diff`), but it does not match full LSP precision on heavy dynamic dispatch, reflection, or DI containers.
- **Optional native tools:** Full-text search uses `ripgrep` (`rg`) when installed; `--fast-kernel` optionally loads a prebuilt Rust binary outside `node_modules` and falls back to WASM when absent.
- **Real-agent proof pending:** See [docs/BENCHMARK_PROTOCOL.md](docs/BENCHMARK_PROTOCOL.md) for the planned 4-arm evaluation across real repos and models.

## Safety Invariants

- **`.env` air-gap:** Real `.env` / `.env.local` files are never read, indexed, searched, or returned. Only `.env.example` / `.env.sample` / `.env.template` key names are tracked.
- **Metadata-only SQLite:** `storeSource` is permanently off; source bodies and full Markdown prose are never stored in SQLite.
- **No silent git mutations:** Besra never edits `.git/config` or installs git hooks unless you explicitly pass `--git-hook`.

## CLI Quick Reference

```text
besra serve [--readonly] [--local-llm] [--fast-kernel] [--profile solo|strict] [--cwd <dir>]
besra init [--cwd <dir>] [--client auto|all|<name>] [--mode mcp|cli] [--local-llm] [--profile solo|strict] [--hooks] [--git-hook]
besra map [auto|compact|area|flow|entity|reuse|docs|path|file|impact|handoff] [target] [--cwd <dir>]
besra check [--scope changed|all] [--profile solo|strict] [--fast-kernel] [--cwd <dir>]
besra decide "<summary>" [--applies A,B] [--title "..."] [--cwd <dir>]
besra handoff [--save] [--goal "..."] [--ruled-out "..."] [--next "..."] [--clear] [--cwd <dir>]
besra diff-verify [--base <ref>] [--strict] [--cwd <dir>]
besra report [--md] [--html] [--out <dir>] [--cwd <dir>]
besra audit [--profile solo|strict] [--cwd <dir>]
besra guard pre-tool [--strict] | post-edit [--file <path>] [--cwd <dir>]
besra schema diff [--cwd <dir>] [--provider <id>] [--remote-url <url>] [--remote-file <path>]
besra bench <path...> | --compare <baseline> <trial> [--json]
besra undo <undoId>
besra doctor [--cwd <dir>] [--fast-kernel]
```

## License & Credits

MIT License. Built on permissive foundations including `agy-fast`, `spannercg-local-win`, `tectum`, `web-tree-sitter`, `@repomix/tree-sitter-wasms`, `@lumis-sh/wasm-sql`, and `typescript`. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full license texts.
