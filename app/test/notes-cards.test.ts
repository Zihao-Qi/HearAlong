// Board card ↔ Notes bullet (right-pane redesign §5): cards go into the notes run, bullets keep the cards they are, the
// meeting source carries them, and only a confirmed link tags a card.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MeetingStore } from '../src/store.ts';
import { NOTES_PROMPT_VERSION, NotesJobs, cardRefs, cardsFor, notesInput, notesInstructions, partInstructions, NOTES_PARTS, takeSnapshot, validateNotes,
  type NotesCard, type NotesRunner } from '../src/notes.ts';
import { sourcesFromNotes } from '../src/proposals.ts';
import { cardTags, type BulletLink } from '../src/links.ts';
import type { Item } from '../src/memory.ts';
import { until } from './helpers/setup-pi.ts';

const LINES = [
  'Ask the props team whether the lantern rack is fireproof.',
  'We decided to hang the blue lanterns on the left wing.',
  'Ravi will repaint the third lantern before Friday.',
  'Is the stage door code still four digits?',
];
async function fixture(t: any, runner: NotesRunner | null = null, cards: NotesCard[] = []) {
  const directory = await mkdtemp(join(tmpdir(), 'notes-cards-'));
  // A notes job's last writes (durations, its session folder) can land while the folder is removed: retry.
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = new MeetingStore(directory); t.after(() => store.close());
  const meeting = store.createMeeting('Fictional lantern rehearsal');
  for (const [i, line] of LINES.entries()) {
    const chunk = await store.addPcm(meeting.id, 'mic:fictional', i, i * 20_000, 16000, Buffer.alloc(64000, i + 1));
    store.completeChunk(chunk.id, { text: line, words: [], backend: 'fake', computeMs: 0, decodeMs: 0, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' });
  }
  const jobs = new NotesJobs({ store, directory, runner, clock: Date.now, glossaryFor: async () => null, abortGraceMs: 20, cardsFor: async () => cards });
  t.after(() => jobs.close());
  const snapshot = takeSnapshot(store, meeting.id, Date.now(), null);
  return { directory, store, meeting, jobs, snapshot, id: (n: number) => snapshot.segments[n - 1].id };
}
const card = (id: string, type: NotesCard['type'], lines: string[], startMs = 0): NotesCard => ({ id, type, text: `Card ${id}`, lines, startMs });

test('notes prompt: version 2 with the cards rule and field; bump the version when the instructions change', () => {
  const full = notesInstructions();
  assert.equal(NOTES_PROMPT_VERSION, 2);
  assert.match(full, /"Board cards" are listed after the transcript/);
  const schema = JSON.parse(full.slice(full.indexOf('Answer with JSON only:') + 'Answer with JSON only:'.length));
  for (const section of ['decisions', 'actions', 'openQuestions']) assert.deepEqual(schema[section][0].cards, [], section);
  assert.equal(schema.summary[0].cards, undefined);
  for (const keys of Object.values(NOTES_PARTS)) assert.doesNotThrow(() => partInstructions(full, keys));
  // The instructions as of version 2; a change to them must come with a new NOTES_PROMPT_VERSION (and this hash).
  const hash = createHash('sha256').update(full + notesInstructions(true)).digest('hex').slice(0, 16);
  assert.equal(hash, '913a8b2988aa1f53', 'the notes instructions changed: bump NOTES_PROMPT_VERSION and update this hash');
});

test('notes input: open cards as C refs in time order with their lines as S refs; cards off the snapshot are left out', async t => {
  const f = await fixture(t);
  const cards = [card('b', 'decision', [f.id(2)], 20_000), card('a', 'question', [f.id(1)], 0), card('gone', 'action', ['not-a-line'], 5)];
  const refs = cardRefs(f.snapshot, cards);
  assert.deepEqual(refs.map(r => [r.ref, r.card.id]), [['C1', 'a'], ['C2', 'b']]);
  const input = notesInput(f.snapshot, cards);
  assert.match(input, /Board cards \(noted live during the meeting; same data rules\):\nC1 \[question\] Card a \(S\d+\)\nC2 \[decision\] Card b \(S\d+\)\nEND OF TRANSCRIPT DATA>>>/);
  assert.doesNotMatch(notesInput(f.snapshot), /Board cards/);
});

test('card matching: a named card needs the type of the section and shared lines; an unnamed one half its lines', () => {
  const byRef = new Map([
    ['C1', card('q1', 'question', ['s1', 's2'])],
    ['C2', card('d1', 'decision', ['s3'])],
    ['C3', card('q2', 'question', ['s9'])],
    ['C4', card('q3', 'question', ['s2', 's7', 's8'])],
  ]);
  // Named and fitting; the decision card is the wrong type; C3 shares no line.
  assert.deepEqual(cardsFor('openQuestions', ['C1', 'C2', 'C3', 'nonsense', 7], ['s1'], byRef), ['q1']);
  // Not named: q1 shares s1 of the bullet's one line (1 of min(1,2) = 1); q3 shares 1 of min(2,3) lines (0.5), but not both:
  // two cards on the same lines (two tasks said together) are not guessed between.
  assert.deepEqual(cardsFor('openQuestions', [], ['s1'], byRef), ['q1']);
  assert.deepEqual(cardsFor('openQuestions', [], ['s7', 's8', 's5'], byRef), ['q3']);
  assert.deepEqual(cardsFor('openQuestions', [], ['s2', 's5'], byRef), []);
  // Named: a neighbour on the same lines is not added beside it.
  assert.deepEqual(cardsFor('openQuestions', ['C4'], ['s2'], byRef), ['q3']);
  // A card the prompt had no room for still fits by its lines.
  assert.deepEqual(cardsFor('openQuestions', [], ['s20'], byRef, [...byRef.values(), card('late', 'question', ['s20'])]), ['late']);
  assert.deepEqual(cardsFor('actions', ['C1'], ['s1'], byRef), []);
  assert.deepEqual(cardsFor('decisions', [], ['s3'], byRef), ['d1']);
});

test('validation keeps matched cards on decisions, actions and questions only', async t => {
  const f = await fixture(t);
  const cards = [card('q', 'question', [f.id(1)]), card('d', 'decision', [f.id(2)], 20_000)];
  const refs = Object.fromEntries(cardRefs(f.snapshot, cards).map(r => [r.card.id, r.ref]));
  const S = (n: number) => f.snapshot.segments[n - 1].ref;
  const { notes } = validateNotes({
    summary: [{ text: 'The lantern rack and wing were discussed.', cites: [S(1), S(2)], quotes: ['whether the lantern rack is fireproof'], cards: [refs.q] }],
    decisions: [{ text: 'Hang the blue lanterns on the left wing.', cites: [S(2)], quotes: ['hang the blue lanterns on the left wing'], cards: [refs.d] }],
    openQuestions: [{ text: 'Is the lantern rack fireproof?', cites: [S(1)], quotes: ['whether the lantern rack is fireproof'], cards: [] }],
    actions: [{ text: 'Ravi repaints the third lantern.', owner: null, cites: [S(3)], quotes: ['repaint the third lantern before Friday'], cards: [refs.d] }],
  }, f.snapshot, cards);
  assert.equal(notes.summary[0].cards, undefined);
  assert.deepEqual(notes.decisions[0].cards, ['d']);
  assert.deepEqual(notes.openQuestions[0].cards, ['q'], 'matched by its line, not named');
  assert.equal(notes.actions[0].cards, undefined, 'a decision card is not an action');
});

test('a notes run gives the cards to the project and tasks parts and saves the named ones with the record', async t => {
  const prompts: string[] = [];
  let input = '';
  const inputs = new Map<string, string>();
  const runner: NotesRunner = async call => {
    prompts.push(call.instructions);
    const text = await readFile(call.inputPath, 'utf8');
    inputs.set(call.instructions.includes('notes: title,') ? 'project' : call.instructions.includes('notes: decisions,') ? 'tasks' : 'other', text);
    if (/Board cards/.test(text)) input = text;
    const S = (n: number) => input.match(new RegExp(`^(S\\d+) \\[[^\\]]+\\] ${LINES[n - 1].slice(0, 12)}`, 'm'))![1];
    const C = (text: string) => input.match(new RegExp(`^(C\\d+) \\[[a-z]+\\] ${text}`, 'm'))![1];
    call.onEvent?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', usage: { input: 1, output: 1 } } });
    const answer = call.instructions.includes('notes: title,')
      ? { title: 'Lanterns', summary: [], openQuestions: [{ text: 'Is the lantern rack fireproof?', cites: [S(1)], quotes: ['whether the lantern rack is fireproof'], cards: [C('Card q')] }] }
      : call.instructions.includes('notes: decisions,') ? { decisions: [], actions: [{ text: 'Ravi repaints the third lantern.', owner: null, cites: [S(3)], quotes: ['repaint the third lantern before Friday'], cards: [] }] }
      : { otherMatters: [], otherTalk: [] };
    return { text: JSON.stringify(answer), model: 'fictional', provider: 'fake' };
  };
  const f = await fixture(t, runner, []);
  const cards = [card('q', 'question', [f.id(1)], 1_000), card('a', 'action', [f.id(3)], 40_000), card('d', 'decision', [f.id(2)], 20_000)];
  const jobs = new NotesJobs({ store: f.store, directory: f.directory, runner, clock: Date.now, glossaryFor: async () => null, abortGraceMs: 20, cardsFor: async () => cards });
  t.after(() => jobs.close());
  await jobs.start(f.meeting.id);
  await until(async () => Boolean((await jobs.status(f.meeting.id)).notes));
  const record = (await jobs.status(f.meeting.id)).notes!;
  assert.match(input, /^C1 \[question\] Card q/m);
  assert.match(inputs.get('tasks')!, /Board cards/);
  assert.doesNotMatch(inputs.get('other')!, /Board cards/, 'other matters cannot name a card');
  assert.equal(prompts.length, 3);
  assert.deepEqual(record.notes.openQuestions[0].cards, ['q']);
  assert.deepEqual(record.notes.actions[0].cards, ['a'], 'matched by its line');
  assert.deepEqual(record.cards, { q: { type: 'question', text: 'Card q', startMs: 1_000 }, a: { type: 'action', text: 'Card a', startMs: 40_000 } });
  assert.equal(record.prompt, 2);
  // The meeting source of each bullet carries its cards with their times, for the suggestion's evidence line.
  const sources = sourcesFromNotes(record);
  assert.deepEqual(sources.find(s => s.section === 'openQuestions')!.source, { ...sources.find(s => s.section === 'openQuestions')!.source, cards: [{ id: 'q', startMs: 1_000 }] });
  assert.deepEqual((sources.find(s => s.section === 'actions')!.source as { cards?: unknown }).cards, [{ id: 'a', startMs: 40_000 }]);
});

test('a Board that cannot be read only means no cards', async t => {
  let input = '';
  const runner: NotesRunner = async call => {
    input = await readFile(call.inputPath, 'utf8');
    return { text: JSON.stringify(call.instructions.includes('notes: title,') ? { title: 'x', summary: [{ text: 'Lanterns were discussed.', cites: ['S1'], quotes: ['whether the lantern rack is fireproof'] }], openQuestions: [] } : {}), model: 'f', provider: 'fake' };
  };
  const f = await fixture(t, runner);
  const jobs = new NotesJobs({ store: f.store, directory: f.directory, runner, clock: Date.now, glossaryFor: async () => null, abortGraceMs: 20, cardsFor: async () => { throw new Error('unreadable board'); } });
  t.after(() => jobs.close());
  await jobs.start(f.meeting.id);
  await until(async () => Boolean((await jobs.status(f.meeting.id)).notes));
  assert.doesNotMatch(input, /Board cards/);
  assert.equal((await jobs.status(f.meeting.id)).notes!.cards, undefined);
});

test('card tags: only the cards a confirmed link recorded, following merges, never an undone item', () => {
  const item = (id: string, status: Item['status'], extra: Partial<Item> = {}) => ({ id, type: 'question', status, text: id, fields: {}, ...extra }) as unknown as Item;
  const items = new Map<string, Item>([
    ['Q-1', item('Q-1', 'answered')], ['T-1', item('T-1', 'merged', { mergedInto: 'T-2' } as Partial<Item>)], ['T-2', item('T-2', 'open')],
    ['T-3', item('T-3', 'dropped', { fields: { reason: 'undone' } } as Partial<Item>)],
  ]);
  const link = (target: string, cards: string[]): BulletLink => ({ item: target, section: 'actions', version: 1, index: 0, cites: [], cards });
  assert.deepEqual(cardTags([link('Q-1', ['c1']), link('T-1', ['c2', 'c1']), link('T-3', ['c3']), link('T-2', [])], items), {
    c1: [{ id: 'Q-1', label: 'Q-1 answered' }, { id: 'T-2', label: 'T-2' }],
    c2: [{ id: 'T-2', label: 'T-2' }],
  });
});
