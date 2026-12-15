import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanWindow, validateItems } from '../src/board.ts';
import { validateNotes, type Snapshot } from '../src/notes.ts';
import { checkPlans } from '../src/plans/validate.ts';
import { contradicts } from '../src/quote-meaning.ts';
import { lostMarks, markCounts } from '../src/transcript-words.ts';
import type { SavedEvidence } from '../src/plans/evidence.ts';
import type { Segment } from '../src/store.ts';
import { PINS, rawPlan } from './plans-fixture.ts';
import { faithful, contradictions, limitations, type MeaningPair } from './fixtures/quote-meaning.ts';

function context(quotes: string[]) {
  const segments = quotes.map((text, i): Segment & { ref: string } => ({ id: `id${i}`, ref: `S${i + 1}`, text, originalText: text,
    meetingId: 'fictional', chunkId: 'chunk', source: 'mic', ord: i, state: 'final', timing: 'word', startMs: i * 1000, endMs: (i + 1) * 1000,
    correctionChecked: 0, revision: 1, edits: '[]' }));
  const snapshot: Snapshot = { segments, meetingId: 'fictional', title: 'Experiment', takenAt: 0, terms: [], glossaryVersion: null,
    inputHash: 'fictional', coverage: { chunks: 1, untilMs: quotes.length * 1000, gaps: [], pendingChunks: 0, uncorrected: 0 } };
  const evidence: SavedEvidence = { schema: 1, items: [], state: { items: 0, bytes: 0, cut: 0, dropped: 0, full: false, error: null } };
  return { snapshot, window: scanWindow(segments, {})!, plans: { run: 'r', pins: PINS, evidence,
    refs: { notes: [], roots: [], lines: segments.map(s => ({ ref: s.ref, segmentId: s.id, startMs: s.startMs, text: s.text, originalText: s.originalText })) } } };
}
function board(p: MeaningPair) {
  return validateItems({ items: [{ text: p.item, quote: p.quotes[0], cites: ['S1'], type: 'claim', confidence: 'high', materials: false, nonProject: false }] }, context(p.quotes).window);
}
function notes(p: MeaningPair) {
  return validateNotes({ decisions: [{ text: p.item, quotes: p.quotes, cites: p.quotes.map((_, i) => `S${i + 1}`) }] }, context(p.quotes).snapshot).notes;
}
function plans(p: MeaningPair) {
  return checkPlans({ plans: [rawPlan({ from: ['S1'], stateNow: [{ id: 'k1', text: p.item, source: { type: 'transcript', ref: 'S1', quote: p.quotes[0] } }] })] }, context(p.quotes).plans);
}

test('fixture size and shared checker contract: faithful paraphrases pass and mismatches are caught', () => {
  assert.ok(faithful.length >= 30);
  assert.ok(contradictions.length >= 15);
  for (const p of faithful) assert.equal(contradicts(p.item, p.quotes), null, JSON.stringify(p));
  for (const p of contradictions) assert.match(contradicts(p.item, p.quotes) ?? '', /contradicts.*quote/i, JSON.stringify(p));
});

test('signed numbers stay exact without numeric precision loss or phrase-boundary borrowing', () => {
  assert.equal(contradicts('Use 9007199254740993 samples.', ['Use 9007199254740992 samples.'])?.includes('number'), true);
  assert.match(contradicts('Use 3,400 samples.', ['Use 3，400 samples.'])!, /number 3400/);
  assert.equal(contradicts('Use 3400 samples.', ['Use 3,400 samples.']), null);
  assert.match(contradicts('Use 42 samples.', ['Use forty', 'two samples.'])!, /number 42/);
  assert.match(contradicts('We will release.', ['We will not', 'only inspect but also release.'])!, /negation/);
  assert.equal(contradicts('Set −5 degrees.', ['Set -5 degrees.']), null);
  assert.match(contradicts('Set 5 degrees.', ['Set -5 degrees.'])!, /number 5/);
});

test('positive-idiom normalization never weakens the memory counters or crosses sentence punctuation', () => {
  assert.equal(markCounts('这个方案非常重要').negations, 1);
  assert.deepEqual(lostMarks('这个方案非常重要', '这个方案重要'), ['<negation>']);
  assert.equal(contradicts('This is very important.', ['这个方案非常重要']), null);
  for (const quote of ['检查测试区。别发布模型。', '这个模型并非常规模型。', '我们不会继续识别这个模型。']) {
    assert.match(contradicts('We will release the model.', [quote])!, /negation/, quote);
  }
});

