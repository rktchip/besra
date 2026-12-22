```text
╔════════════════════════════════════════════════════════════════════════════╗
║      ░░░░▒▒▒▒▓▓▓▓████  RELEASED FOR SOLO DEVELOPERS  ████▓▓▓▓▒▒▒▒░░░░      ║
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
║    ▓▓▓  Zero Docker  ·  Zero Cloud  ·  Zero Daemons  ·  Zero Bloat  ▓▓▓    ║
║                                                                            ║
╠════════════════════════════════════════════════════════════════════════════╣
║  RELEASE     : BESRA v0.1.0  (Open-Source / MIT)                           ║
║  SUPPLIER    : rktchip  //  https://github.com/rktchip/besra               ║
║  TYPE        : Unified Local MCP Server + Architecture & Anti-Drift CLI    ║
║  PLATFORMS   : Windows 11  ·  macOS  ·  Linux   (Node >= 22.18 LTS)        ║
║  FOOTPRINT   : 0 Native Bins · 0 Docker · 0 Cloud · 0 Background Daemons   ║
║  MCP SURFACE : 5 Tools (4 Read-Only) · 873 Resident Tok (411 --local-llm)  ║
║  LANGUAGES   : 11 Core + Vue/Svelte/OpenAPI/GraphQL/Gradle/Hilt/TF/Compose ║
║  PROVIDERS   : 9 Auto-Detected DB/ORM Adapters (Silent on Non-DB Repos)    ║
║  CLIENTS     : 16 AI Coding Assistants (10 Global Installer + Repo)        ║
║  PACK SIZE   : ~385 KB Tarball  ·  92/92 Tests Green  ·  Empty Stderr      ║
║  STORAGE     : Metadata-Only node:sqlite (WAL+FTS5) · storeSource OFF      ║
╚════════════════════════════════════════════════════════════════════════════╝
```

