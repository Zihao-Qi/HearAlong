import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MeetingStore } from '../src/store.ts';
import { Memory, type Item } from '../src/memory.ts';
import { Proposals, plan, sourcesFromNotes, lostMarks } from '../src/proposals.ts';
import type { NoteItem, NotesRecord } from '../src/notes.ts';
import { Cooldowns, QUOTA } from '../src/quota.ts';

const P = 'project-1';
const note = (section: NoteItem['section'], text: string, cite: string, owner: string | null = null): NoteItem =>
  ({ section, text, cites: [cite], startMs: 1000, quote: text.split(' ').slice(0, 4).join(' '), quoteIn: 'corrected', owner });
function notes(meetingId: string, version: number, items: NoteItem[]): NotesRecord {
  const sources = Object.fromEntries(items.flatMap(i => i.cites).map((c, n) => [c, { startMs: 1000 * n, endMs: 1000 * n + 900, text: `line ${c}`, originalText: `line ${c}`, revision: 0 }]));
  const by = (s: string) => items.filter(i => i.section === s);
  return { version, createdAt: 1, model: 'test', meetingId, title: 'M', input: { inputHash: `h${version}`, coverage: { untilMs: 0, chunks: 0, pendingChunks: 0, gaps: [], uncorrected: 0 }, glossaryVersion: null, segments: items.length, takenAt: 0 },
    notes: { suggestedTitle: null, summary: [], decisions: by('decisions'), actions: by('actions'), openQuestions: by('openQuestions'), otherMatters: [], needsReview: [], otherTalk: [] }, sources, dropped: [] };
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-proposals-'));
  const store = new MeetingStore(directory);
  let now = 1000;
  const memory = new Memory(store, () => now++);
  const answers: unknown[] = [];
  const calls: string[] = [];
  const notesBy = new Map<string, NotesRecord>();
  const proposals = new Proposals(store, memory, { directory, clock: () => now++, notesFor: async id => notesBy.get(id) ?? null, projectOf: () => P,
    runner: async ({ inputPath }) => { calls.push(inputPath); return { text: JSON.stringify(answers.shift()) } as any; } });
  const run = async (meetingId: string) => { await proposals.start(meetingId); while (proposals.busy(meetingId)) await new Promise(r => setTimeout(r, 5)); return proposals.run(meetingId)!; };
  return { store, memory, proposals, answers, calls, notesBy, run, async close() { await proposals.close(); store.close(); await rm(directory, { recursive: true, force: true }); } };
}
const seed = (memory: Memory, texts: [string, string][]) => memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: texts.map(([type, text]) => ({ op: 'create' as const, type: type as Item['type'], text, source: { kind: 'app' as const } })) });

test('chat and agent notes can propose superseding a decision', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['decision', 'Store the painted miniatures in the glass cabinet']]);
    const text = 'Use foam trays for the painted miniatures instead.';
    const runner = async () => ({ text: JSON.stringify({ results: [{ source: 'S1', changes: [{ kind: 'update', target: 'D-1', sure: true, supersede: true }] }] }) });
    const chat = await f.proposals.interpret(P, text, runner as any);
    const agent = await f.proposals.interpretNotes(P, [{ text, source: { kind: 'agent', note: text } }], runner as any);
    for (const result of [chat, agent]) {
      assert.deepEqual(result.dropped, []);
      assert.equal(result.plans.length, 1);
      assert.equal(result.plans[0].lane, 'ok');
      assert.deepEqual(result.plans[0].changes.map(c => c.op), ['create', 'supersede']);
    }
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: chat.plans[0].changes });
    assert.equal(f.memory.item(P, 'D-1')!.fields.supersededBy, 'D-2');
  } finally { await f.close(); }
});

test('over-long chat and agent replacement decisions are dropped without losing a final condition', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['decision', 'Store the painted miniatures in the glass cabinet']]);
    const condition = 'Only after the foam adhesive has cured.';
    const text = `${'Use foam trays for the painted miniatures. '.repeat(18)}${condition}`;
    assert.ok(text.length > 600 && text.length <= 1000, 'a valid chat input exceeds the item limit');
    assert.ok(text.indexOf(condition) > 600, 'clipping would lose the final condition');
    const runner = async () => ({ text: JSON.stringify({ results: [{ source: 'S1', changes: [{ kind: 'update', target: 'D-1', sure: true, supersede: true }] }] }) });
    const chat = await f.proposals.interpret(P, text, runner as any);
    const agent = await f.proposals.interpretNotes(P, [{ text, source: { kind: 'agent', note: text } }], runner as any);
    for (const result of [chat, agent]) {
      assert.deepEqual(result.plans, [], 'an over-long replacement must not be offered for acceptance');
      assert.equal(result.dropped.length, 1);
      assert.match(result.dropped[0], /replacement.*600 characters/i);
    }
    assert.equal(f.memory.item(P, 'D-1')!.status, 'in force');
    assert.equal(f.memory.item(P, 'D-2'), undefined);
  } finally { await f.close(); }
});

test('brief rewrites receive recorded answers, owners and conditions after changes', async () => {
  const f = await fixture();
  let proposals: Proposals | undefined;
  try {
    seed(f.memory, [['question', 'Which token trays?'], ['todo', 'Label the drawers'], ['decision', 'Use felt liners']]);
    f.memory.saveBrief(P, 'Sorting the club cupboard.', 'user', { kind: 'app' }, null);
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [
      { op: 'answer', item: 'Q-1', text: 'Use the cork trays.', source: { kind: 'app' } },
      { op: 'edit', item: 'T-1', owner: 'Tamsin', source: { kind: 'app' } },
      { op: 'edit', item: 'D-1', fields: { conditions: 'only for dry pieces' }, source: { kind: 'app' } },
    ] });
    let input = '';
    proposals = new Proposals(f.store, f.memory, { directory: f.store.directory, clock: () => 10_000, projectOf: () => P,
      notesFor: async () => notes('m1', 1, [note('actions', 'Nothing else to record.', 'a')]),
      runner: async () => ({ text: '{"results":[{"source":"S1","changes":[{"kind":"skip"}]}]}' }) as any,
      briefRunner: async ({ inputPath }) => { input = await readFile(inputPath, 'utf8'); return { text: '{"brief":"Updated."}' } as any; } });
    await proposals.start('m1');
    while (proposals.busy('m1')) await new Promise(r => setTimeout(r, 5));
    assert.equal(proposals.run('m1')!.state, 'done');
    assert.match(input, /Q-1 answer: Which token trays\? · owner: — · answer: Use the cork trays\./);
    assert.match(input, /T-1 edit: Label the drawers · owner: Tamsin/);
    assert.match(input, /D-1 edit: Use felt liners · owner: — · conditions: only for dry pieces/);
    assert.equal(f.memory.brief(P)!.text, 'Updated.');
  } finally { await proposals?.close(); await f.close(); }
});