test('bounded lexical guard explicitly sends unsupported paraphrases to review', () => {
  assert.match(contradicts('Postpone the release.', ['We will not release before Friday.'])!, /negation/);
  assert.match(contradicts('Use 40 samples.', ['我们需要四十个样本。'])!, /number 40/);
  assert.equal(contradicts('Discuss this.', []), null, 'the caller still owns missing or invalid quote checks');
});

for (const [i, p] of contradictions.entries()) {
  test(`Board contradiction ${i + 1}: ${p.item}`, () => {
    const b = board(p);
    assert.equal(b.kept.length, 0, 'Board must not publish the opposite meaning with a real quote');
    assert.match(b.dropped[0].reason, /contradicts.*quote/i);
  });
  test(`Notes contradiction ${i + 1}: ${p.item}`, () => {
    const n = notes(p);
    assert.equal(n.decisions.length, 0);
    assert.match(n.needsReview[0].reviewReason!, /contradicts.*quote/i);
    assert.deepEqual(n.needsReview[0].quotes?.map(q => q.quoteIn), p.quotes.map(() => 'corrected'), 'the quote evidence itself is still valid');
  });
  test(`Plans contradiction ${i + 1}: ${p.item}`, () => {
    const r = plans(p);
    assert.equal(r.evidence['r:k1'].result.ok, false);
    assert.match(r.evidence['r:k1'].result.reason!, /contradicts.*quote/i);
    assert.ok(r.plans[0].review.some(row => row.item === 'r:k1'));
    assert.equal(r.plans[0].answer?.check, 'unchecked', 'a contradictory source cannot verify an answer that uses it');
  });
}

for (const [i, p] of faithful.entries()) test(`faithful ${i + 1}: ${p.item}`, () => {
  const n = notes(p);
  assert.deepEqual(n.needsReview, []);
  assert.equal(n.decisions.length, 1);
  if (p.quotes.length === 1) {
    assert.deepEqual(board(p).dropped, []);
    assert.equal(plans(p).evidence['r:k1'].result.ok, true);
  }
});

test('Plans apply the same meaning rule to read files and fetched pages, preserving evidence', () => {
  const quote = 'We will not release the model before Friday.', item = 'We will release the model before Friday.';
  for (const kind of ['file', 'web'] as const) {
    const c = context([quote]).plans;
    c.evidence.items = kind === 'file' ? [{ id: 'e1', tool: 'read', call: 'fictional', root: 'R1', path: 'sample.md', abs: '/fictional/sample.md', requested: {},
      blocks: [{ from: 1, lines: [quote] }], hash: 'fixture', cut: false }]
      : [{ id: 'e1', tool: 'fetch', call: 'fictional', url: 'https://example.org/sample', title: 'Fixture', text: quote, hash: 'fixture', cut: false }];
    const refs = { ...c.refs, roots: [{ ref: 'R1', id: 'root', path: '/fictional', kind: 'folder' as const, label: 'fixture' }] };
    const source = kind === 'file' ? { type: 'file', path: 'R1/sample.md', line: 1, quote } : { type: 'web', url: 'https://example.org/sample', quote };
    const checked = checkPlans({ plans: [rawPlan({ from: ['S1'], stateNow: [{ id: 'k1', text: item, source }] })] }, { ...c, refs });
    const entry = checked.evidence['r:k1'];
    assert.equal(entry.result.ok, false);
    assert.match(entry.result.reason!, /contradicts.*quote/);
    assert.equal(entry.source?.quote, quote);
    assert.equal(entry.result.excerpt, quote);
    assert.equal(entry.evidence, 'e1');
  }
});

test('failed provenance retains its own reason instead of becoming a meaning match', () => {
  const quote = 'We will not release the model before Friday.', c = context([quote]);
  const invented = 'We will release an entirely different prototype tomorrow.';
  const b = validateItems({ items: [{ text: 'We will not release.', quote: invented, cites: ['S1'], type: 'claim', confidence: 'high', materials: false, nonProject: false }] }, c.window);
  assert.equal(b.dropped[0].reason, 'quote not found in the cited lines');
  const n = validateNotes({ decisions: [{ text: 'We will not release.', quote: invented, cites: ['S1'] }] }, c.snapshot).notes;
  assert.equal(n.needsReview[0].reviewReason, 'quote not found in the cited lines');
  const p = checkPlans({ plans: [rawPlan({ from: ['S1'], stateNow: [{ id: 'k1', text: 'We will not release.', source: { type: 'transcript', ref: 'S1', quote: invented } }] })] }, c.plans);
  assert.equal(p.evidence['r:k1'].result.reason, 'quote not found in that line');
});