[Briefing](#briefing) · [The Fusion](#fusion) · [Install](#install) · [5 MCP Tools](#tools) · [Languages & DBs](#languages) · [Anti-Drift](#antidrift) · [Solo-Dev Superpowers](#superpowers) · [Benchmarks](#benchmarks) · [CLI](#cli) · [Greets](#greets)

<a id="briefing"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [01] // THE BRIEFING                                                      ║
║         Why this exists when you build big apps solo with AI               ║
╚════════════════════════════════════════════════════════════════════════════╝
```

If you are a **solo developer** shipping real web, backend, CLI, or Android apps across multiple AI subscriptions (**Antigravity, Claude Code, Cursor, Codex, local 7B–14B models**), you keep hitting the same four walls:

1. **Tokens IN Bloat:** Frontier agents are RL-trained to grep the whole repo and full-read 800-line files, lockfiles, and minified bundles—burning context before writing a single line of code.
2. **Tokens OUT Waste:** Refactoring 4 files forces agents to echo giant verbatim `oldText` blocks, and one noisy test failure dumps megabytes of ANSI banners, passing lines, and `node_modules/` frames.
3. **Silent Code Drift:** Across cold sessions and rotating models, agents forget architectural decisions, duplicate helpers, swallow errors, leak `"use client"` / `.env` assumptions, break cross-stack DTOs, or weaken configs to make checks pass.
4. **Setup & Runtime Tax:** Cloud code-graph MCPs miss live uncommitted edits; local stacks often demand Docker, Python venvs, background file-watcher daemons, C++ build tools, or 30 bloated MCP tool schemas that crowd out your actual prompt.

**Besra** is the single local-first binary that kills all four problems at once—with **zero daemons, zero Docker, zero cloud accounts, and zero native compilation.**

<a id="fusion"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [02] // THE FUSION                                                        ║
║         Four proven disciplines fused into one lean local engine           ║
╚════════════════════════════════════════════════════════════════════════════╝
```

Instead of chaining four separate MCP servers (and paying 4x the resident schema tokens, 4x the indexers, and 4x the breakage on Windows), Besra combines the best ideas from four worlds into **one 5-tool MCP surface**:

| Pillar | Heritage | What It Gives You in Besra |
| :--- | :--- | :--- |
| **Batched Execution Speed** | `agy-fast` | Parallel `batch_search`, deduped `read_slices`, atomic multi-file `apply_edits` with rollback + `besra undo`, parallel `run_checks` with `-94%` diagnostic condenser and 45 s soft timeout |
| **Zero-Daemon Code Graph** | `spannercg-local-win` | Built-in `node:sqlite` (WAL + FTS5) + pure-WASM `web-tree-sitter`, `< 10 ms` lazy uncommitted-edit sync on 5,000-file repos, optional prebuilt Rust fast kernel (`--fast-kernel`) |
| **Deterministic Anti-Drift** | `tectum` | Changed-file `arch_check`, `--profile strict`, cross-file `broken_call` (TS + pure-WASM Python), anti-tamper guards, cryptographic tree-SHA check stamps, and `--mode cli` (`0` schema tokens) |
| **Knowledge & Continuity** | Built-in | Zero-LLM Markdown/ADR/decision memory (`.besra/decisions.md`), `extracted` vs `inferred` edge confidence, modularity clustering + offline `GRAPH_REPORT.md`/`graph.html`, multi-repo federation, and `< 800 B` handoff cards |

```text
┌────────────────────────────────────────────────────────────────────────────┐
│       YOUR AI AGENT  (Antigravity · Claude · Cursor · Codex · Local)       │
└────────────────────────────────────────────────────────────────────────────┘
                                     │
                        stdio MCP (5 tools, 873 tok)
                       or CLI (--mode cli, 0 tok)
                                     ▼
╔════════════════════════════════════════════════════════════════════════════╗
║         BESRA ENGINE  ·  Node >= 22.18  ·  0 Daemons  ·  0 Docker          ║
╠════════════════════════════════════════════════════════════════════════════╣
║  ┌────────────┐   ┌────────────────┐   ┌──────────────┐   ┌────────────┐   ║
║  │  arch_map  │   │  batch_search  │   │ read_slices  │   │apply_edits │   ║
║  │  11 modes  │   │  1-20 queries  │   │ symbol/range │   │ +undo/delta│   ║
║  └─────┬──────┘   └───────┬────────┘   └──────┬───────┘   └─────┬──────┘   ║
║        │                  │                   │                 │          ║
║        └──────────────────┴─────────┬─────────┴─────────────────┘          ║
║                                     ▼                                      ║
║  ┌─────────────────────────────────────────────────────────────────────┐   ║
║  │    node:sqlite (WAL + FTS5, metadata-only, <10ms lazy sync)         │   ║
║  │    + 11 pure-WASM langs  + 9 entity providers  + docs/ADR memory    │   ║
║  │    + Web/Android/Infra seams  + multi-repo workspace federation     │   ║
║  └──────────────────────────────────┬──────────────────────────────────┘   ║
║                                     ▼                                      ║
║  ┌─────────────────────────────────────────────────────────────────────┐   ║
║  │    run_checks  ·  -94% error condenser  ·  45s soft timeout         │   ║
║  │    + arch_check (changed)  ·  tree-SHA stamp  ·  affectedTests      │   ║
║  └─────────────────────────────────────────────────────────────────────┘   ║
╚════════════════════════════════════════════════════════════════════════════╝
```

<a id="install"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [03] // INSTALLATION                                                      ║
║         One-liner setup — zero Docker, zero compiler, zero daemons         ║
╚════════════════════════════════════════════════════════════════════════════╝
```

### Windows 11 (PowerShell — `ExecutionPolicy` safe via `npm.cmd` / `besra.cmd`)

```powershell
irm https://raw.githubusercontent.com/rktchip/besra/master/install.ps1 | iex
```

What the installer handles automatically:
- Checks `git`, `Node >= 22.18.0`, `npm.cmd`, and optional `ripgrep` (`rg`).
- Clones cleanly to **`%LOCALAPPDATA%\besra\app`** (separate from indexes/undo in `%LOCALAPPDATA%\besra`) with `--recurse-submodules`, and recovers detached `HEAD` back to `master`.
- **Incremental re-runs:** skips `npm.cmd ci + build + link` completely when already at the latest SHA (override with `-ForceRebuild`).
- **Interactive checkbox menu** across **10 global AI agents** showing `(installed)`, `(detected)`, and `(not detected - selectable)` — uncheck any box to remove it, or uncheck all to uninstall cleanly.
- Silences Node 22's `node:sqlite` warning automatically (`--no-warnings=ExperimentalWarning`) and verifies everything with `besra doctor`.
- Prints the last 15 log lines **only** if a step fails, plus a boxed summary and tailored `NEXT` checklist.

```powershell
# Common flags:
#   -Agents antigravity,claude,cursor,codex   (or "all" / "none")
#   -ReadOnly        Register 4-tool read-only server (omits apply_edits)
#   -LocalLlm        Ultra-compact schemas (411 resident tokens)
#   -FastKernel      Opt-in prebuilt Rust kernel (SHA-256 verified, outside node_modules)
#   -Profile strict  Default strict checks for -RepoPath init
#   -Mode cli        Skip global MCP wiring (0-token CLI workflow)
#   -Hooks           Wire opt-in PreToolUse/PostToolUse hooks for -RepoPath
#   -RepoPath <dir>  Run besra init inside <dir> after install
#   -ForceRebuild    Rebuild even when already at latest SHA
#   -Uninstall       Clean all 10 global agents, npm link, and app dir
#   -PurgeData       With -Uninstall, also remove cached DBs/undo patches
```

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/rktchip/besra/master/install.sh | bash
```

Supports `--repo-url`, `--install-dir`, `--ref`, `--agents` / `--client`, `--readonly`, `--local-llm`, `--profile solo|strict`, `--mode mcp|cli`, `--hooks`, `--repo-path`, `--force-rebuild`, `--skip-mcp`, `--uninstall`, and `--purge-data`.

### Per-Repo Quickstart

```bash
besra init                                # auto-detect stack, DBs & clients, warm index
besra init --profile strict --hooks       # enable strict rules + anti-grep/tamper hooks
besra init --client claude --mode cli     # 0 MCP schema tokens CLI workflow
besra doctor                              # validate SQLite WAL+FTS5, WASM & timings
```

> On Windows PowerShell with `Restricted` or `AllSigned` ExecutionPolicy, run `besra.cmd` instead of `besra`.

<a id="tools"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [04] // THE 5-TOOL MCP SURFACE                                            ║
║         Four tools in --readonly · hard byte caps · empty stderr           ║
╚════════════════════════════════════════════════════════════════════════════╝
```

| Tool | Cap | Purpose |
| :--- | :--- | :--- |
| `arch_map` | `<= 2.5 KB` (`auto`), `<= 3.0 KB` default | Repo overview `()` with **Runtime Manifest** (versions, scripts, `.env.example` keys) or composite `auto` card `(target)`. **11 modes:** `auto`, `compact`, `area`, `flow`, `entity`, `reuse`, `docs`, `path`, `file`, `impact`, `handoff`. Supports `queries[]` batching (up to 4 views in 1 turn). |
| `batch_search` | `<= 8.8 KB` | Runs 1–20 `text`, `regex`, `glob`, `fuzzy`, or read-only `git` queries in parallel. Pushes lockfile, minified, `@generated`, `pb_data/`, and `.env*` exclusions directly into ripgrep (`includeGenerated: true` overrides). |
| `read_slices` | `<= 8.8 KB` | Reads symbols or exact `[start, end]` line ranges with session deduplication (no re-sending unchanged slices twice). Blocks `.env` / secret files. |
| `apply_edits` | atomic | Multi-file atomic edits (verbatim OR anchored `startLine`/`endLine` + `firstLine`/`lastLine` to cut output tokens) with instant rollback, **12-line closest-match hint** on mismatch, inline `verify`, `[delta] +N/-M LOC` churn & drift telemetry, tamper guard, and `besra undo <id>`. Omitted in `--readonly`. |
| `run_checks` | `<= 8.8 KB` | Runs 1–12 checks in parallel + optional `affectedTests: true` + `arch_check` (`scope: "changed"` default). **45 s soft timeout** protects prompt caches; **diagnostic condenser** shrinks noisy failures by **`-94%`** while keeping repo `file:line` frames and assertion diffs (`raw: true` bypasses). |

Cards (`area`, `flow`, `entity`, `auto`) automatically attach **`## Why / Docs`** (active decisions/ADRs ranked `extracted` before `inferred`, `deprecated` hidden) and **`## Linked Tests`** (matching callers & test files) so agents stop guessing.

<a id="languages"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [05] // POLYGLOT EXTRACTORS & ENTITY PROVIDERS                            ║
║         100% pure-WASM parsing — zero language runtimes required           ║
╚════════════════════════════════════════════════════════════════════════════╝
```

### 11 Core Languages (No `python3`, `go`, `cargo`, `dotnet`, or `clang` Subprocesses)

`TypeScript` · `JavaScript` · `Python` · `PHP` · `Kotlin` · `Java` · `SQL` · `Go` · `Rust` · `C#` · `C / C++`

### Full-Stack, Mobile, API & Infra Seams
- **Frontend SFCs:** `Vue` & `Svelte` components, script imports, props/emits.
- **Android Wiring:** Gradle multi-module dependency cycles (`:app`, `:core:*`, `:feature:*`), Hilt/Koin DI bindings (`@Provides`/`@Binds`/`@Inject`), `AndroidManifest.xml`, and Compose Navigation route checks.
- **Web Boundaries:** Next.js / React `"use client"` vs `"use server"` leaks, `.env.example` / `.env.sample` / `.env.template` key tracking (never reading real `.env` files).
- **API & Infra Specs:** `OpenAPI` / `Swagger`, `GraphQL` (`.graphql`/`.gql`), `Terraform / HCL`, `Docker Compose`.
- **Zero-LLM Knowledge Layer:** `README.md`, `ARCHITECTURE.md`, `docs/**/*.md`, `adr/**/*.md`, `workflows/**/*.md`, and `.besra/decisions.md` (heading + 1-line summary metadata only — never full prose dumps).

### 9 Auto-Detected Entity Providers (Zero Overhead on Non-DB Repos)

| Provider | Detection & Extraction |
| :--- | :--- |
| `sql-ddl` | `CREATE TABLE`, FKs, nullability, indexes via pure-WASM SQL grammar |
| `prisma` | `schema.prisma` models, enums, relations |
| `drizzle` | Drizzle ORM table definitions & FK references |
| `laravel` | Eloquent models, relationships (`hasMany`/`belongsTo`), FK direction & dedup |
| `android-room` | `@Entity`, `@ForeignKey`, Room annotations & DTO links |
| `pocketbase` | 3-tier local resolution: read-only `pb_data/data.db` (`_collections`), `pb_schema.json`, `pb_migrations/*.js` + `pb_hooks/*.pb.js` + auto-gated PB rules |
| `sqlalchemy-django` | Pure-AST SQLAlchemy & Django models, FKs & relationships |
| `efcore` | Pure-AST EF Core `DbContext`, `DbSet<T>`, `[ForeignKey]` & navigation props |
| `postgres-diff` | Opt-in read-only live Postgres comparison via `besra schema diff` |

> On non-database repositories, Besra silently omits entity counts, redirects `arch_map(mode="entity")` to `area`/`flow`, and skips `schema_drift` with zero noise.

<a id="antidrift"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [06] // ANTI-DRIFT ENGINE & SAFETY                                        ║
║         Catch drift fast · protect secrets & configs mechanically          ║
╚════════════════════════════════════════════════════════════════════════════╝
```

### Deterministic Check Rules

| Tier | Rules |
| :--- | :--- |
| **Default (`scope: "changed"`)** | `parse_error`, `type_duplicate`, `function_clone`, `cycle`, `swallowed_error`, `duplicate_constant`, `loop_io`, `schema_drift`, `doc_drift`, `client_server_boundary`, `env_drift`, `broken_nav_route` |
| **PocketBase (Auto-Gated)** | `pb_schema_drift`, `pb_expand_rule_risk`, `pb_loop_io` *(zero overhead when PocketBase is absent)* |
| **Strict / Opt-In (`--profile strict`)** | `layers`, `forbid_multi_writer_state`, `size_caps`, `broken_call` *(TS + pure-WASM Python, incl. `this.`/`self.`)*, `dead_export`, `unreasoned_suppression`, `ratchet` |

### Locked-In Safety Invariants
- **`.env` Air-Gap:** Real `.env`, `.env.local`, and `.env.*` secret files are never read, indexed, searched, or returned. Only `.env.example` / `.env.sample` / `.env.template` key names are tracked.
- **Metadata-Only SQLite:** `storeSource` is permanently **OFF** — source bodies and full Markdown paragraphs are never copied into SQLite.
- **Zero Native Binaries in `node_modules`:** Pure-WASM grammars + Node's built-in `node:sqlite`. The optional Rust kernel (`--fast-kernel`) lives strictly outside `node_modules` and falls back silently to WASM if unavailable.
- **Anti-Tamper & Check Stamps:** `apply_edits` and opt-in `besra guard` hooks block weakening `.besra.json`, deleting `.besra/decisions.md`, or silently reading `.env`/blind large files. External **tree-SHA stamps** (`git write-tree` + dirty file mtimes) verify checks actually passed for `besra diff-verify --strict` and opt-in `--git-hook`.
- **Zero Silent Git Mutations:** Besra never modifies `.git/config` or installs git hooks unless you explicitly pass `--git-hook`.

<a id="superpowers"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [07] // SOLO-DEV SUPERPOWERS                                              ║
║         Multi-agent, multi-repo, local LLMs & zero-cost continuity         ║
╚════════════════════════════════════════════════════════════════════════════╝
```

- **16 AI Coding Clients:** Fenced `<!-- besra:start --> ... <!-- besra:end -->` merges preserve your own rules verbatim.
  - **10 Global Installer Targets** (`install.ps1`; 9 POSIX on `install.sh`): `antigravity`, `claude`, `cursor`, `codex`, `windsurf`, `gemini-cli`, `opencode`, `continue`, `kiro`, `cline`.
  - **Additional Repo-Scoped Clients** (`besra init --client <name>`): `roo`, `copilot`, `aider`, `zed`, `amazonq`, `junie`, `local`.
- **Cross-Subscription Handoff Card (`besra handoff`):** Hit a rate limit in Claude Code and pick up in Antigravity or Codex without burning 20,000+ tokens re-explaining state. A compact `< 800 B` `.besra/handoff.md` (goal, ruled-out dead ends, next step) injects automatically on `SessionStart`.
- **Local 7B–14B LLM Mode (`--local-llm`):** Trims resident schemas + rules down to **411 tokens** and caps responses for small context windows.
- **Zero-Schema CLI Mode (`--mode cli`):** Literal **0** MCP schema tokens for ultra-lean 1–2 turn sessions.
- **Local Multi-Repo Workspace (`besra.workspace.json`):** Federates sibling local repos (e.g., `../api`, `../web`, `../android`) for cross-repo entity lookups and live uncommitted `schema_drift` checks (`~10 ms`).
- **Decision Memory (`besra decide`):** One-command recording into git-tracked `.besra/decisions.md` with `applies_to` links surfaced automatically in future `## Why / Docs` cards and protected by `doc_drift`.
- **Visual Reports & Transcript Telemetry:** `besra report --md --html` generates offline `GRAPH_REPORT.md` (communities, modularity `Q`, god-nodes/chokepoints) + interactive `graph.html`. `besra bench` measures real tokens, speed, and **tool-adoption %** from Antigravity and Claude Code JSONL transcripts.

<a id="benchmarks"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [08] // VERIFIED LOCAL BENCHMARKS                                         ║
║         Windows 11 · Node 22 LTS · Measured gate & stress outputs          ║
╚════════════════════════════════════════════════════════════════════════════╝
```

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ METRIC                                │ MEASURED VALUE                     │
├────────────────────────────────────────────────────────────────────────────┤
│ Resident overhead (default, 5 tools)  │ 873 tok (443 sch + 382 md + 48 sn) │
│ Resident overhead (--local-llm)       │ 411 tok (293 tok schemas)          │
│ Resident overhead (--mode cli)        │ 0 MCP schema tokens                │
│ 5,000-file cold index (polyglot)      │ ~1.8 - 2.1 s                       │
│ 5,000-file 1-file sync + arch_check   │ ~9.3 ms   (target: < 100 ms)       │
│ 5,000-file warm compact / file / imp  │ ~15 ms / 2.7 ms / 1.1 ms           │
│ 3-repo workspace sync + drift         │ ~10.2 ms                           │
│ run_checks failure condenser          │ -94% bytes (noisy multi-KB logs)   │
│ npm pack tarball / node_modules .node │ ~385 KB (90 files) / 0 binaries    │
│ Full test suite (Gates 0-10)          │ 92/92 PASS  (36 suites, ~6.6 s)    │
│ MCP stdio stderr                      │ empty (0 warnings)                 │
└────────────────────────────────────────────────────────────────────────────┘
```

*These numbers are from Besra's automated local gate & 5,000-file synthetic stress suite on Windows 11, not a third-party published multi-arm agent leaderboard. Run `besra bench` on your own session transcripts to compare before/after.*

<a id="cli"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [09] // CLI REFERENCE                                                     ║
║         Every command mirrors bin/besra.ts                                 ║
╚════════════════════════════════════════════════════════════════════════════╝
```

```text
besra serve [--readonly] [--local-llm] [--fast-kernel] [--profile solo|strict] [--cwd <dir>]
besra init [--cwd <dir>] [--client auto|all|<16 clients>] [--mode mcp|cli] [--local-llm]
           [--profile solo|strict] [--hooks] [--hooks-strict] [--git-hook] [--readonly] [--fast-kernel] [--force]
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

<a id="greets"></a>

```text
╔════════════════════════════════════════════════════════════════════════════╗
║  [10] // GREETS, CREDITS & EOF                                             ║
╠════════════════════════════════════════════════════════════════════════════╣
║  Permissive MIT / Apache-2.0 / Unlicense stack (THIRD_PARTY_NOTICES.md):   ║
║                                                                            ║
║    * agy-fast            (MIT)        Batched tool speed & MCP server      ║
║    * spannercg-local-win (MIT)        SQLite WAL+FTS5 & PS1 installer base ║
║    * tectum              (MIT)        Anti-drift checks & CLI discipline   ║
║    * web-tree-sitter     (MIT)        Pure-WASM polyglot parsing runtime   ║
║    * @repomix/tree-sitter-wasms       Prebuilt WASM grammar bundle         ║
║    * @lumis-sh/wasm-sql  (MIT)        ABI 15 SQL WASM grammar              ║
║    * typescript          (Apache-2.0) Compiler API extractor & build       ║
║                                                                            ║
║  Concept-only nod: NVlabs/nanolize (anti-bloat ideas; no copied code).     ║
╠════════════════════════════════════════════════════════════════════════════╣
║      ░▒▓█  STAY LOCAL · STAY FAST · ZERO DRIFT · KEEP SHIPPING  █▓▒░       ║
║    [ EOF // BESRA v0.1.0 // LICENSE: MIT // github.com/rktchip/besra ]     ║
╚════════════════════════════════════════════════════════════════════════════╝
```
