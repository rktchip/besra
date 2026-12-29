import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { McpStdioServer, type McpToolDefinition } from '../adapters/agy-fast.js';
import { closeAllStores } from '../adapters/sqlite-store.js';
import { readHandoffSnapshotLine } from '../cli/decide.js';
import { LOCAL_LLM_ARCH_MAP_MAX_BYTES, LOCAL_LLM_TOOL_MAX_BYTES } from '../core/budget.js';
import { detectRepoStacks, resolveAllowNativeBinary, resolveEffectiveFastKernel, type BesraProfile } from '../core/config.js';
import { normalizeRepoRoot, walkRepoSourceFiles } from '../core/paths.js';
import { extractRuntimeManifest, formatSessionManifestLine } from '../extractors/manifest-extractor.js';
import { runApplyEditsTool } from '../tools/apply-edits.js';
import { runArchMapTool, type ArchMapInput } from '../tools/arch-map.js';
import { runBatchSearchTool } from '../tools/batch-search.js';
import { runReadSlicesTool } from '../tools/read-slices.js';
import { runChecksTool, type BesraRunChecksInput } from '../tools/run-checks.js';

export const BESRA_VERSION = '0.7.1';

export interface BesraServerOptions {
  readOnly?: boolean;
  localLlm?: boolean;
  fastKernel?: boolean;
  allowNativeBinary?: boolean;
  profile?: BesraProfile;
  defaultCwd?: string;
  env?: NodeJS.ProcessEnv;
}

export function getBesraToolDefinitions(opts?: { readOnly?: boolean; localLlm?: boolean }): McpToolDefinition[] {
  if (opts?.localLlm) {
    const localDefs: McpToolDefinition[] = [
      {
        name: 'arch_map',
        description: 'Map repo (compact), file skeleton (file), or symbol/entity (auto). <=1.5KB.',
        inputSchema: {
          type: 'object',
          properties: {
            mode: { type: 'string', enum: ['auto', 'file', 'compact'] },
            target: { type: 'string' },
            cwd: { type: 'string' },
          },
        },
      },
      {
        name: 'batch_search',
        description: 'Search text|regex|glob|packet|intent|callers_of|fills_of ({type,pattern}; <=4KB).',
        inputSchema: { type: 'object', required: ['queries'], properties: { queries: { type: 'array', items: { type: 'object' } }, cwd: { type: 'string' } } },
      },
      {
        name: 'read_slices',
        description: 'Read symbols/lines (<=4KB).',
        inputSchema: { type: 'object', properties: { symbols: { type: 'array', items: { type: 'string' } }, lineRanges: { type: 'array', items: { type: 'string' } }, cwd: { type: 'string' } } },
      },
    ];
    if (!opts?.readOnly) {
      localDefs.push({
        name: 'apply_edits',
        description: 'Replace exact text hunks atomically.',
        inputSchema: {
          type: 'object',
          required: ['edits'],
          properties: {
            edits: {
              type: 'array',
              items: {
                type: 'object',
                required: ['path', 'hunks'],
                properties: {
                  path: { type: 'string' },
                  hunks: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['target', 'replacement'],
                      properties: {
                        target: { type: 'string' },
                        replacement: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
            cwd: { type: 'string' },
          },
        },
      });
    }
    localDefs.push({
      name: 'run_checks',
      description: 'Run tests/arch_check (<=4KB).',
      inputSchema: { type: 'object', properties: { commands: { type: 'array', items: { type: 'object' } }, cwd: { type: 'string' } } },
    });
    return localDefs;
  }

  const defs: McpToolDefinition[] = [
    {
      name: 'arch_map',
      description: '() compact | (target) auto | file+paths[] | impact | docs. Batch queries[]<=4. <=12KB.',
      inputSchema: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['auto', 'compact', 'file', 'impact', 'docs'] },
          target: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
          queries: { type: 'array', items: { type: 'object' } },
          cwd: { type: 'string' },
        },
      },
    },
    {
      name: 'batch_search',
      description: '1-20 {type,pattern,path?}: text|regex|glob|git|packet|intent|refactor_plan|callers_of|callees_of|writers_of|fills_of|readers_of|definition_of. kind,contextLines,maxMatches,maxBytes.',
      inputSchema: {
        type: 'object',
        required: ['queries'],
        properties: {
          cwd: { type: 'string' },
          includeGenerated: { type: 'boolean' },
          queries: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    {
      name: 'read_slices',
      description: 'Batch lineRanges ("a.ts:1-40"), symbols (["Cls::fn"]), outlines, slices ([{path,ranges}]). Emits import deps. <=36KB batch.',
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string' },
          symbols: { type: 'array', items: { type: 'string' } },
          lineRanges: { type: 'array', items: { type: 'string' } },
          slices: { type: 'array', items: { type: 'object' } },
          outlines: { type: 'array', items: { type: 'string' } },
          force: { type: 'boolean' },
        },
      },
    },
  ];

  if (!opts?.readOnly) {
    defs.push({
      name: 'apply_edits',
      description: 'Atomic edit+undo: {paths[],target,replacement,astRename|wholeWord,replaceAll,excludePattern?} | {path,hunks|create}. Always pass verify:"auto" on final edit (or cmd).',
      inputSchema: {
        type: 'object',
        required: ['edits'],
        properties: {
          cwd: { type: 'string' },
          edits: { type: 'array', items: { type: 'object' } },
          dryRun: { type: 'boolean' },
          verify: { type: 'string' },
        },
      },
    });
  }

  defs.push({
    name: 'run_checks',
    description: '1-12 cmds + compile + affectedTests + archCheck:{scope,basis,baseRef} (working-tree|staged|vs-ref|vs-merge-base). raw.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        commands: { type: 'array', items: { type: 'object' } },
        compile: { type: 'boolean' },
        affectedTests: { type: 'boolean' },
        raw: { type: 'boolean' },
        archCheck: { type: 'object' },
      },
    },
  });

  return defs;
}

