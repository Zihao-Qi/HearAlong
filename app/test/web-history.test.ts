import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ToolResult } from '../src/pi-task.ts';
import { checkWebSource, webEvidence } from '../src/actions.ts';
import { EvidenceRecorder } from '../src/plans/evidence.ts';
import { ItemScanner, planProgress, updatePlanProgress } from '../src/progress.ts';
import { WEB_TOOLS, webRateLimited } from '../src/quota.ts';

test('saved old-name results retain citations, evidence, progress and rate-limit handling without admitting old tools', async t => {
  const historical: ToolResult[] = JSON.parse(await readFile(new URL('./fixtures/legacy-web-results.json', import.meta.url), 'utf8'));
  const folder = await mkdtemp(join(tmpdir(), 'fictional-web-history-')); t.after(() => rm(folder, { recursive: true, force: true }));
  let oldEvidence: unknown;
  for (const prefix of ['', 'hearalong_']) {
    const results = historical.map(result => ({ ...result, name: prefix + result.name }));
    const evidence = webEvidence(results);
    if (!prefix) oldEvidence = evidence; else assert.deepEqual(evidence, oldEvidence);
    const checked = checkWebSource({ id: 1, url: 'https://example.test/lantern', quote: 'Lanterns belong on shelf seven.' }, evidence);
    assert.equal(checked.status, 'quote found');
    const recorder = new EvidenceRecorder(folder, { cwd: folder, locate: async () => null });
    for (const result of results) await recorder.record(result);
    const saved = await recorder.read();
    assert.equal(saved.items.length, 2);
    assert.ok(saved.items.every(item => item.tool === 'fetch' && item.text === 'Lanterns belong on shelf seven.'));
    assert.deepEqual((await EvidenceRecorder.read(folder))?.items, saved.items, 'persisted evidence still reads');
    const progress = planProgress(Date.now(), 1), scanner = new ItemScanner([], () => {});
    for (const result of results) updatePlanProgress(progress, { type: 'tool_execution_end', toolName: result.name }, scanner);
    assert.equal(progress.pages, 2);
    assert.equal(webRateLimited(results[3]), true);
    assert.equal(webRateLimited(results[0]), false);
  }
  assert.deepEqual(WEB_TOOLS, ['hearalong_web_search', 'hearalong_fetch_content', 'hearalong_get_search_content'], 'launch-facing list has no legacy aliases');
});
