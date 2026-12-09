import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MeetingStore } from '../src/store.ts';
import { Memory, type Actor, type Change } from '../src/memory.ts';
import { bulletTags, itemsById, lineOverlap, meetingLinks, planTags } from '../src/links.ts';

const P = 'project-1';
/** A bullet's meeting source as proposals.ts stores it: its notes version, place and cited lines. */
const from = (version: number, section: string, index: number, lines: string[], meetingId = 'm1') =>
  ({ kind: 'meeting' as const, meetingId, notesVersion: version, section, index, note: 'from the notes', lines: lines.map(id => ({ id })) });
const notes = (version: number, actions: { text: string; cites: string[] }[], openQuestions: { text: string; cites: string[] }[] = []) =>
  ({ version, notes: { summary: [], decisions: [], actions, openQuestions, otherMatters: [], needsReview: [], otherTalk: [], suggestedTitle: null } }) as never;

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'links-'));
  const store = new MeetingStore(directory);
  let now = 1000;
  const memory = new Memory(store, () => now++);
  const apply = (changes: Change[], actor: Actor = 'user') => memory.apply(P, { requestId: randomUUID(), actor, changes });
  const tags = (record: ReturnType<typeof notes>, meetingId = 'm1') => {
    const items = itemsById(memory, P);
    return bulletTags(record, meetingLinks(memory, P, meetingId, items), items);
  };
  /** What a plan reads its tags from, with the notes shown. */
  const context = (record: ReturnType<typeof notes>) => {
    const items = itemsById(memory, P), links = meetingLinks(memory, P, 'm1', items);
    return { tags: bulletTags(record, links, items), links, items };
  };
  return { memory, apply, tags, context, async close() { store.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('line overlap is shared lines over the smaller set', () => {
  assert.equal(lineOverlap(['a', 'b'], ['b', 'c', 'd', 'e']), 0.5);
  assert.equal(lineOverlap(['a'], ['a', 'b', 'c']), 1);
  assert.equal(lineOverlap([], ['a']), 0);
});

test('a bullet is tagged only with confirmed links, as the item is now', async () => {
  const f = await fixture();
  try {
    const v1 = notes(1, [{ text: 'Label the clips.', cites: ['s1'] }, { text: 'Oil the hinges.', cites: ['s2'] }, { text: 'Count the tokens.', cites: ['s3'] }]);
    // Added by the user from a suggestion (confirmed), recorded by the old AI lane (not confirmed), and raised again unconfirmed.
    f.apply([{ op: 'create', type: 'todo', text: 'Label the clips', confirmed: true, source: from(1, 'actions', 0, ['s1']) }]);
    f.apply([{ op: 'create', type: 'todo', text: 'Oil the hinges', confirmed: false, source: from(1, 'actions', 1, ['s2']) }], 'ai');
    f.apply([{ op: 'create', type: 'todo', text: 'Count the tokens', source: { kind: 'app' } }]);
    f.apply([{ op: 'addSource', item: 'T-3', confirmed: false, source: from(1, 'actions', 2, ['s3']) }], 'ai');
    assert.deepEqual(f.tags(v1), { 'actions:0': [{ id: 'T-1', label: 'T-1' }] });
    // Confirming the item and the link makes their tags appear; the item's state shows on the tag.
    f.apply([{ op: 'confirm', item: 'T-2' }, { op: 'confirm', item: 'T-3', event: f.memory.timeline(P, 'T-3').find(e => e.op === 'addSource')!.id }]);
    f.apply([{ op: 'status', item: 'T-1', to: 'done', source: { kind: 'app' } }]);
    assert.deepEqual(f.tags(v1), {
      'actions:0': [{ id: 'T-1', label: 'T-1 done' }], 'actions:1': [{ id: 'T-2', label: 'T-2' }], 'actions:2': [{ id: 'T-3', label: 'T-3' }],
    });
    // Another meeting's links never show here.
    assert.deepEqual(f.tags(v1, 'm2'), {});
  } finally { await f.close(); }
});

test('a merged item shows as the item it went into; an undone one shows nothing', async () => {
  const f = await fixture();
  try {
    const v1 = notes(1, [{ text: 'Label the clips.', cites: ['s1'] }, { text: 'Oil the hinges.', cites: ['s2'] }]);
    f.apply([{ op: 'create', type: 'todo', text: 'Label the clips', confirmed: true, source: from(1, 'actions', 0, ['s1']) }]);
    const oil = f.apply([{ op: 'create', type: 'todo', text: 'Oil the hinges', confirmed: true, source: from(1, 'actions', 1, ['s2']) }]);
    f.apply([{ op: 'create', type: 'todo', text: 'Label every clip', source: { kind: 'app' } }]);
    f.apply([{ op: 'merge', item: 'T-1', into: 'T-3', source: { kind: 'app' } }]);
    f.memory.undo(P, oil.batch, randomUUID());
    assert.deepEqual(f.tags(v1), { 'actions:0': [{ id: 'T-3', label: 'T-3' }] });
  } finally { await f.close(); }
});

test('an accepted status change links its bullet; a question answered says so', async () => {
  const f = await fixture();
  try {
    f.apply([{ op: 'create', type: 'question', text: 'Does 22 kHz cut the calls?', source: { kind: 'app' } }]);
    const v2 = notes(2, [], [{ text: 'No: the calls are below 11 kHz.', cites: ['s9'] }]);
    f.apply([{ op: 'answer', item: 'Q-1', text: 'No', source: from(2, 'openQuestions', 0, ['s9']) }]);
    assert.deepEqual(f.tags(v2), { 'openQuestions:0': [{ id: 'Q-1', label: 'Q-1 answered' }] });
  } finally { await f.close(); }
});

test('tags carry over to rewritten notes only when one bullet clearly matches', async () => {
  const f = await fixture();
  try {
    f.apply([{ op: 'create', type: 'todo', text: 'Label the clips', confirmed: true, source: from(1, 'actions', 0, ['s1', 's2']) }]);
    f.apply([{ op: 'create', type: 'todo', text: 'Oil the hinges', confirmed: true, source: from(1, 'actions', 1, ['s5']) }]);
    // v2: the first bullet moved down and shares one of two lines; the second now has two candidates, so no tag.
    const v2 = notes(2, [{ text: 'Oil the hinges today.', cites: ['s5', 's6'] }, { text: 'Marta labels the clips.', cites: ['s2', 's3'] }, { text: 'Oil the door too.', cites: ['s5'] }]);
    assert.deepEqual(f.tags(v2), { 'actions:1': [{ id: 'T-1', label: 'T-1' }] });
    // A link made on v2 itself goes by its place.
    f.apply([{ op: 'addSource', item: 'T-2', confirmed: true, source: from(2, 'actions', 2, ['s5']) }]);
    assert.deepEqual(f.tags(v2), { 'actions:1': [{ id: 'T-1', label: 'T-1' }], 'actions:2': [{ id: 'T-2', label: 'T-2' }] });
  } finally { await f.close(); }
});

test('a plan is "For" the items of its bullets: by index, by text for old plans, by lines after a rewrite', async () => {
  const f = await fixture();
  try {
    f.apply([{ op: 'create', type: 'todo', text: 'Label the clips', confirmed: true, source: from(1, 'actions', 0, ['s1']) }]);
    f.apply([{ op: 'create', type: 'question', text: 'Does 22 kHz cut the calls?', confirmed: true, source: from(1, 'openQuestions', 0, ['s4']) }]);
    const v1 = notes(1, [{ text: 'Label the clips.', cites: ['s1'] }], [{ text: 'Does 22 kHz cut the calls?', cites: ['s4'] }]);
    const tags = f.context(v1);
    const both = [{ section: 'openQuestions', text: 'Does 22 kHz cut the calls?', index: 0, cites: ['s4'] }, { section: 'actions', text: 'Label the clips.', index: 0, cites: ['s1'] }];
    assert.deepEqual(planTags(v1, 1, both, tags).map(t => t.id), ['Q-1', 'T-1']);
    // A plan made before the index was kept: by section and exact text, in the version it was made from.
    assert.deepEqual(planTags(v1, 1, [{ section: 'actions', text: 'Label the clips.' }], tags).map(t => t.id), ['T-1']);
    // A transcript line or a summary is never a bullet with a tag.
    assert.deepEqual(planTags(v1, 1, [{ section: 'transcript', text: 's1' }], tags), []);
    // Notes rewritten since the plan: by its cited lines; an old plan without them shows no tag.
    const v2 = notes(2, [{ text: 'Marta labels the clips.', cites: ['s1', 's7'] }]);
    const tags2 = f.context(v2);
    assert.deepEqual(planTags(v2, 1, [both[1]], tags2).map(t => t.id), ['T-1']);
    assert.deepEqual(planTags(v2, 1, [{ section: 'actions', text: 'Label the clips.' }], tags2), []);
    assert.deepEqual(planTags(null, 1, both, tags), []);
  } finally { await f.close(); }
});

test('a plan from earlier notes never takes a tag another old bullet carried to the same new bullet', async () => {
  const f = await fixture();
  try {
    // v1: "Order cable" was added; "Book room" was not. v2 merges both into one bullet citing a line of each.
    f.apply([{ op: 'create', type: 'todo', text: 'Order cable', confirmed: true, source: from(1, 'actions', 0, ['s1']) }]);
    const v2 = notes(2, [{ text: 'Order cable and book the room.', cites: ['s1', 's2'] }]);
    assert.deepEqual(f.tags(v2), { 'actions:0': [{ id: 'T-1', label: 'T-1' }] }, 'Notes shows the carried tag on the merged bullet');
    const room = { section: 'actions', text: 'Book room.', index: 1, cites: ['s2'] };
    const cable = { section: 'actions', text: 'Order cable.', index: 0, cites: ['s1'] };
    assert.deepEqual(planTags(v2, 1, [room], f.context(v2)), [], 'the room plan gets nothing');
    assert.deepEqual(planTags(v2, 1, [cable], f.context(v2)).map(t => t.id), ['T-1'], 'the cable plan keeps its own link');
    // A link made on v2 to the bullet the room bullet became counts for the room plan too.
    f.apply([{ op: 'create', type: 'todo', text: 'Book the room', confirmed: true, source: from(2, 'actions', 0, ['s1', 's2']) }]);
    assert.deepEqual(planTags(v2, 1, [room], f.context(v2)).map(t => t.id), ['T-2']);
    // A third version with the same lines: the link made on v2 (neither the plan's version nor the shown one) still counts.
    const v3 = notes(3, [{ text: 'Order the cable; book the room.', cites: ['s1', 's2'] }]);
    assert.deepEqual(planTags(v3, 1, [room], f.context(v3)).map(t => t.id), ['T-2']);
    // The user's link on the merged bullet covers both bullets it merged, as Notes carries a tag onto a merged bullet.
    assert.deepEqual(planTags(v3, 1, [cable], f.context(v3)).map(t => t.id), ['T-1', 'T-2']);
  } finally { await f.close(); }
});

test('two separate bullets that share a line never lend each other their links', async () => {
  const f = await fixture();
  try {
    // v1 and v2 both keep "Order the cable" and "Book the room" apart, each citing the same line; only the cable is linked, on v2.
    f.apply([{ op: 'create', type: 'todo', text: 'Order the cable', confirmed: true, source: from(2, 'actions', 0, ['s1']) }]);
    const v2 = notes(2, [{ text: 'Order the cable.', cites: ['s1'] }, { text: 'Book the room.', cites: ['s1'] }]);
    assert.deepEqual(f.tags(v2), { 'actions:0': [{ id: 'T-1', label: 'T-1' }] });
    assert.deepEqual(planTags(v2, 1, [{ section: 'actions', text: 'Book the room.', index: 1, cites: ['s1'] }], f.context(v2)), []);
  } finally { await f.close(); }
});