test('the brief follows the user\'s Accepts once, a little later, and not while a run of the project is going', async () => {
  const f = await fixture();
  const briefs: string[] = [];
  const proposals = new Proposals(f.store, f.memory, { directory: f.store.directory, clock: () => Date.now(), projectOf: id => { if (id !== 'm1') throw Object.assign(new Error('Meeting not found.'), { status: 404 }); return P; }, briefDelayMs: 30,
    notesFor: async () => notes('m1', 1, [note('actions', 'Label the drawers.', 'a'), note('actions', 'Count the tokens.', 'b')]),
    runner: async () => ({ text: '{"results":[{"source":"S1","changes":[{"kind":"new"}]},{"source":"S2","changes":[{"kind":"new"}]}]}' }) as any,
    briefRunner: async ({ inputPath }) => { briefs.push(await readFile(inputPath, 'utf8')); return { text: `{"brief":"Brief ${briefs.length}."}` } as any; } });
  try {
    await proposals.start('m1');
    while (proposals.busy('m1')) await new Promise(r => setTimeout(r, 5));
    assert.equal(briefs.length, 0, 'the run recorded nothing, so no brief yet');
    const [a, b] = proposals.list(P);
    proposals.accept(P, a.id, { requestId: 'r1' });
    proposals.briefSoon(P, 'm1');
    proposals.accept(P, b.id, { requestId: 'r2' });
    proposals.briefSoon(P, 'm1');
    for (let i = 0; i < 200 && !briefs.length; i++) await new Promise(r => setTimeout(r, 5));
    await new Promise(r => setTimeout(r, 60));
    assert.equal(briefs.length, 1, 'two Accepts in a row give one rewrite');
    assert.match(briefs[0], /T-1 create: Label the drawers/);
    assert.match(briefs[0], /T-2 create: Count the tokens/);
    assert.equal(f.memory.brief(P)!.text, 'Brief 1.');
    proposals.briefSoon(P, 'm1');
    await new Promise(r => setTimeout(r, 80));
    assert.equal(briefs.length, 1, 'nothing changed since the brief: no rewrite');
    // An Accept undone a moment later cancels out; an Undo of something the brief knew is a change.
    f.memory.apply(P, { requestId: 'r3', actor: 'user', changes: [{ op: 'create', type: 'todo', text: 'Oil the hinges', source: { kind: 'app' } }] });
    f.memory.undo(P, f.memory.events(P).find(e => e.item === 'T-3' && e.op === 'create')!.batch, 'u1');
    proposals.briefSoon(P, null);
    await new Promise(r => setTimeout(r, 80));
    assert.equal(briefs.length, 1, 'added and undone before any brief: no rewrite');
    f.memory.undo(P, f.memory.events(P).find(e => e.item === 'T-1' && e.op === 'create')!.batch, 'u2');
    proposals.briefSoon(P, 'a-deleted-meeting');
    for (let i = 0; i < 200 && briefs.length < 2; i++) await new Promise(r => setTimeout(r, 5));
    assert.match(briefs[1], /T-1 an earlier change undone/);
    assert.match(briefs[1], /no meeting: the user reviewed suggestions/);
  } finally { await proposals.close(); await f.close(); }
});

test('an answer given while the brief is being rewritten gets its own rewrite', async () => {
  const f = await fixture();
  const briefs: string[] = [];
  let during: (() => void) | null = null;
  const proposals = new Proposals(f.store, f.memory, { directory: f.store.directory, clock: () => (f.memory as unknown as { clock: () => number }).clock(), projectOf: () => P, briefDelayMs: 10,
    notesFor: async () => null, runner: null as any,
    briefRunner: async ({ inputPath }) => { briefs.push(await readFile(inputPath, 'utf8')); during?.(); during = null; return { text: `{"brief":"Brief ${briefs.length}."}` } as any; } });
  try {
    seed(f.memory, [['todo', 'Label the drawers']]);
    during = () => seed(f.memory, [['todo', 'Count the tokens']]); // the user's next answer, mid-rewrite
    proposals.briefSoon(P, null);
    for (let i = 0; i < 200 && briefs.length < 1; i++) await new Promise(r => setTimeout(r, 5));
    await new Promise(r => setTimeout(r, 20));
    proposals.briefSoon(P, null);
    for (let i = 0; i < 200 && briefs.length < 2; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(briefs.length, 2);
    assert.doesNotMatch(briefs[0], /Count the tokens/);
    assert.match(briefs[1], /T-2 create: Count the tokens/);
  } finally { await proposals.close(); await f.close(); }
});

test('every change waits as a suggestion; flags still say what to check (unsure, closed, duplicate, conditional, changed meaning)', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['todo', 'Ask Tamsin where the club keeps the spare padlock keys'], ['question', 'Can the blue cupboard hold the large game boxes?'],
      ['todo', 'Pack 12 blank scorecards into each demo kit'], ['decision', 'Keep the wooden tokens in the blue cupboard']]);
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'status', item: 'T-1', to: 'done', source: { kind: 'app' } }] });
    const items = f.memory.items(P);
    // Sources are numbered by section: decisions, then actions, then open questions.
    const record = notes('m2', 1, [
      note('decisions', 'If the lids fit, stack the green token trays.', 'f'),
      note('decisions', 'Move the wooden tokens to the rolling trolley.', 'h'),
      note('actions', 'Attach felt pads to the demo boards.', 'a'),
      note('actions', 'Pack 48 blank scorecards into each demo kit.', 'd'),
      note('actions', 'Ask Tamsin about the spare padlock keys again.', 'e'),
      note('actions', 'Keep the wooden tokens in the blue cupboard and count them.', 'g'),
      note('openQuestions', 'Can the blue cupboard hold our large game boxes?', 'b'),
      note('openQuestions', 'Where can the large game boxes be stored?', 'c'),
    ]);
    const sources = sourcesFromNotes(record);
    const { plans, dropped } = plan({ results: [
      { source: 'S1', changes: [{ kind: 'new' }] },
      { source: 'S2', changes: [{ kind: 'update', target: 'D-1', sure: true, supersede: true }, { kind: 'update', target: 'T-99', status: 'done' }] },
      { source: 'S3', changes: [{ kind: 'new' }] },
      { source: 'S4', changes: [{ kind: 'same', target: 'T-2', sure: true }] },
      { source: 'S5', changes: [{ kind: 'same', target: 'T-1', sure: true }] },
      { source: 'S6', changes: [{ kind: 'new' }] },
      { source: 'S7', changes: [{ kind: 'same', target: 'Q-1', sure: true }] },
      { source: 'S8', changes: [{ kind: 'same', target: 'Q-1', sure: false, reason: 'related, not the same' }] },
    ] }, sources, items);
    assert.deepEqual(plans.map(p => [p.kind, p.lane]), [['new', 'ok'], ['update', 'ok'], ['new', 'ok'], ['same', 'ok'], ['same', 'ok'], ['new', 'ok'], ['same', 'ok'], ['same', 'ok']]);
    assert.match(plans[0].flags.join(), /conditional/);
    assert.match(plans[3].flags.join(), /48/, 'a number the target lacks');
    assert.match(plans[4].flags.join(), /T-1 is done/);
    assert.equal(plans[5].flags.length, 0, 'a to-do resembling a decision is not a duplicate across types');
    assert.deepEqual(plans[7].flags, ['AI unsure']);
    assert.equal(dropped.length, 1, 'an unknown target is dropped, not shown');
    assert.deepEqual(lostMarks('Do not sleeve cards if damp', 'Sleeve cards'), ['<negation>', '<condition>']);
  } finally { await f.close(); }
});

