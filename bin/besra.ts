#!/usr/bin/env node
// Silence Node 22's experimental SQLite warning before dynamically importing node:sqlite.
const _origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
  if (msg.includes('SQLite is an experimental feature')) return;
  return (_origEmitWarning as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BesraClient, BesraInitMode } from '../src/cli/init.js';
import type { BesraProfile } from '../src/core/config.js';
import type { ArchMapMode } from '../src/tools/arch-map.js';

function getFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  const eq = args.find((a) => a.startsWith(`${flag}=`));
  return eq ? eq.slice(flag.length + 1) : undefined;
}

function printHelp(version: string): void {
  process.stdout.write(
    [
      `besra v${version} — Unified local MCP & architecture engine`,
      '',
      'Usage:',
      '  besra serve [--readonly] [--local-llm] [--fast-kernel] [--no-native-binary] [--profile solo|strict] [--cwd <dir>]',
      '  besra init [--cwd <dir>] [--client auto|all|<16 clients>] [--mode mcp|cli] [--local-llm] [--profile solo|strict] [--hooks] [--hooks-strict] [--git-hook] [--readonly] [--fast-kernel] [--no-native-binary] [--force]',
      '  besra sync [--force] [--fast-kernel] [--no-native-binary] [--cwd <dir>]',
      '  besra map [auto|compact|area|flow|entity|reuse|docs|path|file|impact|handoff] [target] [--cwd <dir>]',
      '  besra check [--scope changed|all] [--profile solo|strict] [--fast-kernel] [--cwd <dir>]',
      '  besra decide "<summary>" [--applies A,B] [--title "..."] [--cwd <dir>]',
      '  besra handoff [--save] [--goal "..."] [--ruled-out "..."] [--next "..."] [--clear] [--cwd <dir>]',
      '  besra diff-verify [--base <ref>] [--strict] [--cwd <dir>]',
      '  besra report [--md] [--html] [--out <dir>] [--cwd <dir>]',
      '  besra audit [--profile solo|strict] [--cwd <dir>]',
      '  besra guard pre-tool [--strict] | post-edit [--file <path>] [--cwd <dir>]',
      '  besra schema diff [--cwd <dir>] [--provider <id>] [--remote-url <url>] [--remote-file <path>]',
      '  besra bench <path...> | --compare <baseline> <trial> [--json]',
      '  besra undo <undoId>',
      '  besra install [flags...]',
      '  besra uninstall [--purge-data] [--force-delete]',
      '  besra upgrade [--force]',
      '  besra session-start [--format antigravity|claude]',
      '  besra doctor [--cwd <dir>] [--fast-kernel] [--prune|--prune-dry-run]',
      '',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  // Ultra-fast paths for latency-sensitive CLI commands: import ONLY the modules needed.
  const fastCmd = process.argv[2];
  if (fastCmd === 'session-start') {
    const rawFmt = getFlagValue(process.argv.slice(3), '--format');
    const format = rawFmt === 'claude' ? 'claude' : rawFmt === 'antigravity' ? 'antigravity' : undefined;
    const { runSessionStartHook } = await import('../src/cli/session-start.js');
    await runSessionStartHook({ format });
    return;
  }
  if (fastCmd === 'map') {
    const args = process.argv.slice(2);
    const mode = (args[1] && !args[1].startsWith('-') ? args[1] : 'compact') as ArchMapMode;
    const target = args[2] && !args[2].startsWith('-') ? args[2] : undefined;
    const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
    const noNativeBinary = args.includes('--no-native-binary');
    const fastKernel = noNativeBinary ? false : args.includes('--fast-kernel') ? true : undefined;
    const [{ resolveEffectiveFastKernel }, { runArchMapTool }, { closeAllStores }] = await Promise.all([
      import('../src/core/config.js'),
      import('../src/tools/arch-map.js'),
      import('../src/adapters/sqlite-store.js'),
    ]);
    try {
      const resolvedFast = resolveEffectiveFastKernel(fastKernel, cwd, process.env);
      const res = await runArchMapTool({ mode, target, cwd }, { fastKernel: resolvedFast });
      process.stdout.write(`${res.text}\n`);
      if (res.isError) process.exitCode = 1;
    } finally {
      closeAllStores();
    }
    return;
  }
  if (fastCmd === 'check') {
    const args = process.argv.slice(2);
    const rawScope = getFlagValue(args, '--scope');
    const scope = rawScope === 'all' ? 'all' : 'changed';
    const rawProfile = getFlagValue(args, '--profile');
    const profile: BesraProfile | undefined = rawProfile === 'strict' ? 'strict' : rawProfile === 'solo' ? 'solo' : undefined;
    const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
    const noNativeBinary = args.includes('--no-native-binary');
    const fastKernel = noNativeBinary ? false : args.includes('--fast-kernel') ? true : undefined;
    const [{ resolveEffectiveFastKernel }, { runBasicArchCheck }, { closeAllStores }] = await Promise.all([
      import('../src/core/config.js'),
      import('../src/tools/run-checks.js'),
      import('../src/adapters/sqlite-store.js'),
    ]);
    try {
      const resolvedFast = resolveEffectiveFastKernel(fastKernel, cwd, process.env);
      const res = await runBasicArchCheck(cwd, scope, undefined, resolvedFast, profile);
      process.stdout.write(`${res.text}\n`);
      if (!res.ok) process.exitCode = 1;
    } finally {
      closeAllStores();
    }
    return;
  }

  const [
    { closeAllStores, openRepoStore },
    { runBesraBench },
    { clearBesraHandoff, runBesraDecide, saveBesraHandoff },
    { runDiffVerify },
    { runBesraDoctor },
    { evaluatePreToolGuard, runPostEditGuard },
    { runBesraInit, syncGlobalAgentConfigs, ALL_CLIENT_NAMES },
    { formatUninstallReport, runBesraUninstall },
    { runBesraReport },
    { runBesraSchemaDiff },
    { resolveEffectiveFastKernel },
    { ensureRepoSynced },
    { BESRA_VERSION, startBesraStdioServer },
    { queryCommunitiesAndGodNodes },
    { undoPatch },
    { runArchMapTool },
    { runBasicArchCheck },
    { isDbLockedError, listDbLockHolders, resolveDbLockInteractive },
    { getBesraDataDir, getRepoDbPath },
  ] = await Promise.all([
    import('../src/adapters/sqlite-store.js'),
    import('../src/cli/bench.js'),
    import('../src/cli/decide.js'),
    import('../src/cli/diff-verify.js'),
    import('../src/cli/doctor.js'),
    import('../src/cli/guard.js'),
    import('../src/cli/init.js'),
    import('../src/cli/uninstall.js'),
    import('../src/cli/report.js'),
    import('../src/cli/schema-diff.js'),
    import('../src/core/config.js'),
    import('../src/core/sync.js'),
    import('../src/mcp/server.js'),
    import('../src/store/communities.js'),
    import('../src/tools/apply-edits.js'),
    import('../src/tools/arch-map.js'),
    import('../src/tools/run-checks.js'),
    import('../src/cli/db-lock.js'),
    import('../src/core/paths.js'),
  ]);
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '-h' || cmd === '--help') {
    printHelp(BESRA_VERSION);
    return;
  }

  const createTtyProgressWriter = () => {
    const isTty = Boolean(process.stdout.isTTY);
    const barW = 24;
    let parseLineActive = false;
    let printedHeader = false;
    let clustered = false;
    let linkClosed = false;
    let comClosed = false;
    let storeClosed = false;
    const barFor = (pct: number): string => {
      const fill = Math.round((barW * pct) / 100);
      return '#'.repeat(fill) + '-'.repeat(barW - fill);
    };
    // Clear the full bar-line width so a shorter "done" line never leaves a
    // fragment of the previous in-place update (e.g. a trailing filename).
    const CLEAR_W = 100;
    const doneLine = (text: string): string => {
      const prefix = '|  * ';
      const pad = Math.max(0, CLEAR_W - prefix.length - text.length);
      return `\r${prefix}${text}${' '.repeat(pad)}\n`;
    };
    const ensureHeader = (): void => {
      if (!printedHeader) {
        process.stdout.write(`T  Building codebase knowledge\n|\n`);
        printedHeader = true;
      }
    };
    return (ev: { phase: string; current?: number; total?: number; label?: string }): void => {
      if (!isTty) return;
      if (ev.phase === 'scan') {
        ensureHeader();
        if (typeof ev.current === 'number') {
          process.stdout.write(doneLine(`Scanning files - ${ev.current.toLocaleString()} found`));
        } else {
          process.stdout.write(`|  . Scanning files...`);
        }
        return;
      }
      if (ev.phase === 'parse' && typeof ev.current === 'number' && typeof ev.total === 'number' && ev.total > 0) {
        ensureHeader();
        parseLineActive = true;
        const pct = Math.min(100, Math.round((ev.current * 100) / ev.total));
        const fill = Math.round((barW * pct) / 100);
        const bar = '#'.repeat(fill) + '-'.repeat(barW - fill);
        const icon = pct >= 100 ? '*' : '+';
        const short = ev.label ? ` ${ev.label.slice(-26)}` : '';
        process.stdout.write(`\r|  ${icon} Parsing code  [${bar}] ${String(pct).padStart(3)}% (${ev.current}/${ev.total})${short}   `);
        if (ev.current >= ev.total) {
          process.stdout.write(doneLine(`Parsing code - ${ev.total.toLocaleString()} files done`));
          parseLineActive = false;
        }
        return;
      }
      if (ev.phase === 'store') {
        ensureHeader();
        if (typeof ev.current === 'number' && typeof ev.total === 'number' && ev.total > 0) {
          const pct = Math.min(100, Math.round((ev.current * 100) / ev.total));
          process.stdout.write(`\r|  . Writing index  [${barFor(pct)}] ${String(pct).padStart(3)}% (${ev.current}/${ev.total})   `);
          if (ev.current >= ev.total && !storeClosed) {
            storeClosed = true;
            process.stdout.write(doneLine(`Writing index - ${ev.total.toLocaleString()} files`));
          }
          return;
        }
        if (parseLineActive) {
          process.stdout.write('\n');
          parseLineActive = false;
        }
        process.stdout.write(`|  . Writing index...`);
        return;
      }
      if (ev.phase === 'link') {
        ensureHeader();
        if (typeof ev.current === 'number' && typeof ev.total === 'number' && ev.total > 0) {
          const pct = Math.min(100, Math.round((ev.current * 100) / ev.total));
          process.stdout.write(`\r|  . Connecting symbol references  [${barFor(pct)}] ${String(pct).padStart(3)}% (${ev.current}/${ev.total})   `);
          if (ev.current >= ev.total && !linkClosed) {
            linkClosed = true;
            process.stdout.write(doneLine(`Connecting symbol references - ${ev.total.toLocaleString()} edges`));
          }
          return;
        }
        if (parseLineActive) {
          process.stdout.write('\n');
          parseLineActive = false;
        }
        process.stdout.write(`|  . Connecting symbol references...`);
        return;
      }
      if (ev.phase === 'communities') {
        ensureHeader();
        if (!clustered) {
          clustered = true;
          if (!linkClosed) {
            process.stdout.write(doneLine('Connecting symbol references - done'));
            linkClosed = true;
          }
        }
        if (typeof ev.current === 'number' && typeof ev.total === 'number' && ev.total > 0) {
          const pct = Math.min(100, Math.round((ev.current * 100) / ev.total));
          process.stdout.write(`\r|  . Clustering subsystems  [${barFor(pct)}] ${String(pct).padStart(3)}% (${ev.current}/${ev.total})   `);
          if (ev.current >= ev.total && !comClosed) {
            comClosed = true;
            process.stdout.write(doneLine('Clustering subsystems - done'));
          }
          return;
        }
        process.stdout.write(`\r|  . Clustering subsystems...`);
        return;
      }
      if (ev.phase === 'done') {
        if (clustered && !comClosed) {
          process.stdout.write(doneLine('Clustering subsystems - done'));
          comClosed = true;
        }
        if (printedHeader) {
          process.stdout.write(`|\n`);
        }
      }
    };
  };

  try {
    if (cmd === 'serve') {
      const readOnly = args.includes('--readonly');
      const localLlm = args.includes('--local-llm');
      const noNativeBinary = args.includes('--no-native-binary');
      const fastKernel = noNativeBinary ? false : args.includes('--fast-kernel') ? true : undefined;
      const allowNativeBinary = noNativeBinary ? false : undefined;
      const rawProfile = getFlagValue(args, '--profile');
      const profile: BesraProfile | undefined = rawProfile === 'strict' ? 'strict' : rawProfile === 'solo' ? 'solo' : undefined;
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      startBesraStdioServer({ readOnly, localLlm, fastKernel, allowNativeBinary, profile, defaultCwd: cwd });
      return;
    }

    if (cmd === 'init') {
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const force = args.includes('--force');
      const readOnly = args.includes('--readonly');
      const noNativeBinary = args.includes('--no-native-binary');
      const fastKernel = noNativeBinary ? false : args.includes('--fast-kernel') ? true : undefined;
      const allowNativeBinary = noNativeBinary ? false : undefined;
      const rawMode = getFlagValue(args, '--mode') as BesraInitMode | undefined;
      const mode: BesraInitMode = rawMode === 'cli' ? 'cli' : 'mcp';
      const rawProfile = getFlagValue(args, '--profile') as BesraProfile | undefined;
      const profile: BesraProfile = rawProfile === 'strict' ? 'strict' : 'solo';
      const rawClient = getFlagValue(args, '--client') as BesraClient | undefined;
      if (rawClient && !ALL_CLIENT_NAMES.includes(rawClient)) {
        process.stderr.write(`Invalid --client "${rawClient}". Expected one of: ${ALL_CLIENT_NAMES.join(', ')}\n`);
        process.exitCode = 1;
        return;
      }

      // init --force is a cold full redo: start from a fresh DB so the rebuild is
      // pure-insert (fast) instead of delete+reinsert into a possibly-bloated
      // existing DB — the per-file cascading deletes over 25 indexes made a 342k-edge
      // rebuild crawl (~20x slower than a fresh insert). Best-effort: if another
      // process holds the DB, the sync proceeds with it (lock detection covers that).
      if (force) {
        const dbPath = getRepoDbPath(path.resolve(cwd));
        let dbLocked = false;
        for (const suffix of ['', '-wal', '-shm']) {
          try { fs.unlinkSync(dbPath + suffix); } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') dbLocked = true;
          }
        }
        if (dbLocked) {
          process.stderr.write('  (besra: index DB is held by another session — reusing the existing index, so this rebuild does a slow delete+re-insert. Close other besra/MCP sessions and re-run init --force for a fast fresh rebuild.)\n');
        }
      }
      const initOpts = {
        force,
        client: rawClient,
        mode,
        profile,
        hooks: args.includes('--hooks'),
        hooksStrict: args.includes('--hooks-strict'),
        gitHook: args.includes('--git-hook'),
        localLlm: args.includes('--local-llm'),
        readOnly,
        fastKernel,
        allowNativeBinary,
        onProgress: createTtyProgressWriter(),
      };
      // If another process holds the index DB (write lock), surface the holders and
      // let the user force-kill / retry / abort instead of dying on SQLITE_BUSY.
      let res: Awaited<ReturnType<typeof runBesraInit>> | undefined;
      for (;;) {
        try {
          res = await runBesraInit(cwd, initOpts);
          break;
        } catch (e) {
          if (!isDbLockedError(e)) throw e;
          const dbPath = getRepoDbPath(path.resolve(cwd));
          const decision = await resolveDbLockInteractive(dbPath, listDbLockHolders(dbPath));
          if (decision === 'abort') {
            process.stderr.write('Aborted.\n');
            process.exitCode = 1;
            return;
          }
          // 'proceed' -> loop and re-run init.
        }
      }
      if (!res) return; // unreachable: loop exits via break (res set) or return (abort)
      const statsLine =
        res.strategy === 'cold'
          ? `Indexed ${res.indexedFiles.toLocaleString()} files${force ? ' (forced redo)' : ''}`
          : res.reparsed === 0 && res.deleted === 0
            ? `Up to date (${res.indexedFiles.toLocaleString()} files already indexed, 0 changed, 0 deleted)`
            : `Updated (${res.reparsed.toLocaleString()} reparsed, ${res.deleted.toLocaleString()} deleted; ${res.indexedFiles.toLocaleString()} total)`;
      process.stdout.write(
        [
          `*  Initialized Besra for ${res.repoRoot}`,
          `|  stacks: ${res.stacks.join(', ') || 'auto'}`,
          `|  providers: ${res.providers.join(', ') || 'none'}`,
          `|  mode: ${res.mode} | profile: ${res.profile} | engine: ${res.engine} | clients: ${res.clients.join(', ')}`,
          ...res.files.map((f) => `|    [${f.client}] ${f.action}: ${f.path}`),
          `|`,
          `•  ${statsLine} — ${res.symbols.toLocaleString()} symbols, ${res.edges.toLocaleString()} relationships, ${res.entities.toLocaleString()} entities in ${res.indexMs} ms`,
          `—  Done`,
          '',
        ].join('\n'),
      );
      return;
    }

    if (cmd === 'sync') {
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const force = args.includes('--force');
      const noNativeBinary = args.includes('--no-native-binary');
      const explicitFast = noNativeBinary ? false : args.includes('--fast-kernel') ? true : undefined;
      const fastKernel = resolveEffectiveFastKernel(explicitFast, cwd, process.env);
      const store = openRepoStore(cwd);
      const syncOpts = {
        force,
        store,
        fastKernel,
        forceWasm: noNativeBinary,
        onProgress: createTtyProgressWriter(),
      };
      // Same lock-resolution as init: incremental and --force rebuilds both take the
      // write lock, so surface holders + force-kill/retry/abort on SQLITE_BUSY.
      let res: Awaited<ReturnType<typeof ensureRepoSynced>> | undefined;
      for (;;) {
        try {
          res = await ensureRepoSynced(cwd, syncOpts);
          break;
        } catch (e) {
          if (!isDbLockedError(e)) throw e;
          const dbPath = getRepoDbPath(path.resolve(cwd));
          const decision = await resolveDbLockInteractive(dbPath, listDbLockHolders(dbPath));
          if (decision === 'abort') {
            process.stderr.write('Aborted.\n');
            process.exitCode = 1;
            return;
          }
        }
      }
      if (!res) return; // unreachable: loop exits via break (res set) or return (abort)
      const symbols = (store.db.prepare('SELECT COUNT(*) AS n FROM symbols').get() as { n: number }).n;
      const edges = (store.db.prepare('SELECT COUNT(*) AS n FROM edges').get() as { n: number }).n;
      const entities = (store.db.prepare('SELECT COUNT(DISTINCT norm_name) AS n FROM entities').get() as { n: number }).n;
      const statsLine =
        res.strategy === 'cold'
          ? `Indexed ${res.indexed.toLocaleString()} files${force ? ' (forced redo)' : ''}`
          : res.reparsed === 0 && res.deleted === 0
            ? `Up to date (${res.indexed.toLocaleString()} files already indexed, 0 changed, 0 deleted)`
            : `Updated (${res.reparsed.toLocaleString()} reparsed, ${res.deleted.toLocaleString()} deleted; ${res.indexed.toLocaleString()} total)`;
      process.stdout.write(
        [
          `*  Synced Besra index for ${res.repoRoot}`,
          `|  engine: ${res.engine} | strategy: ${res.strategy}`,
          `•  ${statsLine} — ${symbols.toLocaleString()} symbols, ${edges.toLocaleString()} relationships, ${entities.toLocaleString()} entities in ${res.durationMs} ms`,
          `—  Done`,
          '',
        ].join('\n'),
      );
      return;
    }

    if (cmd === 'map') {
      const mode = (args[1] && !args[1].startsWith('-') ? args[1] : 'compact') as ArchMapMode;
      const target = args[2] && !args[2].startsWith('-') ? args[2] : undefined;
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const noNativeBinary = args.includes('--no-native-binary');
      const fastKernel = noNativeBinary ? false : args.includes('--fast-kernel') ? true : undefined;
      const resolvedFast = resolveEffectiveFastKernel(fastKernel, cwd, process.env);
      const res = await runArchMapTool({ mode, target, cwd }, { fastKernel: resolvedFast });
      process.stdout.write(`${res.text}\n`);
      if (res.isError) process.exitCode = 1;
      return;
    }

    if (cmd === 'check') {
      const rawScope = getFlagValue(args, '--scope');
      const scope = rawScope === 'all' ? 'all' : 'changed';
      const rawProfile = getFlagValue(args, '--profile');
      const profile: BesraProfile | undefined = rawProfile === 'strict' ? 'strict' : rawProfile === 'solo' ? 'solo' : undefined;
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const noNativeBinary = args.includes('--no-native-binary');
      const fastKernel = noNativeBinary ? false : args.includes('--fast-kernel') ? true : undefined;
      const resolvedFast = resolveEffectiveFastKernel(fastKernel, cwd, process.env);
      const res = await runBasicArchCheck(cwd, scope, undefined, resolvedFast, profile);
      process.stdout.write(`${res.text}\n`);
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (cmd === 'decide') {
      const summary = args[1];
      if (!summary || summary.startsWith('-')) {
        process.stderr.write('Usage: besra decide "<summary>" [--applies A,B] [--title "..."] [--cwd <dir>]\n');
        process.exitCode = 1;
        return;
      }
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const title = getFlagValue(args, '--title');
      const appliesRaw = getFlagValue(args, '--applies');
      const appliesTo = appliesRaw ? appliesRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
      const res = await runBesraDecide({ cwd, summary, title, appliesTo });
      process.stdout.write(`Recorded decision in ${res.path}\n`);
      return;
    }

    if (cmd === 'handoff') {
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      if (args.includes('--clear')) {
        const removed = clearBesraHandoff(cwd);
        process.stdout.write(removed ? 'Cleared .besra/handoff.md\n' : 'No active .besra/handoff.md\n');
        return;
      }
      if (args.includes('--save')) {
        const saved = saveBesraHandoff({
          cwd,
          goal: getFlagValue(args, '--goal'),
          ruledOut: getFlagValue(args, '--ruled-out'),
          nextStep: getFlagValue(args, '--next'),
        });
        process.stdout.write(`Saved handoff to ${saved.path}\n`);
        return;
      }
      const res = await runArchMapTool({ mode: 'handoff', cwd });
      process.stdout.write(`${res.text}\n`);
      return;
    }

    if (cmd === 'diff-verify') {
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const base = getFlagValue(args, '--base');
      const strict = args.includes('--strict');
      const res = await runDiffVerify(cwd, { base, strict });
      process.stdout.write(`${res.text}\n`);
      if (strict && res.hasErrors) process.exitCode = 1;
      return;
    }

    if (cmd === 'report') {
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const res = await runBesraReport(cwd, {
        md: args.includes('--md'),
        html: args.includes('--html'),
        outDir: getFlagValue(args, '--out'),
      });
      process.stdout.write(
        `Generated report (clusters=${res.clusters}, modularityQ=${res.modularityQ}, nodes=${res.nodeCount}, edges=${res.edgeCount}):\n${res.files.map((f) => `  - ${f}`).join('\n')}\n`,
      );
      return;
    }

    if (cmd === 'audit') {
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const rawProfile = getFlagValue(args, '--profile');
      const profile: BesraProfile | undefined = rawProfile === 'strict' ? 'strict' : rawProfile === 'solo' ? 'solo' : undefined;
      const store = openRepoStore(cwd);
      await ensureRepoSynced(cwd, { store });
      const { communities, godNodes } = queryCommunitiesAndGodNodes(store, 8, 8);
      const check = await runBasicArchCheck(cwd, 'all', undefined, undefined, profile);
      const out = [
        '# Besra Audit',
        '',
        '## Subsystems (Label Propagation)',
        ...communities.map((c) => `- ${c.label}: ${c.fileCount} files (hub=${c.hub}, deg=${c.hubDegree})`),
        '',
        '## God Nodes',
        ...godNodes.map((g) => `- ${g.relPath} [deg=${g.degree}, bridge=${g.bridgeScore}] (${g.clusterLabel})`),
        '',
        check.text,
      ];
      process.stdout.write(`${out.join('\n')}\n`);
      if (!check.ok) process.exitCode = 1;
      return;
    }

    if (cmd === 'guard') {
      const sub = args[1];
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const readStdin = async (): Promise<string> => {
        if (process.stdin.isTTY) return '';
        const chunks: Buffer[] = [];
        for await (const c of process.stdin) chunks.push(c as Buffer);
        return Buffer.concat(chunks).toString('utf8');
      };
      if (sub === 'pre-tool') {
        const raw = getFlagValue(args, '--json') ?? (await readStdin());
        const payload = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const decision = evaluatePreToolGuard(payload, cwd, { strict: args.includes('--strict') });
        process.stdout.write(`${JSON.stringify(decision)}\n`);
        return;
      }
      if (sub === 'post-edit') {
        let file = getFlagValue(args, '--file') ?? '';
        if (!file) {
          const raw = await readStdin();
          if (raw) {
            try {
              const p = JSON.parse(raw) as { tool_input?: { file_path?: string; Path?: string; path?: string } };
              file = p.tool_input?.file_path ?? p.tool_input?.Path ?? p.tool_input?.path ?? '';
            } catch {
              file = '';
            }
          }
        }
        if (file) {
          const res = await runPostEditGuard(cwd, file);
          if (res.line) process.stdout.write(`${res.line}\n`);
        }
        return;
      }
      process.stderr.write('Usage: besra guard pre-tool|post-edit [--file <path>] [--cwd <dir>]\n');
      process.exitCode = 1;
      return;
    }

    if (cmd === 'schema' && args[1] === 'diff') {
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const provider = getFlagValue(args, '--provider');
      const remoteUrl = getFlagValue(args, '--remote-url');
      const remoteFile = getFlagValue(args, '--remote-file');
      const token = getFlagValue(args, '--token');
      const res = await runBesraSchemaDiff({ cwd, provider, remoteUrl, remoteFile, token });
      process.stdout.write(`${res.formatted}\n`);
      if (res.result.entries.length > 0) process.exitCode = 1;
      return;
    }

    if (cmd === 'bench') {
      const res = await runBesraBench(args.slice(1));
      process.stdout.write(res.text);
      process.exitCode = res.exitCode;
      return;
    }

    if (cmd === 'undo') {
      const undoId = args[1];
      if (!undoId) {
        process.stderr.write('Usage: besra undo <undoId>\n');
        process.exitCode = 1;
        return;
      }
      const res = await undoPatch(undoId);
      process.stdout.write(
        `Restored ${res.restored.length} file(s), deleted ${res.deleted.length} created file(s) in ${res.repoRoot}\n`,
      );
      return;
    }

    if (cmd === 'install') {
      const appRoot = path.resolve(import.meta.dirname, '..', '..');
      const isWin = process.platform === 'win32';
      const script = path.join(appRoot, isWin ? 'install.ps1' : 'install.sh');
      if (!fs.existsSync(script)) {
        process.stdout.write(`No installer script found at ${script}. Run \`besra init\` inside a repo instead.\n`);
        return;
      }
      const passArgs = args.slice(1);
      execFileSync(
        isWin ? 'powershell' : 'bash',
        isWin ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...passArgs] : [script, ...passArgs],
        { cwd: appRoot, stdio: 'inherit' },
      );
      return;
    }

    if (cmd === 'uninstall') {
      const cwd = process.cwd();
      const purgeData = args.includes('--purge-data');
      const forceDelete = args.includes('--force-delete');
      const res = runBesraUninstall({ cwd, purgeData, forceDelete });
      process.stdout.write(formatUninstallReport(res));
      return;
    }

    if (cmd === 'upgrade') {
      const appRoot = path.resolve(import.meta.dirname, '..', '..');
      if (!fs.existsSync(path.join(appRoot, '.git'))) {
        process.stdout.write(`Besra v${BESRA_VERSION} is not a git install. Update with:\n  npm i -g besra@latest\n`);
        return;
      }
      const force = args.includes('--force');
      const run = (bin: string, binArgs: string[]): string =>
        execFileSync(bin, binArgs, { cwd: appRoot, encoding: 'utf8', windowsHide: true }).trim();
      const beforeSha = run('git', ['rev-parse', '--short', 'HEAD']);
      process.stdout.write(`Checking ${appRoot} (${beforeSha})...\n`);
      const managedAppRoot = path.resolve(getBesraDataDir(), 'app');
      const isManagedInstall =
        process.platform === 'win32'
          ? path.resolve(appRoot).toLowerCase() === managedAppRoot.toLowerCase()
          : path.resolve(appRoot) === managedAppRoot;
      if (isManagedInstall) {
        const dirtyTracked = run('git', ['status', '--porcelain', '--untracked-files=no']);
        if (dirtyTracked) {
          process.stdout.write('Resetting local modifications in managed app checkout...\n');
          execFileSync('git', ['checkout', '--', '.'], { cwd: appRoot, stdio: 'inherit', windowsHide: true });
        }
      }
      try {
        execFileSync('git', ['pull', '--ff-only'], { cwd: appRoot, stdio: 'inherit', windowsHide: true });
      } catch {
        process.stderr.write(
          `Upgrade failed: could not fast-forward ${appRoot}. Commit or discard local changes and re-run \`besra upgrade\`.\n`,
        );
        process.exit(1);
      }
      execFileSync('git', ['submodule', 'update', '--init', '--recursive'], { cwd: appRoot, stdio: 'inherit', windowsHide: true });
      const afterSha = run('git', ['rev-parse', '--short', 'HEAD']);
      if (!force && beforeSha === afterSha && fs.existsSync(path.join(appRoot, 'dist', 'bin', 'besra.js'))) {
        process.stdout.write(`Already up to date (${afterSha}).\n`);
        return;
      }
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      process.stdout.write(`Rebuilding (${beforeSha} -> ${afterSha})...\n`);
      execFileSync(npmBin, ['run', 'build'], {
        cwd: appRoot,
        stdio: 'inherit',
        windowsHide: true,
        shell: process.platform === 'win32',
      });
      const entryScript = path.join(appRoot, 'dist', 'bin', 'besra.js');
      const freshInitUrl = pathToFileURL(path.join(appRoot, 'dist', 'src', 'cli', 'init.js')).href;
      let synced: ReturnType<typeof syncGlobalAgentConfigs>;
      try {
        const out = execFileSync(
          process.execPath,
          [
            '--no-warnings=ExperimentalWarning',
            '--input-type=module',
            '-e',
            `import { syncGlobalAgentConfigs } from ${JSON.stringify(freshInitUrl)}; process.stdout.write(JSON.stringify(syncGlobalAgentConfigs(${JSON.stringify(entryScript)})));`,
          ],
          { cwd: appRoot, encoding: 'utf8', windowsHide: true },
        );
        synced = JSON.parse(out) as ReturnType<typeof syncGlobalAgentConfigs>;
      } catch {
        synced = syncGlobalAgentConfigs(entryScript);
      }
      const changed = synced.filter((a) => a.action !== 'kept');
      if (changed.length > 0) {
        process.stdout.write(
          `Synced global configs: ${changed.map((c) => `[${c.client}] ${c.action} ${path.basename(c.path)}`).join(', ')}\n`,
        );
      }
      process.stdout.write(
        `Upgraded Besra (${beforeSha} -> ${afterSha}).\n` +
          `IMPORTANT: Restart your AI IDE or reconnect Besra MCP to load the updated server.\n`,
      );
      return;
    }

    if (cmd === 'doctor') {
      const cwd = getFlagValue(args, '--cwd') ?? process.cwd();
      const fastKernel = args.includes('--fast-kernel') ? true : undefined;
      const forceIndex = args.includes('--index');
      const prune = args.includes('--prune');
      const pruneDryRun = args.includes('--prune-dry-run');
      const isTty = Boolean(process.stdout.isTTY);
      let lastPct = -1;
      const clearProgress = (): void => {
        if (isTty && lastPct >= 0) {
          process.stdout.write('\r\x1b[K');
          lastPct = -1;
        }
      };
      const report = await runBesraDoctor({
        cwd,
        fastKernel,
        forceIndex,
        prune,
        pruneDryRun,
        onLine: (line) => {
          clearProgress();
          process.stdout.write(`${line}\n`);
        },
        onProgress: (ev) => {
          if (ev.phase === 'parse' && ev.total && ev.total > 0) {
            const pct = Math.min(100, Math.floor(((ev.current ?? 0) / ev.total) * 100));
            if (isTty) {
              lastPct = pct;
              process.stdout.write(`\rbenchmarking cold index... ${ev.current}/${ev.total} (${pct}%)\x1b[K`);
            } else if (pct >= lastPct + 20) {
              lastPct = pct;
              process.stdout.write(`benchmarking cold index... ${ev.current}/${ev.total} (${pct}%)\n`);
            }
          } else if (ev.phase === 'link' || ev.phase === 'communities') {
            if (isTty) {
              lastPct = 100;
              process.stdout.write(`\rbenchmarking cold index... ${ev.label ?? ev.phase}\x1b[K`);
            }
          } else if (ev.phase === 'done') {
            clearProgress();
          }
        },
      });
      clearProgress();
      process.exitCode = report.ok ? 0 : 1;
      return;
    }

    process.stderr.write(`Unknown command: ${cmd}\n`);
    printHelp(BESRA_VERSION);
    process.exitCode = 1;
  } finally {
    if (cmd !== 'serve') {
      closeAllStores();
    }
  }
}

await main();
