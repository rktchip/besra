import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, describe, it } from 'node:test';
import { runBatchSearchTool } from '../src/tools/batch-search.js';
import { allocateDocsBucket, queryTokens, renderDocsBlock, scoreDoc } from '../src/tools/rank-budget.js';

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('Gate 16 — Stratified rank budget: reserved non-starved Docs bucket', () => {
  it('ranks docs only against docs: naming-agnostic surfacing + changelog resistance', () => {
    // Naming-agnostic: a doc WITHOUT audit/parity in the filename still surfaces.
    const slots = allocateDocsBucket(
      [{ relPath: 'android/ANDROID-VS-WEB.md', matchLines: ['  12: ## Scoring Parity'], omittedInBlock: 0 }],
      ['score'],
      3,
      2,
    );
    assert.equal(slots.slots.length, 1);
    assert.ok(slots.slots[0]!.relPath.includes('ANDROID-VS-WEB'));

    // Changelog resistance: a focused heading doc outranks a changelog inside the cap.
    const focused = scoreDoc('docs/SCORING.md', ['## Scoring Parity'], ['scoring']);
    const changelog = scoreDoc('docs/changelog/0.3.3.md', ['0.3.3 fixed scoring'], ['scoring']);
    assert.ok(focused > changelog, `focused (${focused}) should outrank changelog (${changelog})`);

    // Rolled (4th+) doc files are named inline in the overflow line — discoverability.
    const rolledBucket = allocateDocsBucket(
      [
        { relPath: 'docs/AAA.md', matchLines: ['  1: ## Score Guide'], omittedInBlock: 0 },
        { relPath: 'docs/BBB.md', matchLines: ['  1: ## Score Guide'], omittedInBlock: 0 },
        { relPath: 'docs/CCC.md', matchLines: ['  1: ## Score Guide'], omittedInBlock: 0 },
        { relPath: 'android/PARITY-AUDIT.md', matchLines: ['  1: score p', '  2: score q'], omittedInBlock: 0 },
      ],
      ['score'],
      3,
      2,
    );
    assert.equal(rolledBucket.rolledFiles, 1);
    const rolledRendered = renderDocsBlock(
      rolledBucket.slots,
      rolledBucket.rolledFiles,
      rolledBucket.rolledLines,
      rolledBucket.rolledFileSummaries,
    ).join('\n');
    assert.ok(
      rolledRendered.includes('android/PARITY-AUDIT.md (2)'),
      'rolled doc filename + hit count should be named in the overflow line',
    );
  });

  it('handles regex escapes, Windows paths, heading-line priority, and clean overflow wording', () => {
    // Regex boundaries and camelCase/snake_case split cleanly into tokens.
    assert.deepEqual(queryTokens('\\bscore\\b|calculateScore|offline_grade'), ['score', 'calculate', 'offline', 'grade']);

    // Windows path separators normalize identically to POSIX paths in scoreDoc.
    const winScore = scoreDoc('docs\\changelog\\0.3.3.md', ['fixed scoring'], ['scoring']);
    const posixScore = scoreDoc('docs/changelog/0.3.3.md', ['fixed scoring'], ['scoring']);
    assert.equal(winScore, posixScore);

    // Heading line that earned the +10 boost must be selected even if body mentions come earlier.
    const bucket = allocateDocsBucket(
      [
        {
          relPath: 'docs/PLATFORM.md',
          matchLines: [
            '  3: incidental score note 1',
            '  8: incidental score note 2',
            '  40: ## Score Calculation Architecture',
          ],
          omittedInBlock: 0,
        },
      ],
      ['score'],
      3,
      2,
    );
    assert.equal(bucket.slots.length, 1);
    assert.deepEqual(bucket.slots[0]!.selectedIndices, [0, 2]);
    assert.ok(bucket.slots[0]!.lines.some((l) => l.includes('## Score Calculation Architecture')));

    // Overflow footer omits zero counts (no "+0 hidden doc file(s)").
    const rendered = renderDocsBlock(bucket.slots, bucket.rolledFiles, bucket.rolledLines).join('\n');
    assert.ok(rendered.includes('+1 hidden doc line(s)'));
    assert.equal(rendered.includes('+0 hidden doc file(s)'), false);
  });

  it('keeps code first and surfaces a decisive parity doc in the reserved Docs bucket (no starvation)', async () => {
    const repo = mkTmp('besra-g16-docs-');
    fs.mkdirSync(path.join(repo, 'android'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    // Code with many "score" hits — would starve a low-ranked doc under a flat cap.
    fs.writeFileSync(
      path.join(repo, 'src', 'score.ts'),
      Array.from({ length: 30 }, (_, i) => `export function scoreMeter${i}(n: number) { return n * ${i}; } // score`).join('\n'),
      'utf8',
    );
    // A decisive parity doc with few hits (the old rank-3 starvation victim).
    fs.writeFileSync(
      path.join(repo, 'android', 'PARITY-AUDIT.md'),
      ['# Parity Audit', '', 'Offline completion is queued, not offline score computation.', 'The score is shared server-side.'].join('\n'),
      'utf8',
    );

    const res = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'text', pattern: 'score' }], maxChars: 8000 });
    assert.equal(res.isError, false);
    const lines = res.text.split('\n');
    const docsIdx = lines.findIndex((l) => l.includes('### Docs'));
    const parityIdx = lines.findIndex((l) => l.includes('PARITY-AUDIT.md'));
    assert.ok(docsIdx > -1, 'expected a ### Docs reserved bucket');
    assert.ok(parityIdx > docsIdx, 'PARITY-AUDIT.md should surface in the Docs bucket after code hits');
    // The first shown file (before the Docs bucket) must be code, not a doc.
    const firstFile = lines.find(
      (l) => l.trim() && !l.startsWith('##') && !l.startsWith('  ') && !l.startsWith('...') && !l.startsWith('###'),
    );
    assert.ok(firstFile && !firstFile.endsWith('.md'), `first file should be code, got ${firstFile}`);
  });

  it('backfills truncated docs when ripgrep hits fetchMax before reaching docs', async () => {
    const repo = mkTmp('besra-g16-trunc-');
    fs.mkdirSync(path.join(repo, 'aaa'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'zzz'), { recursive: true });
    // Overwhelm ripgrep's fetchMax (48..80) with code hits so docs may be truncated out of the first pass.
    for (let f = 0; f < 4; f++) {
      fs.writeFileSync(
        path.join(repo, 'aaa', `heavy_${f}.ts`),
        Array.from({ length: 30 }, (_, i) => `export const scoreVal_${f}_${i} = ${i}; // score`).join('\n'),
        'utf8',
      );
    }
    fs.writeFileSync(
      path.join(repo, 'zzz', 'ANDROID-VS-WEB.md'),
      ['# Platform Notes', '', '## Shared Score Computation', 'Both clients submit answers for server score calculation.'].join('\n'),
      'utf8',
    );

    const res = await runBatchSearchTool({
      cwd: repo,
      queries: [{ type: 'text', pattern: 'score', maxResults: 10 }],
      maxChars: 8000,
    });
    assert.equal(res.isError, false);
    assert.ok(res.text.includes('### Docs'), 'expected ### Docs even under ripgrep fetch truncation');
    assert.ok(res.text.includes('ANDROID-VS-WEB.md'), 'expected truncated doc to be backfilled into ### Docs');
    assert.ok(res.text.includes('## Shared Score Computation'), 'expected heading line to surface');
  });

  it('accounts for overflow docs in packet-pathway hiddenFooter', async () => {
    const repo = mkTmp('besra-g16-pkt-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'engine.ts'), 'export function calcScore(x: number) { return x * 2; }\n', 'utf8');
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(
        path.join(repo, 'docs', `note-${i}.md`),
        [`# Note ${i}`, `Line 1 about score in doc ${i}`, `Line 2 about score in doc ${i}`, `Line 3 about score in doc ${i}`].join('\n'),
        'utf8',
      );
    }

    const res = await runBatchSearchTool({
      cwd: repo,
      queries: [{ type: 'packet', pattern: 'score' }],
      maxChars: 8000,
    });
    assert.equal(res.isError, false);
    assert.ok(res.text.includes('### Hit Index'), 'expected packet Hit Index');
    assert.ok(res.text.includes('hidden across'), 'expected dropped 4th/5th docs and extra lines in hiddenFooter');
  });

  it('omits the Docs bucket entirely on a code-only query (zero-noise)', async () => {
    const repo = mkTmp('besra-g16-zero-');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'src', 'widget.ts'),
      ['export function widgetScore(n: number) { return n; }', 'export function widgetScore2(n: number) { return n; }'].join('\n'),
      'utf8',
    );
    const res = await runBatchSearchTool({ cwd: repo, queries: [{ type: 'text', pattern: 'widgetScore' }], maxChars: 8000 });
    assert.equal(res.isError, false);
    assert.equal(res.text.includes('### Docs'), false, 'code-only query must not emit a Docs bucket');
  });
});