test('a run records nothing by itself: every change waits as a suggestion, and reruns remember everything', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['todo', 'Ask Tamsin where the club keeps the spare padlock keys']]);
    f.notesBy.set('m2', notes('m2', 1, [note('actions', 'Clean the felt-lined dice trays.', 'a'), note('actions', 'Ask Tamsin where the spare padlock keys are kept.', 'b'),
      note('openQuestions', 'Will the folding tables fit the larger playmats?', 'c'), note('actions', 'Count the wooden tokens.', 'd')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }, { source: 'S2', changes: [{ kind: 'same', target: 'T-1', sure: true }] },
      { source: 'S3', changes: [{ kind: 'update', target: 'T-1', sure: true, status: 'done' }] }, { source: 'S4', changes: [{ kind: 'new' }] }] });
    const run = await f.run('m2');
    assert.equal(run.state, 'done', run.error ?? '');
    assert.deepEqual([run.summary!.auto, run.summary!.ok], [0, 4]);
    assert.deepEqual(f.memory.items(P).map(i => [i.id, i.confirmed]), [['T-1', true]], 'nothing is recorded until the user says yes');
    assert.equal(f.memory.timeline(P, 'T-1').length, 1, 'not even a "raised again" link');
    const pending = f.proposals.list(P);
    assert.deepEqual(pending.map(p => p.kind), ['new', 'same', 'update', 'new']);
    // Add one new item, reject the status change: a rerun of the same notes calls no model and brings nothing back.
    f.proposals.accept(P, pending[0].id, { requestId: randomUUID() });
    assert.deepEqual(f.memory.items(P).map(i => [i.id, i.confirmed]), [['T-1', true], ['T-2', true]], 'an accepted item is the user\'s, confirmed');
    f.proposals.reject(P, pending[2].id);
    const calls = f.calls.length;
    const again = await f.run('m2');
    assert.equal(f.calls.length, calls, 'nothing new to ask about');
    assert.deepEqual([again.summary!.auto, again.summary!.ok], [0, 0]);
    assert.deepEqual(f.proposals.list(P).map(p => p.id), [pending[1].id, pending[3].id], 'the unanswered suggestions still wait');
  } finally { await f.close(); }
});

test('rewritten notes: a waiting suggestion of the same note shows the Board cards the current notes match it with', async () => {
  const f = await fixture();
  try {
    const withCards = (version: number, cards: Record<string, number>) => {
      const record = notes('m1', version, [{ ...note('actions', 'Label the drawers.', 'a'), ...(Object.keys(cards).length ? { cards: Object.keys(cards) } : {}) }]);
      record.cards = Object.fromEntries(Object.entries(cards).map(([id, startMs]) => [id, { type: 'action' as const, text: 'Label the drawers', startMs }]));
      return record;
    };
    f.notesBy.set('m1', withCards(1, { C1: 2000 }));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }] });
    assert.equal((await f.run('m1')).state, 'done');
    const [first] = f.proposals.list(P);
    assert.deepEqual((first.source as any).cards, [{ id: 'C1', startMs: 2000 }]);
    // Rewritten: the same bullet, now matched with another card. No model call; the row follows the new notes.
    f.notesBy.set('m1', withCards(2, { C2: 5000 }));
    const calls = f.calls.length;
    assert.equal((await f.run('m1')).state, 'done');
    assert.equal(f.calls.length, calls, 'the note was handled before');
    const [second] = f.proposals.list(P);
    assert.equal(second.id, first.id, 'the same suggestion still waits');
    // Only the cards follow: the notes version and place stay, as a plan's "For" tag finds the bullet by them.
    assert.deepEqual([(second.source as any).cards, (second.source as any).notesVersion, (second.source as any).index], [[{ id: 'C2', startMs: 5000 }], 1, 0]);
    assert.ok(f.proposals.revision > 0, 'the refresh changes the project stamp');
    // Skipped, then the notes are rewritten: Undo brings the row back with the current cards.
    f.proposals.reject(P, first.id);
    f.notesBy.set('m1', withCards(3, { C3: 7000 }));
    await f.run('m1');
    f.proposals.reopen(P, first.id);
    assert.deepEqual((f.proposals.list(P)[0].source as any).cards, [{ id: 'C3', startMs: 7000 }]);
    // A Yes covers the cards the row showed: one drawn before the refresh (C2) is refused, "Add all new" leaves it waiting.
    assert.throws(() => f.proposals.accept(P, first.id, { requestId: randomUUID(), cards: ['C2'] }), /now names other Board cards/);
    assert.deepEqual(f.proposals.acceptEach(P, [first.id], randomUUID(), { [first.id]: ['C2'] }).skipped, [first.id]);
    const added = f.proposals.accept(P, first.id, { requestId: randomUUID(), cards: ['C3'] });
    const item = Object.values(added.created)[0] as string;
    assert.deepEqual((f.memory.timeline(P, item).at(-1)?.source as any)?.cards, [{ id: 'C3', startMs: 7000 }], 'the Add records the cards it saw');
    // Added, then the notes are rewritten: Undo of the Add brings the row back with the current cards.
    f.notesBy.set('m1', withCards(4, { C4: 9000 }));
    await f.run('m1');
    f.memory.undo(P, added.batch, randomUUID());
    f.proposals.undone(P, added.batch);
    assert.deepEqual((f.proposals.list(P)[0].source as any).cards, [{ id: 'C4', startMs: 9000 }]);
    // Rewritten again without a card match: no card is shown, and a Yes that saw none goes through.
    f.notesBy.set('m1', withCards(5, {}));
    await f.run('m1');
    assert.equal((f.proposals.list(P)[0].source as any).cards, undefined);
    // The same words cited at another moment (another line id): the same key, but that bullet's cards are not this row's.
    const moved = withCards(6, { C9: 11000 });
    moved.notes.actions[0] = { ...moved.notes.actions[0], cites: ['z'] };
    moved.sources = { z: { ...moved.sources.a, startMs: 60_000, endMs: 60_900 } };
    f.notesBy.set('m1', moved);
    await f.run('m1');
    const kept = f.proposals.list(P)[0];
    assert.deepEqual([kept.id, (kept.source as any).cards], [first.id, undefined]);
    // A page from before the check sends no cards: a refreshed row asks for a reload instead of being added unseen.
    assert.throws(() => f.proposals.accept(P, first.id, { requestId: randomUUID() }), /Reload the page/);
    f.proposals.accept(P, first.id, { requestId: randomUUID(), cards: [] });
  } finally { await f.close(); }
});

