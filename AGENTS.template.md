# Besra Rules

1. **ORIENT:** `arch_map()` overview, `arch_map(target="X")` auto card (entity/symbol/file/path + docs + tests). Explicit modes: `compact|area|flow|entity|reuse|docs|path|file|impact|handoff` (`queries[]`<=4).
2. **READ:** `read_slices({ symbols })` or line ranges (deduped; skips generated/`.env`).
3. **EDIT:** 1–2 small hunks in 1–2 files -> native edit. 3+ hunks or 3+ files -> `apply_edits` (prefer `startLine`/`endLine` + `firstLine`/`lastLine`).
4. **VERIFY:** `run_checks({ affectedTests: true })` or linked tests + `arch_check` (`scope:"changed"`). Don't ignore `parse_error`, `function_clone`, `cycle`, `loop_io`, `schema_drift`, `doc_drift`, `env_drift`, `client_server_boundary`, `swallowed_error`, `duplicate_constant`.
5. **SAFETY:** Never read `.env`/`.env.local` (use `.env.example` from `compact`) or weaken `.besra.json`/`.besra/decisions.md`/suppressions.

## Params
- `arch_map`: `{ target?, mode?, queries?: [{mode,target}], cwd? }`
- `batch_search`: `{ queries: [{type,pattern,path?,glob?,outputMode?}], cwd? }`
- `read_slices`: `{ symbols?, lineRanges?: ["p:s-e"], force?, cwd? }`
- `apply_edits`: `{ edits: [{path, create?|hunks:[{target?|startLine,endLine,firstLine,lastLine?,replacement}]}], verify?, cwd? }`
- `run_checks`: `{ commands?, affectedTests?, archCheck?: {scope}, raw?, cwd? }`
