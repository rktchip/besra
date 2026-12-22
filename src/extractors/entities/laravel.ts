import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EntityProvider } from './protocol.js';

export const laravelProvider: EntityProvider = {
  id: 'laravel',
  label: 'Laravel / PHP Eloquent',
  detect(repoRoot, relFiles) {
    if (relFiles.some((f) => f.toLowerCase().endsWith('.php'))) return true;
    return fs.existsSync(path.join(repoRoot, 'composer.json'));
  },
};