test('rewritten notes: cards follow only when every cited line is the same, past the first eight', async () => {
  const f = await fixture();
  try {
    const cites = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
    const record = (version: number, last: string, card: string | null) => {
      const r = notes('m1', version, [{ ...note('actions', 'Label the drawers.', 'a'), cites: [...cites.slice(0, 8), last], ...(card ? { cards: [card] } : {}) }]);
      r.sources[last] = { ...r.sources.i ?? r.sources[last], text: 'line i' };
      r.cards = card ? { [card]: { type: 'action', text: 'Label the drawers', startMs: 4000 } } : {};
      return r;
    };
    f.notesBy.set('m1', record(1, 'i', null));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }] });
    await f.run('m1');
    // The ninth citation is now another line with the same words; the new card matched only that line.
    f.notesBy.set('m1', record(2, 'j', 'C1'));
    await f.run('m1');
    const [row] = f.proposals.list(P);
    assert.equal((row.source as any).cards, undefined, 'another line: not this row\'s card');
    // The same nine lines with a card: it follows.
    f.notesBy.set('m1', record(3, 'i', 'C1'));
    await f.run('m1');
    assert.deepEqual((f.proposals.list(P)[0].source as any).cards, [{ id: 'C1', startMs: 4000 }]);
  } finally { await f.close(); }
});

test('accepting checks the versions the proposal saw; Change match applies the user\'s choice; Undo of a rejection', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['todo', 'Wash the dice trays'], ['todo', 'Ask Tamsin about spare padlocks']]);
    f.notesBy.set('m2', notes('m2', 1, [note('actions', 'The dice trays are washed.', 'a'), note('actions', 'Message Tamsin about the spare padlocks.', 'b')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'update', target: 'T-1', sure: true, status: 'done' }] },
      { source: 'S2', changes: [{ kind: 'same', target: 'T-1', sure: false }] }] });
    await f.run('m2');
    const [done, match] = f.proposals.list(P);
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'edit', item: 'T-1', text: 'Wash the dice trays again', source: { kind: 'app' } }] });
    assert.throws(() => f.proposals.accept(P, done.id, { requestId: randomUUID() }), (e: any) => e.status === 409 && e.stale === 'T-1');
    assert.equal(f.proposals.get(P, done.id).status, 'pending', 'still waiting, shown as changed since proposed');
    f.proposals.accept(P, done.id, { requestId: randomUUID(), expect: { 'T-1': f.memory.item(P, 'T-1')!.version } });
    assert.equal(f.memory.item(P, 'T-1')!.status, 'done');
    // Change match: the user picks T-2 instead; the change is recorded as theirs, confirmed, with the meeting as source.
    f.proposals.accept(P, match.id, { requestId: randomUUID(), changes: [{ op: 'addSource', item: 'T-2', source: { kind: 'app' } }], expect: {} });
    const attach = f.memory.timeline(P, 'T-2').at(-1)!;
    assert.deepEqual([attach.op, attach.confirmed, attach.source?.kind, attach.actor], ['addSource', true, 'meeting', 'user']);
    assert.throws(() => f.proposals.accept(P, match.id, { requestId: randomUUID() }), /already accepted/);
  } finally { await f.close(); }
});

test('Undo of an Accept from a deleted meeting reverses project memory without reopening its removed proposal', async () => {
  const f = await fixture();
  try {
    const meeting = f.store.createMeeting('Permanently removed workflow');
    seed(f.memory, [['todo', 'Ask Tamsin where the club keeps the spare padlock keys']]);
    f.notesBy.set(meeting.id, notes(meeting.id, 1, [note('actions', 'Tamsin has identified the spare key drawer.', 'a')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'update', target: 'T-1', sure: true, status: 'done' }] }] });
    await f.run(meeting.id);
    const proposal = f.proposals.list(P)[0];
    const accepted = f.proposals.accept(P, proposal.id, { requestId: randomUUID() });
    assert.equal(f.memory.item(P, 'T-1')!.status, 'done');
    f.store.deleteMeeting(meeting.id);
    assert.equal(f.memory.batch(P, accepted.batch)!.undone, false);
    f.memory.undo(P, accepted.batch, randomUUID());
    assert.deepEqual(f.proposals.undone(P, accepted.batch), { reopened: null });
    assert.equal(f.memory.item(P, 'T-1')!.status, 'open');
    assert.equal(f.memory.batch(P, accepted.batch)!.undone, true);
    assert.throws(() => f.proposals.get(P, proposal.id), /No such proposal/);
  } finally { await f.close(); }
});

test('links and confirmations never make a suggestion stale; Undo of an Accept brings it back; regenerated notes keep what the user accepted', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['todo', 'Ask Tamsin where the club keeps the spare padlock keys']]);
    f.notesBy.set('m2', notes('m2', 1, [note('actions', 'Ask Tamsin where the spare padlock keys are kept.', 'a'), note('actions', 'Tamsin has identified the spare key drawer.', 'b'),
      note('actions', 'Count the wooden tokens.', 'c')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'same', target: 'T-1', sure: true }] }, { source: 'S2', changes: [{ kind: 'update', target: 'T-1', sure: true, status: 'done' }] },
      { source: 'S3', changes: [{ kind: 'new' }] }] });
    await f.run('m2');
    const [same, done, fresh] = f.proposals.list(P);
    // The user links the note to T-1 and adds the new item: the waiting status change is neither stale nor withdrawn.
    f.proposals.accept(P, same.id, { requestId: randomUUID() });
    f.proposals.accept(P, fresh.id, { requestId: randomUUID() });
    assert.equal(f.proposals.withdrawStale(P), 0);
    const accepted = f.proposals.accept(P, done.id, { requestId: randomUUID() });
    assert.equal(f.memory.item(P, 'T-1')!.status, 'done');
    // Undo of an Accept: the change waits for an OK again, seen against T-1 as it is now.
    f.memory.undo(P, accepted.batch, randomUUID());
    assert.deepEqual(f.proposals.undone(P, accepted.batch), { reopened: done.id });
    assert.equal(f.proposals.get(P, done.id).status, 'pending');
    assert.equal(f.proposals.withdrawStale(P), 0, 'valid again after the Undo');
    f.proposals.accept(P, done.id, { requestId: randomUUID() });
    // Regenerated notes: what the user accepted stays, even from a note that is gone.
    f.notesBy.set('m2', notes('m2', 2, [note('actions', 'Tamsin has identified the spare key drawer.', 'b'), note('actions', 'Cut felt liners for the token trays.', 'd')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }] }); // only the new note is asked about
    const rerun = await f.run('m2');
    assert.equal(rerun.summary!.retracted, 0);
    assert.equal(f.memory.timeline(P, 'T-1').find(e => e.op === 'addSource')!.undone, false);
    assert.deepEqual(f.memory.items(P).map(i => [i.id, i.status]), [['T-1', 'done'], ['T-2', 'open']]);
    // Moving the meeting away withdraws what it still has waiting.
    assert.equal(f.proposals.list(P).length, 1);
    f.proposals.withdrawMeeting('m2');
    assert.equal(f.proposals.list(P).length, 0);
  } finally { await f.close(); }
});

