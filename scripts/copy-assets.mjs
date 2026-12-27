import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const copies = [
  ['src/store/schema.sql', 'dist/src/store/schema.sql'],
  ['src/templates/AGENTS.md', 'dist/src/templates/AGENTS.md'],
  ['assets/logo.png', 'dist/assets/logo.png'],
];

for (const [srcRel, dstRel] of copies) {
  const src = path.join(rootDir, srcRel);
  const dst = path.join(rootDir, dstRel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

// Relocate compiled submodule runtime (dist/vendor -> dist/src/runtime) so npm pack
// ships zero vendor/ paths while remaining fully self-contained for npx besra.
const distVendor = path.join(rootDir, 'dist', 'vendor');
const distRuntime = path.join(rootDir, 'dist', 'src', 'runtime');
if (fs.existsSync(distVendor)) {
  fs.rmSync(distRuntime, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(distRuntime), { recursive: true });
  fs.cpSync(distVendor, distRuntime, { recursive: true });
  fs.rmSync(distVendor, { recursive: true, force: true });
}

const adapterFiles = [
  'dist/src/adapters/agy-fast.js',
  'dist/src/adapters/agy-fast.d.ts',
];

for (const rel of adapterFiles) {
  const abs = path.join(rootDir, rel);
  if (!fs.existsSync(abs)) continue;
  const orig = fs.readFileSync(abs, 'utf8');
  const next = orig.replaceAll('../../vendor/', '../runtime/');
  if (next !== orig) {
    fs.writeFileSync(abs, next, 'utf8');
  }
}
