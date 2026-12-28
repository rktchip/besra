# Besra Rules

1. **DIRECT:** Call `mcp_besra_*` when eager (pass `cwd`; **never** read `mcp/besra/*.json`).
2. **ORIENT:** ONE `arch_map()` or `arch_map({ target })` (schema, diff, consumers, docs, tests). Modes: `auto|compact|file|impact|docs`. Batch in `queries[]` (<=4); never 2 `arch_map` calls/turn.
3. **READ/SEARCH:** Unknown/`>300L` files: `arch_map({ mode:"file", paths:[...] })` (<=8 files in 1 call), then parallel ranged `read_file` (`<=250L`). **Never** full-read `>300L` files or `.sql` dumps. Batch `>=2` searches in ONE `batch_search`; use `type:"refactor_plan"` for symbol renames.
4. **EDIT/VERIFY:** 1–2 small hunks -> native edit; renames -> `apply_edits([{paths:[...],target,replacement,replaceAll:true,wholeWord:true,excludePattern?}])`; 3+ hunks -> `apply_edits` (anchored). Run `run_checks({ affectedTests:true })` + `arch_check` (`scope:"changed"`). Fix `parse_error`, `function_clone`, `cycle`, `loop_io`, `schema_drift`, `doc_drift`, `env_drift`, `client_server_boundary`.
5. **SAFETY:** Never read `.env`/`.env.local` or weaken `.besra.json`/`.besra/decisions.md`/suppressions.

## Params
- `arch_map`: `{ target?, mode?, paths?: string[], queries?: [{mode,target,paths?}], cwd? }`
- `batch_search`: `{ queries: [{type:"text"|"regex"|"glob"|"git",pattern,path?,glob?,outputMode?}], cwd? }`
- `apply_edits`: `{ edits: [{path, create?|hunks:[{target?|startLine,endLine,firstLine,lastLine?,replacement}]}], verify?, cwd? }`
- `run_checks`: `{ commands?, affectedTests?, archCheck?: {scope}, raw?, cwd? }`