test('signs and owners are protected; impossible status changes are dropped, not shown', () => {
  assert.deepEqual(lostMarks('Set the frost tile penalty to -8 coins', 'Set the frost tile penalty to +8 coins'), ['-8']);
  assert.deepEqual(lostMarks('Keep paint water at < 23 degrees', 'Keep paint water at 23 degrees'), ['<23']);
  const items: Item[] = [
    { project: P, id: 'T-1', type: 'todo', status: 'open', text: 'Wash the dice trays', owner: 'Tamsin', fields: {}, confirmed: true, mergedInto: null, version: 1, createdAt: 0, updatedAt: 0 },
    { project: P, id: 'D-1', type: 'decision', status: 'in force', text: 'Keep the wooden tokens in the blue cupboard', owner: null, fields: {}, confirmed: true, mergedInto: null, version: 1, createdAt: 0, updatedAt: 0 },
    { project: P, id: 'Q-1', type: 'question', status: 'open', text: 'Will cork trays fit the drawer?', owner: null, fields: {}, confirmed: true, mergedInto: null, version: 1, createdAt: 0, updatedAt: 0 },
  ];
  const sources = sourcesFromNotes(notes('m2', 1, [note('actions', 'Wash the dice trays.', 'a', 'Oona'), note('actions', 'The wooden tokens stay in the blue cupboard.', 'b')]));
  const { plans, dropped } = plan({ results: [{ source: 'S1', changes: [{ kind: 'same', target: 'T-1', sure: true }] },
    { source: 'S2', changes: [{ kind: 'update', target: 'D-1', sure: true, status: 'done' }, { kind: 'update', target: 'Q-1', sure: true, status: 'answered' }] }] }, sources, items);
  assert.deepEqual([plans[0].lane, plans[0].flags], ['ok', ['owner Oona here, Tamsin on T-1']]);
  assert.equal(plans.length, 1);
  assert.equal(dropped.length, 2, 'a decision is never "done"; a question is answered with its answer, not a bare status');
});

/** What an earlier version recorded automatically from a note: an AI batch plus its 'auto' effect row. */
function legacy(f: Awaited<ReturnType<typeof fixture>>, meetingId: string, key: string, changes: any[]) {
  const { batch } = f.memory.apply(P, { requestId: randomUUID(), actor: 'ai', changes });
  f.store.db.prepare('INSERT INTO memory_effects (project,meetingId,sourceKey,ref,outcome,at) VALUES (?,?,?,?,?,?)').run(P, meetingId, key, batch, 'auto', 1);
}

test('regenerated notes: legacy automatic records of a gone note are taken back unless still supported; a flagged match still waits', async () => {
  const f = await fixture();
  try {
    // Recorded automatically by an earlier version: m1 created T-1 and T-2; m3 raised T-2 again.
    const [s1, s2] = sourcesFromNotes(notes('m1', 1, [note('actions', 'Pack 12 blank scorecards into each demo kit.', 'a'), note('actions', 'Count the wooden tokens.', 'b')]));
    legacy(f, 'm1', s1.key, [{ op: 'create', type: 'todo', text: s1.text, confirmed: false, source: s1.source }]);
    legacy(f, 'm1', s2.key, [{ op: 'create', type: 'todo', text: s2.text, confirmed: false, source: s2.source }]);
    const [s3] = sourcesFromNotes(notes('m3', 1, [note('actions', 'Count the wooden tokens again.', 'c')]));
    legacy(f, 'm3', s3.key, [{ op: 'addSource', item: 'T-2', confirmed: false, source: s3.source }]);
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'confirm', item: 'T-1' }] });
    // Regenerated m1: "12" became "48" (the model wrongly says same as T-1), and "Count the wooden tokens" is gone.
    f.notesBy.set('m1', notes('m1', 2, [note('actions', 'Pack 48 blank scorecards into each demo kit.', 'a')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'same', target: 'T-1', sure: true }] }] });
    const rerun = await f.run('m1');
    assert.equal(rerun.summary!.retracted, 0, 'T-1 is confirmed and T-2 is also supported by m3, so both stay');
    assert.equal(f.memory.item(P, 'T-2')!.status, 'open');
    const [flagged] = f.proposals.list(P);
    assert.match(flagged.flags.join(), /48/, 'the changed number waits for the user even though T-1 already has a source from m1');
    // One note with a legacy automatic link: when the note goes, the link is taken back.
    const [s4] = sourcesFromNotes(notes('m4', 1, [note('actions', 'Tokens counted; count them again after club night.', 'd')]));
    legacy(f, 'm4', s4.key, [{ op: 'addSource', item: 'T-2', confirmed: false, source: s4.source }]);
    f.notesBy.set('m4', notes('m4', 2, []));
    assert.equal((await f.run('m4')).summary!.retracted, 1);
    assert.equal(f.memory.timeline(P, 'T-2').filter(e => e.op === 'addSource' && !e.undone).length, 1, 'only m3\'s link is left');
  } finally { await f.close(); }
});

test('a reworded note whose legacy item is taken back is offered as new, not lost; Add all new skips a duplicate added meanwhile', async () => {
  const f = await fixture();
  try {
    const [s1] = sourcesFromNotes(notes('m1', 1, [note('actions', 'Count the wooden tokens.', 'a')]));
    legacy(f, 'm1', s1.key, [{ op: 'create', type: 'todo', text: s1.text, confirmed: false, source: s1.source }]);
    f.notesBy.set('m1', notes('m1', 2, [note('actions', 'Count all the wooden tokens.', 'a'), note('actions', 'Label the drawers.', 'b')]));
    seed(f.memory, [['todo', 'Wash the dice trays']]);
    // The note also says T-2 is done: that sibling waits too, or it would mark the note handled before it is read again.
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'same', target: 'T-1', sure: true }, { kind: 'update', target: 'T-2', sure: true, status: 'done' }] },
      { source: 'S2', changes: [{ kind: 'new' }] }] });
    // Read again at once, without T-1: only the reworded note is asked about.
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }] });
    await f.run('m1');
    assert.equal(f.calls.length, 2);
    assert.equal(f.memory.item(P, 'T-1')!.fields.reason, 'undone', 'the legacy item was taken back');
    const [label, counted] = f.proposals.list(P);
    assert.deepEqual(f.proposals.list(P).map(p => p.kind), ['new', 'new']);
    assert.deepEqual([counted.kind, counted.sourceText], ['new', 'Count all the wooden tokens.']);
    // Another meeting's suggestion added "Label the drawers" meanwhile: the bulk add leaves this one for its own answer.
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'create', type: 'todo', text: 'Label the drawers', source: { kind: 'app' } }] });
    const result = f.proposals.acceptEach(P, [counted.id, label.id], 'r1');
    assert.deepEqual([Object.keys(result.batches), result.skipped], [[counted.id], [label.id]]);
    assert.match(f.proposals.get(P, label.id).flags.join(), /possible duplicate of T-3/, 'the row says why it was left');
    // One at a time: after one is added, the other row says it may be a duplicate (as the server's check after a change does).
    f.notesBy.set('m3', notes('m3', 1, [note('actions', 'Sort the dice by colour.', 'c'), note('actions', 'Sort the dice by colour again.', 'd')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }, { source: 'S2', changes: [{ kind: 'new' }] }] });
    await f.run('m3');
    const [first, second] = f.proposals.list(P).filter(p => p.meetingId === 'm3');
    assert.deepEqual(second.flags, []);
    const added = f.proposals.accept(P, first.id, { requestId: randomUUID() });
    f.proposals.withdrawStale(P);
    assert.deepEqual(f.proposals.get(P, second.id).flags, [`possible duplicate of ${Object.values(added.created)[0]}`]);
    // Undo the first: the warning goes with it, and both rows can be added together again.
    f.memory.undo(P, added.batch, randomUUID());
    f.proposals.undone(P, added.batch);
    f.proposals.withdrawStale(P);
    assert.deepEqual(f.proposals.get(P, second.id).flags, []);
    assert.deepEqual(f.proposals.get(P, second.id).alternatives.filter(a => a === Object.values(added.created)[0]), []);
    // Every match is shown, closest first, in the warning and in "Belongs to another item…": a weaker match never hides an
    // exact one, whichever appears first.
    const make = (text: string) => Object.values(f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'create', type: 'todo', text, source: { kind: 'app' } }] }).created)[0];
    const weaker = make('Sort the dice by size again.');
    f.proposals.withdrawStale(P);
    assert.deepEqual(f.proposals.get(P, second.id).flags, [`possible duplicate of ${weaker}`]);
    const exactId = make('Sort the dice by colour again.');
    f.proposals.withdrawStale(P);
    assert.deepEqual(f.proposals.get(P, second.id).flags, [`possible duplicate of ${exactId}, ${weaker}`]);
    assert.deepEqual(f.proposals.get(P, second.id).alternatives.slice(0, 2), [exactId, weaker]);
    f.proposals.acceptEach(P, [label.id], 'r2');
    assert.equal(f.proposals.get(P, label.id).flags.filter(x => x.startsWith('possible duplicate')).length, 1, 'said once');
  } finally { await f.close(); }
});