export function buildSessionStartSnapshot(repoRoot: string): string {
  const root = normalizeRepoRoot(repoRoot);
  const files = walkRepoSourceFiles(root, [], { maxFiles: 2000 });
  const stacks = detectRepoStacks(root, files);
  const manifestLine = formatSessionManifestLine(extractRuntimeManifest(root));
  const handoffLine = readHandoffSnapshotLine(root);
  const lines = [
    `[besra] ${root} | ${stacks.join(', ') || 'auto'} (${files.length} files)`,
  ];
  if (manifestLine) lines.push(manifestLine);
  if (handoffLine) lines.push(handoffLine);
  return lines.join('\n');
}

export function loadAgentsTemplate(): string {
  const candidate = path.resolve(import.meta.dirname, '..', 'templates', 'AGENTS.md');
  if (fs.existsSync(candidate)) {
    return fs.readFileSync(candidate, 'utf8');
  }
  return '';
}

export function createBesraMcpServer(opts: BesraServerOptions = {}): McpStdioServer {
  let defaultCwd = normalizeRepoRoot(opts.defaultCwd ?? process.cwd());
  const server = new McpStdioServer({
    name: 'besra',
    version: BESRA_VERSION,
    onWorkspaceRoots: (roots) => {
      if (roots.length > 0 && roots[0]) {
        defaultCwd = normalizeRepoRoot(roots[0]);
      }
    },
    shouldRequestRoots: (_toolName, args) => typeof args.cwd !== 'string' || !path.isAbsolute(args.cwd),
  });

  const defs = getBesraToolDefinitions({ readOnly: opts.readOnly, localLlm: opts.localLlm });
  const localCap = opts.localLlm ? LOCAL_LLM_TOOL_MAX_BYTES : undefined;
  const findDef = (name: string): McpToolDefinition => {
    const d = defs.find((x) => x.name === name);
    if (!d) throw new Error(`Missing tool definition: ${name}`);
    return d;
  };

  const isNonWorkspaceDefaultCwd = (dir: string): boolean => {
    const resolved = path.resolve(dir);
    if (path.parse(resolved).root === resolved) return true;
    const lower = resolved.toLowerCase();
    if (lower === path.resolve(os.homedir()).toLowerCase()) return true;
    return fs.existsSync(path.join(resolved, 'Antigravity.exe'));
  };
  const missingCwdError = (args: Record<string, unknown>): { text: string; isError: true } | null => {
    const hasCwd = typeof args.cwd === 'string' && args.cwd.trim().length > 0;
    if (hasCwd || !isNonWorkspaceDefaultCwd(defaultCwd)) return null;
    return {
      text: `Missing cwd: MCP server inherited non-workspace directory "${defaultCwd}". Pass the project workspace path in cwd.`,
      isError: true,
    };
  };

  const serverEntryPath = path.resolve(import.meta.dirname, '..', '..', 'bin', 'besra.js');
  const bootMtimeMs = fs.existsSync(serverEntryPath) ? fs.statSync(serverEntryPath).mtimeMs : 0;
  const staleBuildNotice = (): string => {
    if (bootMtimeMs <= 0) return '';
    try {
      const nowMtime = fs.statSync(serverEntryPath).mtimeMs;
      if (nowMtime > bootMtimeMs + 500) {
        return '[WARNING: dist_stale — Besra rebuilt after MCP startup; reconnect Besra MCP or restart IDE]\n\n';
      }
    } catch {
      // ignore stat errors
    }
    return '';
  };

  const allowNativeBinary = resolveAllowNativeBinary(opts.allowNativeBinary, opts.env);
  const effectiveFastKernel = allowNativeBinary
    ? resolveEffectiveFastKernel(opts.fastKernel, defaultCwd, opts.env)
    : false;

  server.registerTool(findDef('arch_map'), async (args) => {
    const cwdErr = missingCwdError(args);
    if (cwdErr) return cwdErr;
    const input = args as ArchMapInput;
    const res = opts.localLlm
      ? await runArchMapTool(
          {
            mode:
              input.mode === 'file' || input.mode === 'compact' || input.mode === 'auto'
                ? input.mode
                : input.paths?.length
                  ? 'file'
                  : input.target
                    ? 'auto'
                    : 'compact',
            target: input.target,
            paths: input.paths,
            cwd: input.cwd,
            maxBytes: LOCAL_LLM_ARCH_MAP_MAX_BYTES,
          },
          { defaultCwd, env: opts.env, fastKernel: effectiveFastKernel },
        )
      : await runArchMapTool(input, { defaultCwd, env: opts.env, fastKernel: effectiveFastKernel });
    const notice = staleBuildNotice();
    return notice ? { ...res, text: `${notice}${res.text}` } : res;
  });

  server.registerTool(findDef('batch_search'), async (args) => {
    const cwdErr = missingCwdError(args);
    if (cwdErr) return cwdErr;
    const res = await runBatchSearchTool(args as unknown as Parameters<typeof runBatchSearchTool>[0], {
      defaultCwd,
      env: opts.env,
      allowNativeBinary,
    });
    return localCap && res.text.length > localCap ? { ...res, text: res.text.slice(0, localCap) } : res;
  });

  server.registerTool(findDef('read_slices'), async (args) => {
    const cwdErr = missingCwdError(args);
    if (cwdErr) return cwdErr;
    const input = args as unknown as Parameters<typeof runReadSlicesTool>[0];
    return runReadSlicesTool(localCap ? { ...input, maxChars: Math.min(input.maxChars ?? localCap, localCap) } : input, { defaultCwd, env: opts.env });
  });

  if (!opts.readOnly) {
    server.registerTool(findDef('apply_edits'), async (args) => {
      const cwdErr = missingCwdError(args);
      if (cwdErr) return cwdErr;
      return runApplyEditsTool(args as unknown as Parameters<typeof runApplyEditsTool>[0], {
        defaultCwd,
        env: opts.env,
      });
    });
  }

  server.registerTool(findDef('run_checks'), async (args) => {
    const cwdErr = missingCwdError(args);
    if (cwdErr) return cwdErr;
    return runChecksTool(args as BesraRunChecksInput, {
      defaultCwd,
      env: opts.env,
      fastKernel: effectiveFastKernel,
      allowNativeBinary,
      profile: opts.profile,
    });
  });

  return server;
}

export function startBesraStdioServer(opts: BesraServerOptions = {}): void {
  const server = createBesraMcpServer(opts);
  const cleanup = (): void => {
    closeAllStores();
  };
  process.once('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  server.listen(process.stdin, process.stdout, cleanup);
}
