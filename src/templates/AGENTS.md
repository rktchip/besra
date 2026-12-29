# Besra Rules

1. **DIRECT:** Call `mcp_besra_*` when eager (pass `cwd`; never read `mcp/besra/*.json`).
2. **ORIENT:** ONE `arch_map()` or `arch_map({ target })` (`<=4` `queries[]`; never mix with `target`/`mode`). Skip `mode:"file"` for known or `<=250L` files.
3. **READ/SEARCH:** Use batched `read_slices` (`<=250L`/slice; emits import deps); never full-read `>300L` files or `.sql` dumps. Batch `>=2` searches in `batch_search`; `type:"refactor_plan"` alone for renames (exhaustive); never shell rg/Select-String.
4. **EDIT/VERIFY:** 1–2 small hunks -> native edit; renames -> `apply_edits([{paths:[...],target,replacement,astRename:true}])`; 3+ hunks -> `apply_edits` (anchored). Verify with `run_checks({ affectedTests:true })`. Fix `parse_error`, `function_clone`, `cycle`, `loop_io`, `schema_drift`, `doc_drift`, `env_drift`, `client_server_boundary`.
5. **SAFETY:** Never read `.env`/`.env.local` or weaken `.besra.json`/`.besra/decisions.md`/suppressions.