test('rewritten notes: an item the user already linked to this meeting is not suggested again as the same', async () => {
  const f = await fixture();
  try {
    f.notesBy.set('m1', notes('m1', 1, [note('actions', 'Count the wooden tokens.', 'a')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }] });
    await f.run('m1');
    f.proposals.accept(P, f.proposals.list(P)[0].id, { requestId: randomUUID() });
    f.notesBy.set('m1', notes('m1', 2, [note('actions', 'Count all the wooden tokens.', 'a')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'same', target: 'T-1', sure: true }] }] });
    const rerun = await f.run('m1');
    assert.deepEqual([rerun.summary!.ok, rerun.summary!.skipped], [0, 1]);
    assert.deepEqual(f.proposals.list(P), []);
  } finally { await f.close(); }
});

test('notes rewritten during a run: nothing from the old notes is recorded, and memory updates again from the new ones', async () => {
  const f = await fixture();
  try {
    f.notesBy.set('m2', notes('m2', 1, [note('actions', 'Old note.', 'a')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }] });
    // The model call saves newer notes before it answers (as a regeneration finishing meanwhile would).
    const runner = (f.proposals as any).options.runner;
    (f.proposals as any).options.runner = async (input: any) => { f.notesBy.set('m2', notes('m2', 2, [note('actions', 'New note.', 'b')])); (f.proposals as any).options.runner = runner; return runner(input); };
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }] });
    await f.proposals.start('m2');
    for (let i = 0; i < 200 && (f.proposals.busy('m2') || f.proposals.run('m2')?.state !== 'done'); i++) await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(f.proposals.list(P).map(p => p.sourceText), ['New note.']);
  } finally { await f.close(); }
});

test('a withdrawn suggestion stays withdrawn on a rerun; one change already done does not withdraw the rest; a dropped item takes its suggestions', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['todo', 'Ask Tamsin about spare padlocks'], ['todo', 'Wash the dice trays']]);
    f.notesBy.set('m2', notes('m2', 1, [note('actions', 'Tamsin was asked about the padlocks.', 'a'), note('actions', 'The dice trays need washing again.', 'b')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'update', target: 'T-1', sure: true, status: 'done' }] }, { source: 'S2', changes: [{ kind: 'same', target: 'T-2', sure: true }] }] });
    await f.run('m2');
    const [done, same] = f.proposals.list(P);
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'status', item: 'T-1', to: 'done', source: { kind: 'app' } }] });
    assert.equal(f.proposals.withdrawStale(P), 1);
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'status', item: 'T-1', to: 'open', reason: 'reopened', source: { kind: 'app' } }] });
    // Dropping T-2 withdraws "Same as T-2?" too.
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'status', item: 'T-2', to: 'dropped', source: { kind: 'app' } }] });
    assert.equal(f.proposals.withdrawStale(P), 1);
    assert.deepEqual([f.proposals.get(P, done.id).status, f.proposals.get(P, same.id).status], ['withdrawn', 'withdrawn']);
    // Rewritten notes with the same bullets: nothing is asked again and nothing comes back.
    f.notesBy.set('m2', notes('m2', 2, [note('actions', 'Tamsin was asked about the padlocks.', 'a'), note('actions', 'The dice trays need washing again.', 'b')]));
    const calls = f.calls.length;
    await f.run('m2');
    assert.equal(f.calls.length, calls);
    assert.deepEqual(f.proposals.list(P), []);
    // A file edit that both ticks T-1 and rewords it: ticking T-1 in the app leaves the rewording waiting.
    const source = { kind: 'file' as const, file: 'todos.md' };
    f.proposals.propose(P, 'capture:c1', [{ key: 'k1', source, sourceText: 'x', section: null, kind: 'update', lane: 'ok', flags: [], alternatives: [], reason: '',
      changes: [{ op: 'status', item: 'T-1', to: 'done', source }, { op: 'edit', item: 'T-1', text: 'Ask Tamsin for the padlock serial numbers', source }],
      targets: { 'T-1': f.memory.item(P, 'T-1')!.version }, summary: 'T-1 done, reworded' }] as any, { capture: 'c1' });
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'status', item: 'T-1', to: 'done', source: { kind: 'app' } }] });
    assert.equal(f.proposals.withdrawStale(P), 0, 'the rewording still waits');
    const [edit] = f.proposals.list(P);
    // Yes records the rewording; the tick the user already made is left out.
    f.proposals.accept(P, edit.id, { requestId: randomUUID(), expect: { 'T-1': f.memory.item(P, 'T-1')!.version } });
    assert.deepEqual([f.memory.item(P, 'T-1')!.status, f.memory.item(P, 'T-1')!.text], ['done', 'Ask Tamsin for the padlock serial numbers']);
    assert.ok(!f.memory.timeline(P, 'T-1').some(e => e.op === 'status' && e.source?.kind === 'file'), 'the tick the user made is not recorded again');
    // All of it done by hand: withdrawn.
    f.proposals.propose(P, 'capture:c2', [{ key: 'k2', source, sourceText: 'x', section: null, kind: 'update', lane: 'ok', flags: [], alternatives: [], reason: '',
      changes: [{ op: 'edit', item: 'T-1', text: 'Ask Tamsin  for the padlock serial numbers ', source }], targets: { 'T-1': f.memory.item(P, 'T-1')!.version }, summary: 'reworded' }] as any, { capture: 'c2' });
    assert.equal(f.proposals.withdrawStale(P), 1, 'the same words, spacing aside');
  } finally { await f.close(); }
});

