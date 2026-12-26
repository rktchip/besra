```text
╔════════════════════════════════════════════════════════════════════════════╗
║   ░░░░▒▒▒▒▓▓▓▓████  LOCAL-FIRST AI ENGINEERING TOOLKIT  ████▓▓▓▓▒▒▒▒░░░░   ║
╠════════════════════════════════════════════════════════════════════════════╣
║                                                                            ║
║                █████    ██████░   ████    █████     ████                   ║
║                ██  ██░  ██████░  ██████░  ██  ██░  ██  ██░                 ║
║                ██  ██░  ██       ██       ██  ██░  ██  ██░                 ║
║                ▓▓▓▓▓    ▓▓       ▓▓       ▓▓  ▓▓░  ▓▓  ▓▓░                 ║
║                ▓▓▓▓▓    ▓▓▓▓▓     ▓▓▓▓    ▓▓▓▓▓    ▓▓▓▓▓▓░                 ║
║                ▓▓  ▓▓░  ▓▓▓▓▓       ▓▓▓░  ▓▓▓▓▓    ▓▓▓▓▓▓░                 ║
║                ▒▒  ▒▒░  ▒▒           ▒▒░  ▒▒ ▒     ▒▒  ▒▒░                 ║
║                ▒▒  ▒▒░  ▒▒       ▒▒  ▒▒░  ▒▒  ▒    ▒▒  ▒▒░                 ║
║                ▒▒▒▒▒    ▒▒▒▒▒▒░   ▒▒▒▒    ▒▒   ▒░  ▒▒  ▒▒░                 ║
║                ░░░░░    ░░░░░░    ░░░░    ░░   ░   ░░  ░░                  ║
║                                                                            ║
║       « LOCAL-FIRST MCP ARCHITECTURE, EDITING & ANTI-DRIFT ENGINE »        ║
║  ▓▓▓  Zero Docker  ·  Zero Cloud  ·  Zero Daemons  ·  Pure WASM Core  ▓▓▓  ║
║                                                                            ║
╠════════════════════════════════════════════════════════════════════════════╣
║  RELEASE     : BESRA v0.2.5  (MIT License)                                 ║
║  MAINTAINER  : rktchip  //  https://github.com/rktchip/besra               ║
║  TYPE        : Unified Local MCP Server + Architecture & Anti-Drift CLI    ║
║  PLATFORMS   : Windows 11  ·  macOS  ·  Linux   (Node >= 22.18 LTS)        ║
║  RUNTIME     : Pure-JS + WASM Core (0 native builds; optional Rust accel)  ║
║  MCP SURFACE : 5 Tools (4 Read-Only) · 861 Resident Tok (<=580 local-llm)  ║
║  LANGUAGES   : 11 Core + Vue/Svelte/OpenAPI/GraphQL/Gradle/Hilt/TF/Compose ║
║  PROVIDERS   : 9 Auto-Detected DB/ORM Adapters (Silent on Non-DB Repos)    ║
║  STATUS      : 93/93 Tests Green · Empty Stderr · Agent Bench Pending      ║
║  STORAGE     : Metadata-Only node:sqlite (WAL+FTS5) · storeSource OFF      ║
╚════════════════════════════════════════════════════════════════════════════╝
```

