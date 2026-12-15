import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Corrector, fillerOnly, type GlossaryTerm } from '../src/correction.ts';
import { MeetingStore } from '../src/store.ts';
import type { Recognition } from '../src/recognizer.ts';

const unrelated: GlossaryTerm[] = [{ term: 'prototype', spokenVariants: [] }];
const cases: [string, boolean][] = [
  ['我们周五发布模型', false], ['嗯，对', false], ['um, 那个', false], ['uh huh', true], ['42', false],
  ['um 42', false], ['４２', false], ['٤٢', false], ['um α', false], ['да', false], ['café', false],
  ['', false], ['...', false], ['🙂', false], ['um ⺀', false], ['Well, okay.', true], ['Um, hmm.', true],
];
for (const [text, filler] of cases) for (const terms of [[], unrelated]) test(`filler ${JSON.stringify(text)} with ${terms.length} glossary terms`, () => {
  assert.equal(fillerOnly(text, terms), filler);
});

test('common filler phrases are still sent when they hold a glossary term, variant, heard form or learned phrase', () => {
  for (const terms of [
    [{ term: 'uh huh', spokenVariants: [] }],
    [{ term: 'prototype', spokenVariants: ['uh huh'] }],
    [{ term: 'prototype', spokenVariants: [], heard: ['uh huh'] }],
  ]) assert.equal(fillerOnly('uh huh', terms), false);
  assert.equal(fillerOnly('uh huh', unrelated, { prototype: ['uh huh'] }), false);
});

const lines = ['我们周五发布模型', '嗯，对', 'um, 那个', 'uh huh', '42'];
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'correction-filler-'));
  const store = new MeetingStore(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const meeting = store.createMeeting('Fictional prototype meeting');
  for (const [i, text] of lines.entries()) {
    const chunk = await store.addPcm(meeting.id, 'mic:fictional', i, i * 5000, 16000, Buffer.alloc(64000));
    const recognition: Recognition = { text, words: [], backend: 'scripted', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' };
    store.completeChunk(chunk.id, recognition);
  }
  return { store, meeting };
}
for (const matching of [false, true]) test(`corrector sends Mandarin, mixed and digit lines; matching glossary variant=${matching}`, async t => {
  const { store, meeting } = await fixture(t);
  const terms = matching ? [{ term: 'prototype', spokenVariants: ['uh huh'] }] : unrelated;
  const prompts: string[] = [];
  const corrector = new Corrector({ store, clock: () => 100_000,
    glossaryFor: async () => ({ version: 1, origin: 'user', builtAt: 0, terms }),
    ask: async prompt => { prompts.push(prompt); return { text: '{"edits":[]}' }; },
  });
  assert.equal(await corrector.tick(meeting.id), 'done');
  assert.equal(prompts.length, 1);
  const sent = [...prompts[0].matchAll(/^\[[^\]]+\] (.*)$/gm)].map(m => m[1]);
  assert.deepEqual(sent, matching ? lines : lines.filter(line => line !== 'uh huh'));
  const stats = corrector.state(meeting.id).stats;
  assert.equal(stats.linesSent, matching ? 5 : 4);
  assert.equal(stats.linesSkipped ?? 0, matching ? 0 : 1);
  assert.ok(store.segments(meeting.id).every(s => s.correctionChecked));
  assert.deepEqual(store.segments(meeting.id).map(s => s.text), lines, 'classification never rewrites the speech');
});
test('without a glossary the corrector still does not call a model or silently check the lines', async t => {
  const { store, meeting } = await fixture(t);
  const corrector = new Corrector({ store, clock: () => 100_000, glossaryFor: async () => null,
    ask: async () => { assert.fail('no correction call without a glossary'); },
  });
  assert.equal(await corrector.tick(meeting.id), 'skipped');
  assert.ok(store.segments(meeting.id).every(s => !s.correctionChecked));
});
