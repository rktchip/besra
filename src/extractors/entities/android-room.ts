import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EntityProvider } from './protocol.js';

export function buildRoomEntityMeta(
  tableName: string,
  foreignKeyCount: number,
): Record<string, unknown> {
  return {
    provider: 'android-room',
    tableName,
    ...(foreignKeyCount > 0 ? { foreignKeys: foreignKeyCount } : {}),
  };
}

export const androidRoomProvider: EntityProvider = {
  id: 'android-room',
  label: 'Android Room / Kotlin',
  detect(repoRoot, relFiles) {
    if (relFiles.some((f) => f.toLowerCase().endsWith('.kt') || f.toLowerCase().endsWith('.java'))) return true;
    return (
      fs.existsSync(path.join(repoRoot, 'settings.gradle.kts')) ||
      fs.existsSync(path.join(repoRoot, 'settings.gradle'))
    );
  },
};
