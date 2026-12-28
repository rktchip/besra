import { createRequire } from 'node:module';
import type tsType from 'typescript';

const _require = createRequire(import.meta.url);
let _ts: typeof tsType | undefined;

/**
 * Synchronously lazy-loads the TypeScript compiler API (~220 ms import cost)
 * only when a TS/JS file actually needs parsing, keeping warm CLI queries
 * and non-TS repo indexing free of the TypeScript startup tax.
 */
export function getTs(): typeof tsType {
  if (!_ts) {
    _ts = _require('typescript') as typeof tsType;
  }
  return _ts;
}
