import { normalizeRepoRoot, walkRepoSourceFiles } from '../core/paths.js';
import { detectActiveProviders, getEntityProviderById } from '../extractors/entities/registry.js';
import type { SchemaDiffResult } from '../extractors/entities/protocol.js';

export async function runBesraSchemaDiff(opts: {
  cwd?: string;
  provider?: string;
  remoteUrl?: string;
  remoteFile?: string;
  token?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ result: SchemaDiffResult; formatted: string }> {
  const repoRoot = normalizeRepoRoot(opts.cwd ?? process.cwd());
  const relFiles = walkRepoSourceFiles(repoRoot);
  const provider = opts.provider
    ? getEntityProviderById(opts.provider)
    : detectActiveProviders(repoRoot, relFiles).find((p) => typeof p.diffSchema === 'function');

  if (!provider) {
    throw new Error('No active EntityProvider supports remote schema diff for this repo.');
  }
  if (!provider.diffSchema) {
    throw new Error(`Provider "${provider.id}" does not implement diffSchema().`);
  }

  const result = await provider.diffSchema(repoRoot, {
    remoteUrl: opts.remoteUrl,
    remoteFile: opts.remoteFile,
    token: opts.token,
    env: opts.env,
  });

  if (result.entries.length === 0) {
    return {
      result,
      formatted: `[schema diff: ${result.provider}] ${result.localSource} <-> ${result.remoteSource}: 0 differences.`,
    };
  }

  const lines = result.entries.map((e) => `- [${e.kind}] ${e.target}: ${e.detail}`);
  return {
    result,
    formatted: `[schema diff: ${result.provider}] ${result.localSource} <-> ${result.remoteSource} (${result.entries.length} diff(s)):\n${lines.join('\n')}`,
  };
}