[Briefing](#briefing) · [The Fusion](#fusion) · [Install](#install) · [Real Outputs](#outputs) · [5 MCP Tools](#tools) · [Languages & DBs](#languages) · [Checks & Safety](#safety) · [Benchmarks](#benchmarks) · [CLI & Clients](#cli) · [Credits](#credits)

<a id="briefing"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [01] // THE BRIEFING                                                      ║
║         Built for solo developers shipping complex repos with AI           ║
╚════════════════════════════════════════════════════════════════════════════╝
```

Building real web, backend, CLI, or Android apps across multiple AI assistants (**Antigravity, Claude Code, Cursor, Codex, local 7B–14B models**) hits the same four bottlenecks:

1. **Tokens IN Bloat:** Agents default to broad repo greps and full-reads of large files, lockfiles, and minified bundles.
2. **Tokens OUT Waste:** Multi-file refactors echo large verbatim `oldText` blocks, and noisy test failures dump ANSI banners and external `node_modules/` stack frames.
3. **Silent Code Drift:** Across cold sessions and rotating models, agents forget architectural decisions, duplicate helpers, break cross-stack DTOs, or weaken configs.
4. **Setup Friction:** Cloud code-graph MCPs miss live uncommitted edits; local stacks often require Docker, Python venvs, watcher daemons, or heavy tool schemas.

**Besra** is one local-first binary backed by built-in `node:sqlite` and pure-WASM grammars — no Docker, no cloud account, no background daemon, and no native npm build step.

<a id="fusion"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [02] // THE FUSION                                                        ║
║         Four complementary disciplines in one 5-tool MCP surface           ║
╚════════════════════════════════════════════════════════════════════════════╝
```

| Pillar | Heritage | What It Gives You |
| :--- | :--- | :--- |
| **Batched Execution Speed** | `agy-fast` | Parallel `batch_search`, deduped `read_slices`, atomic multi-file `apply_edits` with rollback + `besra undo`, parallel `run_checks` with failure condenser and 45 s soft timeout |
| **Zero-Daemon Code Graph** | Besra Kernel & SQLite | Built-in `node:sqlite` (WAL + FTS5) + pure-WASM `web-tree-sitter`, lazy uncommitted-edit sync, SQL dump fast-path (`> 512 KB`), optional Besra Rust kernel release asset (`--fast-kernel`) |
| **Deterministic Anti-Drift** | `tectum` | Changed-file `arch_check`, `--profile strict`, cross-file `broken_call` (TS + pure-WASM Python), anti-tamper guards, tree-SHA check stamps, and `--mode cli` (`0` schema tokens) |
| **Knowledge & Continuity** | Built-in | Zero-LLM Markdown/ADR/decision memory (`.besra/decisions.md`), `extracted` vs `inferred` edge confidence, modularity reports (`GRAPH_REPORT.md`/`graph.html`), multi-repo federation, and `< 800 B` handoff cards |

```text
┌────────────────────────────────────────────────────────────────────────────┐
│       YOUR AI AGENT  (Antigravity · Claude · Cursor · Codex · Local)       │
└────────────────────────────────────────────────────────────────────────────┘
                                     │
                        stdio MCP (5 tools, 861 tok)
                       or CLI (--mode cli, 0 tok)
                                     ▼
╔════════════════════════════════════════════════════════════════════════════╗
║         BESRA ENGINE  ·  Node >= 22.18  ·  0 Daemons  ·  0 Docker          ║
╠════════════════════════════════════════════════════════════════════════════╣
║  ┌────────────┐   ┌────────────────┐   ┌──────────────┐   ┌────────────┐   ║
║  │  arch_map  │   │  batch_search  │   │ read_slices  │   │apply_edits │   ║
║  │  auto+10   │   │  1-20 queries  │   │ symbol/range │   │ +undo/delta│   ║
║  └─────┬──────┘   └───────┬────────┘   └──────┬───────┘   └─────┬──────┘   ║
║        │                  │                   │                 │          ║
║        └──────────────────┴─────────┬─────────┴─────────────────┘          ║
║                                     ▼                                      ║
║  ┌─────────────────────────────────────────────────────────────────────┐   ║
║  │    node:sqlite (WAL + FTS5, metadata-only, lazy uncommitted sync)   │   ║
║  │    + 11 pure-WASM langs  + 9 entity providers  + docs/ADR memory    │   ║
║  │    + SQL dump fast-path (>512KB)  + multi-repo federation           │   ║
║  └──────────────────────────────────┬──────────────────────────────────┘   ║
║                                     ▼                                      ║
║  ┌─────────────────────────────────────────────────────────────────────┐   ║
║  │    run_checks  ·  failure condenser  ·  45s soft timeout            │   ║
║  │    + arch_check (changed)  ·  tree-SHA stamp  ·  affectedTests      │   ║
║  └─────────────────────────────────────────────────────────────────────┘   ║
╚════════════════════════════════════════════════════════════════════════════╝
```

<a id="install"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [03] // INSTALLATION                                                      ║
║         One-line installers for Windows 11, macOS, Linux & npm             ║
╚════════════════════════════════════════════════════════════════════════════╝
```

Requires **Node.js >= 22.18 LTS** (`node:sqlite` built-in). Optional: `ripgrep` (`rg`) for faster search.

### Windows 11 — PowerShell (One-Liner)

```powershell
irm https://raw.githubusercontent.com/rktchip/besra/master/install.ps1 | iex
```

### Windows 11 — Command Prompt / CMD (One-Liner)

```cmd
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/rktchip/besra/master/install.ps1 | iex"
```

### macOS / Linux (One-Liner)

```bash
curl -fsSL https://raw.githubusercontent.com/rktchip/besra/master/install.sh | bash
```

### npm / Local Source & Private Repo Note

```bash
# Self-contained npm package (~392 KB, zero vendored submodules)
npm i -g besra
npx besra init
```

- If the GitHub repo is **private**, unauthenticated `raw.githubusercontent.com` returns `404` — run the local script instead (`powershell -NoProfile -ExecutionPolicy Bypass -File C:\Src\Besra\install.ps1`).
- `install.ps1` clones to `%LOCALAPPDATA%\besra\app` (separate from DBs/undo in `%LOCALAPPDATA%\besra`), skips rebuilds when already at the latest SHA, uses `npm.cmd`/`besra.cmd` for restricted ExecutionPolicy, and saves your selected agents to `%LOCALAPPDATA%\besra\config.json` so `besra.cmd init` respects your choice.

### Per-Repo Setup & Upgrading

```powershell
besra.cmd init                          # warm index + write rules for your chosen agents
besra.cmd init --profile strict --hooks # opt-in stricter rules + guard hooks
besra.cmd doctor                        # verify SQLite WAL+FTS5, WASM & timings
besra.cmd upgrade                       # pull latest, sync submodules & rebuild if changed
```

<a id="outputs"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [04] // SHOW, DON'T TELL                                                  ║
║         What your AI agent actually receives                               ║
╚════════════════════════════════════════════════════════════════════════════╝
```

### `arch_map(target="Deal")` — One Composite Card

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

## Why / Docs
- [extracted] .besra/decisions.md:7-10 — "Store deal amounts in integer cents (amount_cents) across all layers."
- [extracted] docs/workflows/deals.md:6-9 — "Canonical deal pipeline transitions and cross-stack DTO contract."

## Linked Tests
- ts/tests/deals.test.ts
```

### `apply_edits` — Anchored Line-Range Edit

```json
{
  "edits": [{
    "path": "src/services/deal.ts",
    "hunks": [{
      "startLine": 42, "endLine": 55,
      "firstLine": "export function formatAmount(", "lastLine": "}",
      "replacement": "export function formatAmount(cents: number): string {\n  return `$${(cents / 100).toFixed(2)}`;\n}"
    }]
  }],
  "verify": "npm test"
}
```

Returns `[delta] +3/-14 LOC (1 file) | clean` plus an undo ID (`besra undo <id>`). On mismatch, files remain untouched and Besra returns a 12-line closest-match window.

### `run_checks` — Condensed Failure Example

```text
# Input: 40 repeating ANSI-colored error lines with node_modules/ stack frames
Error: Boom (x40)
[... 40 external frames collapsed]
```

<a id="tools"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [05] // THE 5-TOOL MCP SURFACE                                            ║
║         4 tools in --readonly · lean modes for small models                ║
╚════════════════════════════════════════════════════════════════════════════╝
```

| Tool | Cap | Purpose |
| :--- | :--- | :--- |
| `arch_map` | `<= 2.5 KB` (`auto`), `<= 3.0 KB` default | Overview `()` with Runtime Manifest, or composite `auto` card `(target)`. Modes: `auto`, `compact`, `area`, `flow`, `entity`, `reuse`, `docs`, `path`, `file`, `impact`, `handoff` (+ `queries[]` up to 4). |
| `batch_search` | `<= 8.8 KB` | 1–20 parallel `text`, `regex`, `glob`, `fuzzy`, or read-only `git` queries. Excludes lockfiles, minified assets, `@generated`, `pb_data/`, and `.env*` inside ripgrep. |
| `read_slices` | `<= 8.8 KB` | Symbol or `[start, end]` line-range reads with session deduplication. Blocks `.env` / secret files. |
| `apply_edits` | atomic | Multi-file atomic edits (verbatim or anchored), rollback, 12-line mismatch hint, inline `verify`, `[delta]` LOC/drift telemetry, and `besra undo <id>`. Omitted in `--readonly`. |
| `run_checks` | `<= 8.8 KB` | 1–12 parallel checks + `affectedTests: true` + `arch_check` (`scope: "changed"`). Includes 45 s soft timeout and failure condenser (`raw: true` bypasses). |

- **`--local-llm`:** Simplifies `arch_map` to **3 explicit modes** (`auto`, `file`, `compact`, no `queries[]`) and `apply_edits` to a **single verbatim format** (`target` + `replacement`) for 7B–14B models (`<= 1.5 KB` cards).
- **`--mode cli`:** Shell-only workflow (`besra map`, `besra check`) with **0 MCP schema tokens**.

<a id="languages"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [06] // POLYGLOT EXTRACTORS & PROVIDERS                                   ║
║         Pure-WASM core — zero external language runtimes                   ║
╚════════════════════════════════════════════════════════════════════════════╝
```

- **11 Core Languages:** `TypeScript`, `JavaScript`, `Python`, `PHP`, `Kotlin`, `Java`, `SQL`, `Go`, `Rust`, `C#`, `C / C++`.
- **Seams & Knowledge:** `Vue` & `Svelte` SFCs, Android Gradle/Hilt/Koin/Manifest/Compose Nav, Web `"use client"`/`"use server"` + `.env.example`, `OpenAPI`/`GraphQL`, `Terraform`/`Docker Compose`, Markdown docs/ADRs/decisions.
- **9 Auto-Detected Entity Providers (silent on non-DB repos):** `sql-ddl` *(strips `INSERT`/`REPLACE`/`COPY` rows on dumps `> 512 KB`)*, `prisma`, `drizzle` *(content-checked)*, `laravel`, `android-room`, `pocketbase` *(3-tier local + `pb_hooks`)*, `sqlalchemy-django`, `efcore`, `postgres-diff`.

### Parsing stack versions

The WASM parsing stack is version-stamped as **wasm kernel `0.1.0`** — recorded in each index's `kernel_signature` meta as `w:wasm@0.1.0`. When any parsing module below is updated, bump this number: the next `besra sync`/`init` detects the kernel-signature change and recommends `besra init --force` to rebuild (it will not rebuild silently).

| Module | Version | Role |
| :--- | :--- | :--- |
| `web-tree-sitter` | 0.27.3 | Pure-WASM tree-sitter runtime |
| `@repomix/tree-sitter-wasms` | 0.1.19 | Prebuilt WASM grammars (php, kotlin, java, python, go, rust, c_sharp, c, cpp) |
| `@lumis-sh/wasm-sql` | 0.26.8 | SQL WASM grammar |
| tree-sitter ABI window | 13–15 | Grammar ABI compatibility gate (`wasm-loader.ts`) |
| `besra-kernel` (optional Rust accel) | 0.2.1 (ABI 2) | Native AST kernel — signature `r:besra-kernel@0.2.1` |

<a id="safety"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [07] // CHECKS & SAFETY INVARIANTS                                        ║
║         Conservative defaults · opt-in strict guardrails                   ║
╚════════════════════════════════════════════════════════════════════════════╝
```

| Tier | Rules |
| :--- | :--- |
| **Default (`--profile solo`, `changed`)** | `parse_error`, `type_duplicate`, `function_clone`, `cycle`, `loop_io` *(receiver-checked)*, `schema_drift`, `doc_drift`, `env_drift`, `client_server_boundary` *(+ auto-gated PocketBase rules)* |
| **Strict (`--profile strict`)** | `swallowed_error` *(ignores commented `catch`)*, `duplicate_constant`, `broken_nav_route`, `layers`, `forbid_multi_writer_state`, `size_caps`, `broken_call` *(TS + Python)*, `dead_export`, `unreasoned_suppression`, `ratchet` |

- **`.env` Air-Gap:** Real `.env` / `.env.local` files are never read, indexed, searched, or returned. Only `.env.example` / `.env.sample` / `.env.template` key names are tracked.
- **Metadata-Only SQLite:** `storeSource` is permanently off; no source bodies or full prose in SQLite.
- **Zero Silent Git Mutations:** Never edits `.git/config` or installs hooks unless you pass `--git-hook`.
- **Known Tradeoffs:** `node:sqlite` is experimental and synchronous on Node 22 LTS (silenced automatically in `besra.cmd` and MCP `stdio`); syntactic Tree-sitter extraction is faster and zero-setup but less precise than full LSPs on heavy dynamic dispatch or DI.

<a id="benchmarks"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [08] // REAL-REPO MEASUREMENTS                                            ║
║         Day-0 dogfooding & local stress tests (honest status)              ║
╚════════════════════════════════════════════════════════════════════════════╝
```

> End-to-end multi-model LLM token-savings benchmarks are **not yet run**. See [docs/BENCHMARK_PROTOCOL.md](docs/BENCHMARK_PROTOCOL.md) for the 10-task, 4-arm evaluation protocol.

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ REPO / TEST                           │ MEASURED RESULT                    │
├────────────────────────────────────────────────────────────────────────────┤
│ devtrack-port (725f, 28.6MB SQL dump) │ 1,370.1 ms cold (was 15,341.8 ms)  │
│ devtrack-port (2nd warm besra init)   │ 76.4 ms (0 changed, 0 deleted)     │
│ vendor/tectum (arch_check --all)      │ 4 findings (was 17; 0 false loop)  │
│ vendor/agy-fast (arch_check --all)    │ 27 findings (was 136; 0 swallow)   │
│ Besra self (arch_check --all)         │ 21 findings (was 51; 0 swallow)    │
│ 5,000-file synthetic polyglot stress  │ ~2.0s cold / ~9-16ms 1-file sync   │
│ Resident overhead (default, 5 tools)  │ 861 tok (443 sch + 370 md + 48 sn) │
│ npm pack / node_modules .node         │ ~392 KB (91 files) / 0 binaries    │
│ Full test suite (Gates 0-10)          │ 93/93 PASS (empty MCP stderr)      │
└────────────────────────────────────────────────────────────────────────────┘
```

<a id="cli"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [09] // CLI & CLIENT SUPPORT                                              ║
║         15 commands · Tier 1 tested + best-effort scaffolds                ║
╚════════════════════════════════════════════════════════════════════════════╝
```

- **Tier 1 (tested MCP + rules):** Antigravity, Claude Code, Cursor, Codex.
- **Best-effort scaffolds (`besra init --client <name>`):** Windsurf, Cline, Roo, Copilot, Gemini CLI, OpenCode, Aider, Zed, Continue, Amazon Q, Junie, local.
- **Installer Sync:** `install.ps1` saves your checked agents to `%LOCALAPPDATA%\besra\config.json`, which `besra.cmd init` honors automatically.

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
besra uninstall [--cwd <dir>] [--purge-data] [--force-delete]
besra schema diff [--cwd <dir>] [--provider <id>] [--remote-url <url>] [--remote-file <path>]
besra bench <path...> | --compare <baseline> <trial> [--json]
besra undo <undoId>
besra upgrade [--force]
besra doctor [--cwd <dir>] [--fast-kernel]
```

<a id="credits"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [10] // CREDITS, LICENSE & EOF                                            ║
╠════════════════════════════════════════════════════════════════════════════╣
║  Permissive MIT / Apache-2.0 / Unlicense stack (THIRD_PARTY_NOTICES.md):   ║
║                                                                            ║
║    * agy-fast            (MIT)        Batched tool speed & MCP server      ║
║    * besra-kernel        (MIT)        Native Rust AST + signal kernel     ║
║    * codegraph/spannercg (MIT)        Adapted SQLite & AST walker base     ║
║    * tectum              (MIT)        Anti-drift checks & CLI discipline   ║
║    * web-tree-sitter     (MIT)        Pure-WASM polyglot parsing runtime   ║
║    * @repomix/tree-sitter-wasms       Prebuilt WASM grammar bundle         ║
║    * @lumis-sh/wasm-sql  (MIT)        ABI 15 SQL WASM grammar              ║
║    * typescript          (Apache-2.0) Compiler API extractor & build       ║
╠════════════════════════════════════════════════════════════════════════════╣
║      ░▒▓█  STAY LOCAL · STAY FAST · ZERO DRIFT · KEEP SHIPPING  █▓▒░       ║
║    [ EOF // BESRA v0.2.5 // LICENSE: MIT // github.com/rktchip/besra ]     ║
╚════════════════════════════════════════════════════════════════════════════╝
```
