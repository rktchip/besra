#!/usr/bin/env node
/**
 * Standalone reproducible benchmark harness for Besra (NOT bundled in npm pack).
 * Usage:
 *   node --no-warnings=ExperimentalWarning scripts/bench-harness.mjs [--out BENCHMARKS.md] [--compare-dir <dir>]
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { closeAllStores } from '../dist/src/adapters/sqlite-store.js';
import { runBesraBench } from '../dist/src/cli/bench.js';
import { estimateTokens } from '../dist/src/core/budget.js';
import { ensureRepoSynced, syncTouchedFiles } from '../dist/src/core/sync.js';
import { buildSessionStartSnapshot, getBesraToolDefinitions, loadAgentsTemplate } from '../dist/src/mcp/server.js';
import { runArchMapTool } from '../dist/src/tools/arch-map.js';
import { condenseCheckOutput } from '../dist/src/tools/check-condenser.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const cmpIdx = args.indexOf('--compare-dir');
const cmpDir = cmpIdx >= 0 ? args[cmpIdx + 1] : null;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'besra-harness-'));
const env = { ...process.env, BESRA_DATA_DIR: path.join(tmp, 'data') };

try {
  const rows = [];
  for (const fx of ['mini-crm', 'pb-crm', 'polyglot-lib']) {
    const dir = path.join(ROOT, 'fixtures', fx);
    const cold = await ensureRepoSynced(dir, { env });
    const t0 = performance.now();
    await runArchMapTool({ mode: 'compact', cwd: dir }, { env });
    const compactMs = Math.round((performance.now() - t0) * 10) / 10;
    const warm = await ensureRepoSynced(dir, { env });
    rows.push(`| ${fx} | ${cold.indexed} | ${cold.durationMs} ms | ${warm.durationMs} ms | ${compactMs} ms |`);
  }

  // Synthetic 1,000-file check
  const synth = path.join(tmp, 's1k');
  fs.mkdirSync(synth, { recursive: true });
  for (let i = 0; i < 1000; i++) {
    const prev = i > 0 ? `import { f${i - 1} } from './f${i - 1}.js';\n` : '';
    fs.writeFileSync(path.join(synth, `f${i}.ts`), `${prev}export function f${i}(x: number) { return ${i > 0 ? `f${i - 1}(x) + 1` : 'x'}; }\n`);
  }
  const c1k = await ensureRepoSynced(synth, { env });
  const t1 = performance.now();
  await syncTouchedFiles(synth, ['f500.ts'], { env });
  const sync1k = Math.round((performance.now() - t1) * 10) / 10;
  const t2 = performance.now();
  await runArchMapTool({ mode: 'impact', target: 'f500.ts', cwd: synth }, { env });
  const imp1k = Math.round((performance.now() - t2) * 10) / 10;
  rows.push(`| synth-1k | ${c1k.indexed} | ${c1k.durationMs} ms | ${sync1k} ms | ${imp1k} ms |`);

  const miniCrm = path.join(ROOT, 'fixtures', 'mini-crm');
  const snapTok = estimateTokens(buildSessionStartSnapshot(miniCrm));
  const defaultTok = estimateTokens(JSON.stringify(getBesraToolDefinitions({ readOnly: false }))) + estimateTokens(loadAgentsTemplate()) + snapTok;
  const localTok = estimateTokens(JSON.stringify(getBesraToolDefinitions({ readOnly: false, localLlm: true }))) + 180 + snapTok;

  const noisy = Array.from({ length: 40 }, (_, i) => `ok ${i} pass test\nError: Boom at node_modules/pkg/index.js:${i}:1`).join('\n');
  const cond = condenseCheckOutput(noisy);

  const md = [
    '# Besra Benchmark Report',
    '',
    `- Node: ${process.version} | Platform: ${process.platform}-${process.arch}`,
    `- Resident tokens: default=${defaultTok} | --local-llm~=${localTok} | --mode cli=0 schema tokens`,
    `- Error condenser: ${cond.origBytes}B -> ${cond.condensedBytes}B (-${cond.reductionPct}%)`,
    '',
    '| Fixture | Files | Cold Index | Warm Sync | Query |',
    '| :--- | :---: | :---: | :---: | :---: |',
    ...rows,
  ];

  if (cmpDir && fs.existsSync(cmpDir)) {
    md.push('', '## Multi-Arm Transcript Comparison');
    for (const arm of ['baseline.jsonl', 'tectum.jsonl', 'agy-fast.jsonl', 'besra.jsonl']) {
      const p = path.join(cmpDir, arm);
      if (!fs.existsSync(p)) continue;
      const res = await runBesraBench([p]);
      md.push('', `### ${arm}`, res.text.trim());
    }
  }

  const out = `${md.join('\n')}\n`;
  if (outFile) fs.writeFileSync(path.resolve(outFile), out, 'utf8');
  process.stdout.write(out);
} finally {
  closeAllStores();
  fs.rmSync(tmp, { recursive: true, force: true });
}