test('a flagged "same" the user already answered for this meeting is not asked again; Add all new leaves flagged rows for their own answer', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['todo', 'Pack 12 blank scorecards into each demo kit']]);
    f.notesBy.set('m2', notes('m2', 1, [note('actions', 'Pack 48 blank scorecards into each demo kit.', 'a'), note('actions', 'Count the wooden tokens.', 'b'), note('actions', 'Count the wooden tokens again.', 'c')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'same', target: 'T-1', sure: true }] }, { source: 'S2', changes: [{ kind: 'new' }] }, { source: 'S3', changes: [{ kind: 'new' }] }] });
    await f.run('m2');
    const [same, ...fresh] = f.proposals.list(P);
    assert.match(same.flags.join(), /48/, 'the number differs');
    f.proposals.accept(P, same.id, { requestId: randomUUID() });
    const result = f.proposals.acceptEach(P, fresh.map(p => p.id), 'r1');
    assert.deepEqual(result.skipped, [fresh[1].id], 'once "Count the wooden tokens" is added, "…again" is a possible duplicate: its own answer');
    assert.throws(() => f.proposals.acceptEach(P, [fresh[0].id], ''), /request id/);
    f.notesBy.set('m2', notes('m2', 2, [note('actions', 'Pack 48 blank scorecards into every demo kit.', 'a')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'same', target: 'T-1', sure: true }] }] });
    const rerun = await f.run('m2');
    assert.deepEqual([rerun.summary!.ok, rerun.summary!.skipped], [0, 1], 'the same difference was already answered');
    // The user closes T-1 themselves: "T-1 is done" is not news either.
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'status', item: 'T-1', to: 'done', source: { kind: 'app' } }] });
    f.notesBy.set('m2', notes('m2', 3, [note('actions', 'Pack 48 blank scorecards into all demo kits.', 'a')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'same', target: 'T-1', sure: true }] }] });
    const third = await f.run('m2');
    assert.deepEqual([third.summary!.ok, third.summary!.skipped], [0, 1]);
  } finally { await f.close(); }
});

test('Accept all is all or nothing; a meeting\'s run is looked up per project; recent user changes are listed for Undo', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['todo', 'Wash the dice trays'], ['todo', 'Ask Tamsin about spare padlocks']]);
    const base = { source: { kind: 'file' as const, file: 'todos.md' }, sourceText: 'x', section: null, kind: 'update' as const, lane: 'ok' as const, flags: [], alternatives: [], reason: '' };
    f.proposals.propose(P, 'capture:c1', [
      { ...base, key: 'k1', changes: [{ op: 'status', item: 'T-1', to: 'done', source: base.source }], targets: { 'T-1': 1 }, summary: 'T-1 done' },
      { ...base, key: 'k2', changes: [{ op: 'status', item: 'T-2', to: 'done', source: base.source }], targets: { 'T-2': 1 }, summary: 'T-2 done' },
    ] as any, { capture: 'c1' });
    const [a, b] = f.proposals.list(P);
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'edit', item: 'T-2', text: 'Ask Tamsin for the padlock serial numbers', source: { kind: 'app' } }] });
    assert.throws(() => f.proposals.acceptAll(P, [{ id: a.id }, { id: b.id }], 'r1'), /changed since/);
    assert.deepEqual([f.memory.item(P, 'T-1')!.status, f.proposals.get(P, a.id).status], ['open', 'pending'], 'nothing applied when one fails');
    const batches = f.proposals.acceptAll(P, [{ id: a.id }, { id: b.id, expect: { 'T-2': f.memory.item(P, 'T-2')!.version } }], 'r2');
    assert.equal(Object.keys(batches).length, 2);
    assert.deepEqual(f.memory.items(P).map(i => i.status), ['done', 'done']);
    // The user's own edit is listed for its Undo window; accepted proposals (they have their row's Undo) are not.
    const recent = f.memory.recentUserChanges(P, 0, new Set(Object.values(batches)));
    assert.ok(recent.some(r => r.items.some(i => i.id === 'T-2')), 'the edit of T-2');
    assert.ok(!recent.some(r => Object.values(batches).includes(r.batch)));
    // Runs per project: a meeting moved to another project has no run there yet.
    f.notesBy.set('m2', notes('m2', 1, [note('actions', 'Count the wooden tokens.', 'a')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }] });
    await f.run('m2');
    assert.equal(f.proposals.run('m2', P)!.state, 'done');
    assert.equal(f.proposals.run('m2', 'another-project'), null);
  } finally { await f.close(); }
});

test('a change withdraws the suggestions it made impossible or already true; Add all new adds only new items and skips stale ones', async () => {
  const f = await fixture();
  try {
    seed(f.memory, [['todo', 'Ask Tamsin about spare padlocks'], ['question', 'Where do the padlocks live?']]);
    f.notesBy.set('m2', notes('m2', 1, [note('actions', 'Oil the cupboard hinges.', 'a'), note('actions', 'Tamsin was asked about the padlocks.', 'b'),
      note('actions', 'Label the padlock keys.', 'c'), note('openQuestions', 'Padlocks live in the blue cupboard.', 'd')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'new' }] }, { source: 'S2', changes: [{ kind: 'update', target: 'T-1', sure: true, status: 'done' }] },
      { source: 'S3', changes: [{ kind: 'new' }] }, { source: 'S4', changes: [{ kind: 'update', target: 'Q-1', sure: true, answer: 'In the blue cupboard.' }] }] });
    await f.run('m2');
    const [buy, done, label, answer] = f.proposals.list(P);
    assert.equal(f.proposals.withdrawStale(P), 0, 'nothing is stale yet');
    // The user ticks T-1 and answers Q-1 themselves: both suggestions are now already true, so they go without a word.
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'status', item: 'T-1', to: 'done', source: { kind: 'app' } },
      { op: 'answer', item: 'Q-1', text: 'Blue cupboard.', source: { kind: 'app' } }] });
    assert.equal(f.proposals.withdrawStale(P), 2);
    assert.deepEqual([f.proposals.get(P, done.id).status, f.proposals.get(P, answer.id).status], ['withdrawn', 'withdrawn']);
    // Reopening T-1 does not bring a withdrawn suggestion back.
    f.memory.apply(P, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'status', item: 'T-1', to: 'open', reason: 'reopened', source: { kind: 'app' } }] });
    assert.equal(f.proposals.withdrawStale(P), 0);
    assert.equal(f.proposals.get(P, done.id).status, 'withdrawn');
    // Add all new: the two new items are added each on its own; the withdrawn one is skipped, not fatal.
    const result = f.proposals.acceptEach(P, [buy.id, done.id, label.id], 'r1');
    assert.deepEqual(Object.keys(result.batches), [buy.id, label.id]);
    assert.deepEqual(result.skipped, [done.id]);
    assert.deepEqual(Object.values(result.created), ['T-2', 'T-3'], 'each row can say which item it added');
    assert.deepEqual(f.memory.items(P).filter(i => i.type === 'todo').map(i => [i.text, i.confirmed]),
      [['Ask Tamsin about spare padlocks', true], ['Oil the cupboard hinges.', true], ['Label the padlock keys.', true]]);
    // A status change is never added in bulk.
    f.notesBy.set('m3', notes('m3', 1, [note('actions', 'Tamsin has the padlocks now.', 'e')]));
    f.answers.push({ results: [{ source: 'S1', changes: [{ kind: 'update', target: 'T-1', sure: true, status: 'done' }] }] });
    await f.run('m3');
    const [status] = f.proposals.list(P);
    assert.deepEqual(f.proposals.acceptEach(P, [status.id], 'r2'), { batches: {}, created: {}, skipped: [status.id] });
    assert.equal(f.memory.item(P, 'T-1')!.status, 'open');
  } finally { await f.close(); }
});

