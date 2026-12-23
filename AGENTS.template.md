# Besra Rules

1. **DIRECT:** Call `mcp_besra_*` when eager (else `call_mcp_tool` `ServerName:"besra"` via `## Params` — **never** read `mcp/besra/*.json`).
2. **ORIENT:** ONE `arch_map()` or `arch_map({ target })` (schema, diff, consumers, docs, tests). Batch views in `queries[]` (<=4); never 2 `arch_map` calls/turn. Modes: `auto|compact|file|impact|area|flow|entity|docs|path|handoff`.
3. **READ/SEARCH:** Unknown/`>300L` files: `arch_map({ mode:"file", target })` first, then ranged `read_file` (`<=250L`) or `read_slices({ symbols })`. **Never** full-read `>300L` files or `.sql` dumps. Batch `>=2` searches in ONE `batch_search` (no shell `Get-ChildItem`/`Select-String`).
4. **EDIT/VERIFY:** 1–2 small hunks -> native edit; 3+ hunks/files -> `apply_edits` (`startLine`/`endLine` + `firstLine`/`lastLine`). Run `run_checks({ affectedTests:true })` + `arch_check` (`scope:"changed"`). Fix `parse_error`, `function_clone`, `cycle`, `loop_io`, `schema_drift`, `doc_drift`, `env_drift`, `client_server_boundary`.
5. **SAFETY:** Never read `.env`/`.env.local` or weaken `.besra.json`/`.besra/decisions.md`/suppressions.

## Params
- `arch_map`: `{ target?, mode?, queries?: [{mode,target}], cwd? }`
- `batch_search`: `{ queries: [{type,pattern,path?,glob?,outputMode?}], cwd? }`
- `read_slices`: `{ symbols?, lineRanges?: ["p:s-e"], cwd? }`
- `apply_edits`: `{ edits: [{path, create?|hunks:[{target?|startLine,endLine,firstLine,lastLine?,replacement}]}], verify?, cwd? }`
- `run_checks`: `{ commands?, affectedTests?, archCheck?: {scope}, raw?, cwd? }`