test('contradicting Notes items cannot override a non-project range as verified project evidence', () => {
  const c = context(['We will not release the model before Friday.']);
  const entries = ['We will release the model.', 'We will release before Friday.', 'We will release this prototype.'].map(text => ({ text, quote: c.snapshot.segments[0].text, cites: ['S1'] }));
  const n = validateNotes({ decisions: entries, otherTalk: [{ from: 'S1', to: 'S1', label: 'Other discussion' }] }, c.snapshot).notes;
  assert.equal(n.needsReview.length, 3);
  assert.equal(n.otherTalk.length, 1);
});

test('faithful over-length items still help override a mislabeled otherTalk range', () => {
  const quotes = ['Keep the striped lanterns on the workshop rack.', 'Store the painted crates in the workshop cupboard.', 'Use the wooden labels for the next experiment.'];
  const c = context(quotes);
  const entries = quotes.map((quote, i) => ({ text: i === 2 ? `${quote} `.repeat(9).trim() : quote, quote, cites: [`S${i + 1}`] }));
  assert.ok(entries[2].text.length > 300);
  const n = validateNotes({ decisions: entries, otherTalk: [{ from: 'S1', to: 'S3', label: 'Other discussion' }] }, c.snapshot).notes;
  assert.equal(n.otherTalk.length, 0);
  assert.equal(n.decisions.length, 2);
  assert.equal(n.needsReview.length, 1);
  assert.equal(n.needsReview[0].reviewReason, 'too long for one claim');
});

test('one same-script quote cannot lose negation; unaligned multiple quotes compare presence', () => {
  assert.match(contradicts('We will release without testing.', ['We will not release without testing.'])!, /negation/);
  assert.match(contradicts('我们会在没有测试时发布。', ['我们不会在没有测试时发布。'])!, /negation/);
  assert.equal(contradicts('We will not release.', ['我们不能在没有测试的情况下发布。']), null, 'translations compare presence, not language-dependent counts');
  assert.equal(contradicts('We will not release without testing.', ['We will not release.', 'We will test the model.']), null, 'multiple quotes compare presence without claiming clause alignment');
  assert.equal(contradicts('We will not release without testing.', ['We will not release.', 'We will not skip testing.']), null);
});

test('comparison-only Han idioms never hide a nearby real negative or conditional', () => {
  for (const quote of ['我们不同意发布这个实验模型。', '若干预失败，我们需要重新测试。', '我们不得不不发布这个模型。']) {
    assert.ok(contradicts('Release the model.', [quote]), quote);
  }
  assert.ok(markCounts('我们不得不比较不同类别和无线设备。').negations >= 5);
  assert.deepEqual(lostMarks('我们不得不发布。', '我们发布。'), ['<negation>']);
  assert.equal(markCounts('除非测试通过').negations, 1, 'memory still counts 非 in 除非');
});

test('negative idioms deliberately require a marked paraphrase, including the former positive fixtures', () => {
  for (const [item, quote] of [
    ['Release on Friday is fine.', 'No problem, we can release the prototype on Friday.'],
    ['The budget is fine.', 'There are no issues with the proposed experimental budget.'],
    ['The experiment is safe.', 'There is nothing to worry about in this experiment.'],
    ['The model is fast and accurate.', 'The model is not only fast but also accurate.'],
    ['The setup is fine.', 'There is nothing wrong with this experimental setup.'],
    ['Release is allowed.', 'Nothing prevents us from releasing the experimental prototype on Friday.'],
    ['The budget is fine.', '没问题，这个预算可以用于我们的实验。'],
  ]) {
    assert.match(contradicts(item, [quote])!, /negation/);
    const n = notes({ item, quotes: [quote] });
    assert.equal(n.decisions.length, 0);
    assert.match(n.needsReview[0].reviewReason!, /negation/);
  }
  assert.equal(contradicts("Latency isn't a problem.", ['Latency is not a problem.']), null);
  assert.equal(contradicts('There are no issues with the budget.', ['这个预算没有问题。']), null);
});

for (const p of limitations) test(`original fixture limit: ${p.limit}: ${p.item}`, () => {
  if (p.review) assert.ok(contradicts(p.item, p.quotes));
  else assert.equal(contradicts(p.item, p.quotes), null);
});

test('all Notes quotes are considered together; none can supply an invented number', () => {
  const p = { item: 'We need 40 samples and 2 controls.', quotes: ['We need 40 samples for this experiment.', 'We also need 2 controls for the experimental comparison.'] };
  assert.equal(notes(p).decisions.length, 1);
  assert.equal(notes({ ...p, item: 'We need 40 samples and 3 controls.' }).needsReview.length, 1);
  const third = 'We will not release the model before Friday.';
  assert.equal(notes({ item: 'We will release the model on Friday.', quotes: [...p.quotes, third] }).needsReview.length, 1);
});