test('server: notes for a meeting in a project start a memory run; Tell the project interprets and applies', async () => {
  const { startServer } = await import('../src/server.ts');
  const directory = await mkdtemp(join(tmpdir(), 'meeting-proposals-server-'));
  const prompts: string[] = [];
  const app = await startServer({ directory, port: 0, quick: null, heavy: null, recognizer: null,
    notes: async ({ instructions }) => {
      prompts.push(instructions.slice(0, 40));
      if (instructions.startsWith('You keep a research project')) {
        return { text: JSON.stringify(prompts.filter(p => p.startsWith('You keep')).length === 1
          ? { results: [{ source: 'S1', changes: [{ kind: 'new' }] }, { source: 'S2', changes: [{ kind: 'new' }] }] }
          : { results: [{ source: 'S1', changes: [{ kind: 'update', target: 'T-1', sure: true, status: 'done' }] }] }) } as any;
      }
      if (instructions.startsWith('Rewrite the project brief')) return { text: JSON.stringify({ brief: 'The club is locating spare card sleeves.' }) } as any;
      return { text: JSON.stringify({ actions: [{ text: 'Check which cupboard holds spare card sleeves.', cites: ['S1'], quote: 'Check which cupboard holds spare card sleeves' }],
        openQuestions: [{ text: 'Can the new playmats fit on the folding tables?', cites: ['S2'], quote: 'Can the new playmats fit on the folding tables' }] }) } as any;
    } });
  try {
    const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
    const call = (path: string, method = 'GET', body?: unknown) => fetch(`${app.url}${path}`, { method, headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const meeting = app.store.createMeeting('Tabletop club supplies');
    for (const [i, line] of ['Check which cupboard holds spare card sleeves.', 'Can the new playmats fit on the folding tables?'].entries()) {
      const chunk = await app.store.addPcm(meeting.id, 'mic:t', i, i * 20_000, 16000, Buffer.alloc(16000 * 4, i + 1));
      app.store.completeChunk(chunk.id, { text: line, words: [], backend: 't', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' } as any);
    }
    const project = await (await call('/api/projects', 'POST', { name: 'Tabletop cupboard', fromMeetingId: meeting.id })).json();
    assert.equal((await call(`/api/meetings/${meeting.id}/notes`, 'POST')).status, 202);
    const settled = async () => { for (let i = 0; i < 200; i++) { const r = (await (await call(`/api/meetings/${meeting.id}/memory/run`)).json()).run; if (r && r.state !== 'running') return r; await new Promise(r => setTimeout(r, 10)); } throw new Error('no run'); };
    const run = await settled();
    assert.equal(run.state, 'done', run.error ?? '');
    const memory = await (await call(`/api/projects/${project.id}/memory`)).json();
    assert.deepEqual(memory.items, [], 'nothing is recorded by itself');
    assert.deepEqual(memory.proposals.map((p: any) => p.kind), ['new', 'new']);
    // "Add all new": both new items are recorded as the user's own, confirmed.
    const added = await (await call(`/api/projects/${project.id}/proposals/accept-each`, 'POST', { requestId: 'add-all', ids: memory.proposals.map((p: any) => p.id) })).json();
    assert.equal(Object.keys(added.batches).length, 2);
    assert.deepEqual((await (await call(`/api/projects/${project.id}/memory`)).json()).items.map((i: any) => [i.id, i.confirmed]), [['Q-1', true], ['T-1', true]]);
    // "Tell the project…": interpreted (nothing written), then applied as the user's own change with the sentence as source.
    const told = await (await call(`/api/projects/${project.id}/tell`, 'POST', { text: 'I found the sleeves in cupboard C.' })).json();
    assert.equal(told.plans[0].summary, 'T-1 done · Check which cupboard holds spare card sleeves.');
    assert.equal((await (await call(`/api/projects/${project.id}/memory`)).json()).items.find((i: any) => i.id === 'T-1').status, 'open');
    const applied = await call(`/api/projects/${project.id}/tell/apply`, 'POST', { requestId: 'tell-1', text: 'I found the sleeves in cupboard C.', changes: told.plans[0].changes, expect: told.plans[0].targets });
    assert.equal(applied.status, 200);
    const t1 = await (await call(`/api/projects/${project.id}/memory/items/T-1`)).json();
    assert.deepEqual([t1.item.status, t1.timeline.at(-1).source], ['done', { kind: 'chat', text: 'I found the sleeves in cupboard C.' }]);
    const moved = await call(`/api/meetings/${meeting.id}/project`, 'POST', { projectId: null });
    assert.equal(moved.status, 200, 'nothing running any more');
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});

test('memory updates wait behind the shared quota cooldown, and a rate limit of the brief rewrite reaches it too', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-proposals-quota-'));
  const store = new MeetingStore(directory);
  QUOTA.pollMs = 20;
  let now = Date.now();
  const cooldowns = new Cooldowns(() => now);
  const calls: string[] = [];
  const record = notes('m1', 1, [note('actions', 'Pack 48 blank scorecards into each demo kit.', 'a')]);
  const proposals = new Proposals(store, new Memory(store, () => now), { directory, clock: () => now, notesFor: async () => record, projectOf: () => P, cooldowns,
    runner: async () => { calls.push('proposals'); return { text: JSON.stringify({ results: [{ source: 'S1', changes: [{ kind: 'new', sure: true }] }] }) }; },
    briefRunner: async () => { calls.push('brief'); throw new Error('Pi task error: You have hit your usage limit (429).'); }, briefDelayMs: 0 });
  try {
    cooldowns.hit('model', 'actions');
    await proposals.start('m1');
    await new Promise(r => setTimeout(r, 150));
    assert.deepEqual(calls, [], 'no model call while the quota is out');
    assert.ok(proposals.busy('m1'), 'the update waits (a move waits for it)');
    now += 6 * 60_000;
    while (proposals.busy('m1')) await new Promise(r => setTimeout(r, 5));
    assert.deepEqual(calls, ['proposals'], 'nothing was recorded, so the brief has nothing new');
    assert.equal(proposals.run('m1')!.state, 'done');
    // The user's Accept: the brief follows, and its rate limit reaches the shared cooldown.
    proposals.accept(P, proposals.list(P)[0].id, { requestId: 'r1' });
    const warn = console.warn;
    console.warn = () => {};
    try {
      proposals.briefSoon(P, 'm1');
      for (let i = 0; i < 200 && !cooldowns.pausedUntil('model'); i++) await new Promise(r => setTimeout(r, 5));
    } finally { console.warn = warn; }
    assert.deepEqual(calls, ['proposals', 'brief']);
    assert.ok(cooldowns.pausedUntil('model'), "the brief's rate limit started a new cooldown");
  } finally { QUOTA.pollMs = 1000; await proposals.close(); store.close(); await rm(directory, { recursive: true, force: true }); }
});
