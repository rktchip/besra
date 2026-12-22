import type { BesraStore } from '../../adapters/sqlite-store.js';
import { androidRoomProvider } from './android-room.js';
import { drizzleProvider } from './drizzle.js';
import { efCoreProvider } from './efcore.js';
import { laravelProvider } from './laravel.js';
import { pocketbaseProvider } from './pocketbase.js';
import { postgresDiffProvider } from './postgres-diff.js';
import { prismaProvider } from './prisma.js';
import type { EntityProvider } from './protocol.js';
import { sqlDdlProvider } from './sql-ddl.js';
import { sqlalchemyDjangoProvider } from './sqlalchemy-django.js';

const ALL_PROVIDERS: readonly EntityProvider[] = [
  sqlDdlProvider,
  prismaProvider,
  drizzleProvider,
  laravelProvider,
  androidRoomProvider,
  pocketbaseProvider,
  postgresDiffProvider,
  sqlalchemyDjangoProvider,
  efCoreProvider,
];

export function getAllEntityProviders(): readonly EntityProvider[] {
  return ALL_PROVIDERS;
}

export function detectActiveProviders(repoRoot: string, relFiles: readonly string[]): EntityProvider[] {
  return ALL_PROVIDERS.filter((p) => p.detect(repoRoot, relFiles));
}

export function getEntityProviderById(id: string): EntityProvider | undefined {
  return ALL_PROVIDERS.find((p) => p.id === id);
}

/**
 * Returns cached active providers from SQLite meta (0 disk opens on warm calls!).
 * Only probes disk when the meta entry is empty/invalidated after file changes.
 */
export function getCachedActiveProviders(
  store: BesraStore,
  repoRoot: string,
  relFiles?: readonly string[],
): EntityProvider[] {
  const cached = store.getMeta('active_providers_json');
  if (cached && cached.length > 0) {
    try {
      const ids = JSON.parse(cached) as string[];
      if (Array.isArray(ids)) {
        return ids
          .map((id) => getEntityProviderById(id))
          .filter((p): p is EntityProvider => p !== undefined);
      }
    } catch {
      // recompute below
    }
  }
  const files =
    relFiles ??
    (store.db.prepare('SELECT rel_path FROM files').all() as Array<{ rel_path: string }>).map((r) => r.rel_path);
  const active = detectActiveProviders(repoRoot, files);
  try {
    store.setMeta('active_providers_json', JSON.stringify(active.map((p) => p.id)));
  } catch {
    // ignore read-only store
  }
  return active;
}
