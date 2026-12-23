import type { BesraStore } from '../adapters/sqlite-store.js';
import type { BesraConfig } from '../core/config.js';
import type { SymbolParamSpec } from '../extractors/protocol.js';
import { queryScopedRows, type CheckFinding } from './rules-default.js';

const DEFAULT_STRICT_LAYER_RULES: Record<string, string[]> = {
  ui: ['ui', 'dto', 'core', 'service', 'api'],
  dto: ['dto', 'core'],
  schema: ['schema'],
};

/**
 * OPT-IN rules (disabled under default `solo` profile).
 * Enable individually via `.besra.json` `optionalRules` OR in one flag via `profile: "strict"`.
 */
export function runOptionalChecks(
  store: BesraStore,
  config: BesraConfig,
  changedFiles: ReadonlySet<string> | null,
  existingFindingCount: number,
): CheckFinding[] {
  const enabled = new Set(config.optionalRules);
  if (config.profile === 'strict') {
    enabled.add('layers');
    enabled.add('ratchet');
    enabled.add('forbid_multi_writer_state');
    enabled.add('broken_call');
    enabled.add('dead_export');
    enabled.add('unreasoned_suppression');
    enabled.add('swallowed_error');
    enabled.add('duplicate_constant');
    enabled.add('broken_nav_route');
  }
  if (enabled.size === 0) return [];
  const findings: CheckFinding[] = [];
  const inScope = (relPath: string): boolean => changedFiles === null || changedFiles.has(relPath);

  const effectiveLayerRules = config.layerRules ?? (config.profile === 'strict' ? DEFAULT_STRICT_LAYER_RULES : undefined);
  if (enabled.has('layers') && effectiveLayerRules) {
    const edges = store.db
      .prepare(
        `SELECT src.rel_path AS from_path, src.layer AS from_layer, dst.layer AS to_layer, e.line
         FROM edges e
         JOIN files src ON src.id = e.from_file_id
         JOIN files dst ON dst.id = e.to_file_id
         WHERE e.kind = 'imports' AND e.from_file_id != e.to_file_id`,
      )
      .all() as Array<{ from_path: string; from_layer: string; to_layer: string; line: number }>;

    for (const e of edges) {
      if (!inScope(e.from_path)) continue;
      const allowed = effectiveLayerRules[e.from_layer];
      if (!allowed || e.from_layer === e.to_layer) continue;
      if (!allowed.includes(e.to_layer)) {
        findings.push({
          rule: 'layers',
          severity: 'warn',
          file: e.from_path,
          line: e.line,
          message: `Layer "${e.from_layer}" may not import "${e.to_layer}".`,
          fix: `Allowed targets for "${e.from_layer}": ${allowed.join(', ')}`,
        });
      }
    }
  }

  if (enabled.has('forbid_multi_writer_state')) {
    const rows = store.db
      .prepare(
        `SELECT e.to_fqn AS entity, f.layer, f.rel_path, e.line
         FROM edges e JOIN files f ON f.id = e.from_file_id
         WHERE e.kind = 'mutates_entity'`,
      )
      .all() as Array<{ entity: string; layer: string; rel_path: string; line: number }>;
    const writersByEntity = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = writersByEntity.get(r.entity) ?? [];
      list.push(r);
      writersByEntity.set(r.entity, list);
    }
    for (const [ent, list] of writersByEntity) {
      const distinctLayers = [...new Set(list.map((r) => r.layer))];
      if (distinctLayers.length > 1 && list.some((r) => inScope(r.rel_path))) {
        findings.push({
          rule: 'forbid_multi_writer_state',
          severity: 'warn',
          file: list[0]!.rel_path,
          line: list[0]!.line,
          message: `Entity "${ent}" is mutated across multiple layers: ${distinctLayers.join(', ')}.`,
        });
      }
    }
  }

  if (enabled.has('size_caps')) {
    const bigFiles = store.db
      .prepare('SELECT rel_path, loc FROM files WHERE loc > 500')
      .all() as Array<{ rel_path: string; loc: number }>;
    for (const f of bigFiles) {
      if (!inScope(f.rel_path)) continue;
      findings.push({
        rule: 'size_caps',
        severity: 'warn',
        file: f.rel_path,
        line: 1,
        message: `File exceeds 500 LOC (${f.loc} LOC).`,
      });
    }
    const bigFns = store.db
      .prepare(
        `SELECT f.rel_path, s.name, s.start_line, s.loc
         FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE s.kind IN ('function','method') AND s.loc > 80`,
      )
      .all() as Array<{ rel_path: string; name: string; start_line: number; loc: number }>;
    for (const fn of bigFns) {
      if (!inScope(fn.rel_path)) continue;
      findings.push({
        rule: 'size_caps',
        severity: 'warn',
        file: fn.rel_path,
        line: fn.start_line,
        message: `Function "${fn.name}" exceeds 80 LOC (${fn.loc} LOC).`,
      });
    }
  }

  if (enabled.has('broken_call')) {
    const calls = store.db
      .prepare(
        `SELECT cf.rel_path AS caller_file, cs.callee_name, cs.callee_file_path,
                cs.positional_count, cs.keyword_names_json, cs.has_star_args, cs.has_double_star, cs.line
         FROM call_sites cs
         JOIN files cf ON cf.id = cs.file_id
         ORDER BY cf.rel_path, cs.line`,
      )
      .all() as Array<{
      caller_file: string;
      callee_name: string;
      callee_file_path: string;
      positional_count: number;
      keyword_names_json: string;
      has_star_args: number;
      has_double_star: number;
      line: number;
    }>;

    const calleeStmt = store.db.prepare(
      `SELECT s.params_json FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE f.rel_path = ? AND (s.name = ? OR s.fqn = ?) AND s.params_json IS NOT NULL
       LIMIT 2`,
    );
    const reexportStmt = store.db.prepare(
      `SELECT r.target_file_path, r.orig_name, r.is_star
       FROM reexports r JOIN files f ON f.id = r.file_id
       WHERE f.rel_path = ? AND (r.export_name = ? OR r.is_star = 1)`,
    );

    const resolveCalleeSpec = (
      filePath: string,
      fnName: string,
      depth = 0,
      seen = new Set<string>(),
    ): { file: string; name: string; paramsJson: string } | null => {
      if (depth > 3) return null;
      const key = `${filePath}#${fnName}`;
      if (seen.has(key)) return null;
      seen.add(key);
      const direct = calleeStmt.all(filePath, fnName, fnName) as Array<{ params_json: string }>;
      if (direct.length === 1) {
        return { file: filePath, name: fnName, paramsJson: direct[0]!.params_json };
      }
      if (direct.length > 1) return null;
      const rex = reexportStmt.all(filePath, fnName) as Array<{
        target_file_path: string;
        orig_name: string;
        is_star: number;
      }>;
      for (const r of rex) {
        const nextName = r.is_star ? fnName : r.orig_name;
        const found = resolveCalleeSpec(r.target_file_path, nextName, depth + 1, seen);
        if (found) return found;
      }
      return null;
    };

    const touchedCalleePaths = changedFiles !== null ? new Set<string>(changedFiles) : null;
    if (touchedCalleePaths && touchedCalleePaths.size > 0) {
      let frontier = [...touchedCalleePaths];
      for (let hop = 0; hop < 3 && frontier.length > 0; hop++) {
        const revBarrels = store.db
          .prepare(
            `SELECT DISTINCT f.rel_path FROM reexports r JOIN files f ON f.id = r.file_id
             WHERE r.target_file_path IN (${frontier.map(() => '?').join(',')})`,
          )
          .all(...frontier) as Array<{ rel_path: string }>;
        const next: string[] = [];
        for (const rb of revBarrels) {
          if (!touchedCalleePaths.has(rb.rel_path)) {
            touchedCalleePaths.add(rb.rel_path);
            next.push(rb.rel_path);
          }
        }
        frontier = next;
      }
    }

    for (const cs of calls) {
      if (cs.has_star_args || cs.has_double_star) continue;
      if (touchedCalleePaths && !inScope(cs.caller_file) && !touchedCalleePaths.has(cs.callee_file_path)) continue;

      const resolved = resolveCalleeSpec(cs.callee_file_path, cs.callee_name);
      if (!resolved) continue;
      if (changedFiles !== null && !inScope(cs.caller_file) && !inScope(cs.callee_file_path) && !inScope(resolved.file)) {
        continue;
      }

      let spec: SymbolParamSpec;
      let kwargs: string[];
      try {
        spec = JSON.parse(resolved.paramsJson) as SymbolParamSpec;
        kwargs = JSON.parse(cs.keyword_names_json) as string[];
      } catch {
        continue;
      }

      if (!spec.hasKwargs && kwargs.length > 0) {
        const badKw = kwargs.find((kw) => !spec.params.includes(kw));
        if (badKw) {
          findings.push({
            rule: 'broken_call',
            severity: 'error',
            file: cs.caller_file,
            line: cs.line,
            message: `Invalid keyword argument "${badKw}" in call to "${cs.callee_name}" (${cs.callee_file_path}).`,
            fix: `Valid params: (${spec.params.join(', ')})`,
          });
          continue;
        }
      }

      const totalArgs = cs.positional_count + kwargs.length;
      if (spec.maxArgs !== null && totalArgs > spec.maxArgs) {
        findings.push({
          rule: 'broken_call',
          severity: 'error',
          file: cs.caller_file,
          line: cs.line,
          message: `Too many arguments for "${cs.callee_name}": got ${totalArgs}, expected at most ${spec.maxArgs}.`,
          fix: `Signature params: (${spec.params.join(', ')})`,
        });
        continue;
      }

      const missing: string[] = [];
      for (let i = cs.positional_count; i < spec.minArgs; i++) {
        const pname = spec.params[i];
        if (pname && !kwargs.includes(pname)) missing.push(pname);
      }
      if (missing.length > 0) {
        findings.push({
          rule: 'broken_call',
          severity: 'error',
          file: cs.caller_file,
          line: cs.line,
          message: `Missing required argument(s) ${missing.map((m) => `"${m}"`).join(', ')} in call to "${cs.callee_name}".`,
          fix: `Signature params: (${spec.params.join(', ')})`,
        });
      }
    }
  }

  if (enabled.has('dead_export')) {
    const expRows = store.db
      .prepare(
        `SELECT f.id AS file_id, f.rel_path, s.name, s.kind, s.start_line
         FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE s.is_exported = 1
           AND s.kind IN ('function', 'class')
           AND f.layer NOT IN ('test', 'api', 'doc', 'schema')
           AND lower(f.rel_path) NOT LIKE '%index.%'
           AND lower(f.rel_path) NOT LIKE '%main.%'
           AND lower(f.rel_path) NOT LIKE '%__init__.py'
           AND lower(f.rel_path) NOT LIKE 'bin/%'
           AND lower(f.rel_path) NOT LIKE '%/cli/%'
           AND lower(f.rel_path) NOT LIKE '%controller%'
           AND lower(f.rel_path) NOT LIKE '%service%'
         ORDER BY f.rel_path, s.start_line`,
      )
      .all() as Array<{ file_id: number; rel_path: string; name: string; kind: string; start_line: number }>;

    const starBarrelsStmt = store.db.prepare(
      `SELECT r.file_id, f.rel_path FROM reexports r JOIN files f ON f.id = r.file_id
       WHERE r.target_file_path = ? AND r.is_star = 1`,
    );
    const directRefStmt = store.db.prepare(
      `SELECT e.from_file_id FROM edges e
       WHERE e.to_file_id = ? AND e.from_file_id != ? AND e.kind IN ('imports', 'calls')`,
    );
    const namedReexpRefStmt = store.db.prepare(
      `SELECT 1 FROM reexports r
       WHERE r.target_file_path = ? AND r.is_star = 0 AND r.orig_name = ?
         AND EXISTS (
           SELECT 1 FROM edges e WHERE e.to_file_id = r.file_id AND e.from_file_id != r.file_id AND e.kind IN ('imports', 'calls')
         )
       LIMIT 1`,
    );
    const callSiteStmt = store.db.prepare(
      `SELECT 1 FROM call_sites WHERE callee_file_path = ? AND callee_name = ? LIMIT 1`,
    );

    for (const row of expRows) {
      if (!inScope(row.rel_path)) continue;
      if (callSiteStmt.get(row.rel_path, row.name)) continue;
      if (namedReexpRefStmt.get(row.rel_path, row.name)) continue;
      const starBarrels = starBarrelsStmt.all(row.rel_path) as Array<{ file_id: number; rel_path: string }>;
      const starBarrelIds = new Set(starBarrels.map((b) => Number(b.file_id)));
      const usedViaStarBarrel = starBarrels.some((b) => Boolean(callSiteStmt.get(b.rel_path, row.name)));
      if (usedViaStarBarrel) continue;
      const directRefs = directRefStmt.all(Number(row.file_id), Number(row.file_id)) as Array<{ from_file_id: number }>;
      if (directRefs.some((ref) => !starBarrelIds.has(Number(ref.from_file_id)))) continue;
      findings.push({
        rule: 'dead_export',
        severity: 'warn',
        file: row.rel_path,
        line: row.start_line,
        message: `Exported ${row.kind} "${row.name}" has no internal importers or callers.`,
        fix: `Remove unused export or unexport "${row.name}" in ${row.rel_path}:${row.start_line}.`,
      });
    }
  }

  if (enabled.has('unreasoned_suppression')) {
    const supRows =
      changedFiles !== null
        ? changedFiles.size === 0
          ? []
          : (store.db
              .prepare(
                `SELECT f.rel_path, h.line, h.snippet
                 FROM hygiene_issues h JOIN files f ON f.id = h.file_id
                 WHERE h.kind = 'unreasoned_suppression' AND f.rel_path IN (${[...changedFiles].map(() => '?').join(',')})
                 ORDER BY f.rel_path, h.line`,
              )
              .all(...changedFiles) as Array<{ rel_path: string; line: number; snippet: string }>)
        : (store.db
            .prepare(
              `SELECT f.rel_path, h.line, h.snippet
               FROM hygiene_issues h JOIN files f ON f.id = h.file_id
               WHERE h.kind = 'unreasoned_suppression'
               ORDER BY f.rel_path, h.line`,
            )
            .all() as Array<{ rel_path: string; line: number; snippet: string }>);
    for (const s of supRows) {
      findings.push({
        rule: 'unreasoned_suppression',
        severity: 'warn',
        file: s.rel_path,
        line: s.line,
        message: `Suppression lacks rationale: ${s.snippet}`,
        fix: 'Add `-- <reason>` or `because <reason>` after the directive.',
      });
    }
  }

  if (enabled.has('swallowed_error')) {
    const hygieneRows = queryScopedRows<{ rel_path: string; line: number; snippet: string }>(
      store,
      `SELECT f.rel_path, h.line, h.snippet FROM hygiene_issues h JOIN files f ON f.id = h.file_id WHERE h.kind = 'swallowed_error' ORDER BY f.rel_path, h.line`,
      (ph) => `SELECT f.rel_path, h.line, h.snippet FROM hygiene_issues h JOIN files f ON f.id = h.file_id WHERE h.kind = 'swallowed_error' AND f.rel_path IN (${ph}) ORDER BY f.rel_path, h.line`,
      changedFiles,
    );
    for (const h of hygieneRows) {
      findings.push({
        rule: 'swallowed_error',
        severity: 'warn',
        file: h.rel_path,
        line: h.line,
        message: `Silent error swallowing: ${h.snippet}`,
        fix: 'Handle, log, or rethrow error (or add an explanatory comment / // besra-ignore).',
      });
    }
  }

  if (enabled.has('duplicate_constant')) {
    const driftedConsts =
      changedFiles !== null
        ? changedFiles.size === 0
          ? []
          : (store.db
              .prepare(
                `SELECT name FROM symbols
                 WHERE kind = 'constant' AND const_value IS NOT NULL
                   AND name IN (
                     SELECT s2.name FROM symbols s2 JOIN files f2 ON f2.id = s2.file_id
                     WHERE s2.kind = 'constant' AND s2.const_value IS NOT NULL
                       AND f2.rel_path IN (${[...changedFiles].map(() => '?').join(',')})
                   )
                 GROUP BY name HAVING COUNT(DISTINCT const_value) > 1`,
              )
              .all(...changedFiles) as Array<{ name: string }>)
        : (store.db
            .prepare(
              `SELECT name FROM symbols
               WHERE kind = 'constant' AND const_value IS NOT NULL
               GROUP BY name HAVING COUNT(DISTINCT const_value) > 1`,
            )
            .all() as Array<{ name: string }>);
    if (driftedConsts.length > 0) {
      const constStmt = store.db.prepare(
        `SELECT f.rel_path, s.start_line, s.const_value
         FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE s.kind = 'constant' AND s.name = ? AND s.const_value IS NOT NULL
         ORDER BY f.rel_path, s.start_line`,
      );
      for (const dc of driftedConsts) {
        const occs = constStmt.all(dc.name) as Array<{ rel_path: string; start_line: number; const_value: string }>;
        if (occs.length < 2 || !occs.some((o) => inScope(o.rel_path))) continue;
        const base = occs[0]!;
        const dup = occs.find((o) => o.const_value !== base.const_value);
        if (dup) {
          findings.push({
            rule: 'duplicate_constant',
            severity: 'warn',
            file: dup.rel_path,
            line: dup.start_line,
            message: `Constant "${dc.name}" drifted: ${dup.const_value} vs ${base.const_value} in ${base.rel_path}:${base.start_line}.`,
            fix: `Centralize "${dc.name}" in a shared config/constants module.`,
          });
        }
      }
    }
  }

  if (enabled.has('broken_nav_route')) {
    const navExposed = store
      .stmt("SELECT DISTINCT to_fqn FROM edges WHERE kind = 'exposes_route' AND to_fqn NOT LIKE '%://%'")
      .all() as Array<{ to_fqn: string }>;
    if (navExposed.length > 0) {
      const exposedPatterns = navExposed.map((r) => {
        const base = r.to_fqn.split('?')[0]!;
        return new RegExp(`^${base.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+')}(?:\\?.*)?$`);
      });
      const navCalls = queryScopedRows<{ rel_path: string; line: number; to_fqn: string }>(
        store,
        `SELECT f.rel_path, e.line, e.to_fqn FROM edges e JOIN files f ON f.id = e.from_file_id WHERE e.kind = 'consumes_route' AND f.lang = 'kotlin'`,
        (ph) => `SELECT f.rel_path, e.line, e.to_fqn FROM edges e JOIN files f ON f.id = e.from_file_id WHERE e.kind = 'consumes_route' AND f.lang = 'kotlin' AND f.rel_path IN (${ph})`,
        changedFiles,
      );
      for (const nc of navCalls) {
        if (nc.to_fqn.includes('$')) continue;
        if (!exposedPatterns.some((re) => re.test(nc.to_fqn))) {
          findings.push({
            rule: 'broken_nav_route',
            severity: 'error',
            file: nc.rel_path,
            line: nc.line,
            message: `Compose navigate("${nc.to_fqn}") matches no registered composable("...") route.`,
            fix: `Register composable("${nc.to_fqn}") or fix route name.`,
          });
        }
      }
    }
  }

  if (enabled.has('ratchet') && config.ratchetMaxFindings !== undefined) {
    const total = existingFindingCount + findings.length;
    if (total > config.ratchetMaxFindings) {
      findings.push({
        rule: 'ratchet',
        severity: 'error',
        file: '.besra.json',
        line: 1,
        message: `Finding count ${total} exceeds ratchet ceiling ${config.ratchetMaxFindings}.`,
      });
    }
  }

  return findings;
}
