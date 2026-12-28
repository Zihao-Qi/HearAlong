import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MeetingStore } from '../src/store.ts';
import { VoiceNames } from '../src/voice-names.ts';
import { VOICES } from '../src/voices.ts';
import { partsOf } from '../public/live-shared.js';

const MIC = 'mic:00000000-0000-0000-0000-000000000001';
/** A meeting in a room of 20 s pieces; each piece: who (voice number) says what, 0.4 s a word. */
async function room(t: TestContext, ...pieces: [voice: number, text: string][][]) {
  const directory = await mkdtemp(join(tmpdir(), 'voice-names-')), store = new MeetingStore(directory), names = new VoiceNames(store);
  t.after(async () => { try { store.close(); } catch { /* closed */ } await rm(directory, { recursive: true, force: true }); });
  const id = store.createMeeting('Fictional planning').id;
  let n = 0;
  const say = async (piece: [number, string][], heard = true) => {
    const base = n * 20_000, words: { text: string; t0Ms: number; t1Ms: number }[] = [], data = new Uint8Array(250 * VOICES);
    let at = 0;
    for (const [voice, text] of piece) for (const word of text.split(' ')) {
      words.push({ text: word, t0Ms: at, t1Ms: at + 400 });
      for (let step = Math.floor(at / 80); step < (at + 400) / 80; step++) data[step * VOICES + voice] = 250;
      at += 400;
    }
    const chunk = await store.addPcm(id, MIC, n++, base, 16000, Buffer.alloc(16000 * 4 * 20));
    store.db.prepare("UPDATE chunks SET status='running' WHERE id=?").run(chunk.id);
    store.completeChunk(chunk.id, { text: words.map(w => w.text).join(' '), words, backend: 'test', computeMs: 1, decodeMs: 1, audioSeconds: 20, processRssBytes: 0, timestampKind: 'word', retries: 0 } as any);
    if (heard) names.addSpans(id, [{ startMs: base, run: 0, data }]);
  };
  for (const piece of pieces) await say(piece);
  names.setRun(id, 'done');
  const read = () => {
    const view = names.view(id)!, label = new Map(view.people.map(p => [p.id, p.name ?? p.letter]));
    return store.segments(id).flatMap(s => partsOf({ ...s, who: view.lines.get(s.id) })).map(p => `${p.speaker ? label.get(p.speaker) : '?'}: ${p.text}`);
  };
  const line = (text: string) => { const s = store.segments(id).find(x => x.text.includes(text))!; return { line: s.id, from: s.text.indexOf(text), to: s.text.indexOf(text) + text.length, revision: s.revision }; };
  const person = (letter: string) => names.view(id)!.people.find(p => p.letter === letter)!.id;
  return { store, names, id, say, read, line, person };
}

test('letters come in the order of appearance, a name goes everywhere and to what is said later', async t => {
  const f = await room(t, [[1, 'Shall we start with the budget?'], [0, 'Yes, I have the new numbers.']]);
  assert.deepEqual(f.read(), ['A: Shall we start with the budget?', 'B: Yes, I have the new numbers.']);
  f.names.name(f.id, f.person('B'), '  Dana   Levi ');
  await f.say([[0, 'They are in the shared folder.']]);
  assert.deepEqual(f.read(), ['A: Shall we start with the budget?', 'Dana Levi: Yes, I have the new numbers.', 'Dana Levi: They are in the shared folder.']);
  assert.equal(f.names.view(f.id)!.show, true);
});

test('two voices with the same name become one person, and Undo parts them again', async t => {
  const f = await room(t, [[0, 'Shall we start with the budget?'], [1, 'Yes, I have the new numbers.'], [2, 'And I have the old ones.']]);
  f.names.name(f.id, f.person('A'), 'Dana');
  const joined = f.names.name(f.id, f.person('C'), 'dana');
  assert.deepEqual([joined.merged, joined.who], [true, f.person('A')]);
  assert.deepEqual(f.read(), ['Dana: Shall we start with the budget?', 'B: Yes, I have the new numbers.', 'Dana: And I have the old ones.']);
  assert.equal(f.names.undo(f.id), true);
  assert.deepEqual(f.read(), ['Dana: Shall we start with the budget?', 'B: Yes, I have the new numbers.', 'C: And I have the old ones.']);
  assert.equal(f.names.undo(f.id), true); assert.equal(f.names.undo(f.id), false);
});

test('words moved to someone else stay moved; Undo keeps whoever was heard since, with their letter', async t => {
  const f = await room(t, [[0, 'Shall we start with the budget?'], [1, 'Yes, I have the new numbers.']]);
  const { who } = f.names.said(f.id, [f.line('the new')], null);
  assert.deepEqual(f.read(), ['A: Shall we start with the budget?', 'B: Yes, I have', 'C: the new', 'B: numbers.']);
  f.names.name(f.id, who, 'Noor');
  await f.say([[2, 'Hello, I just came in now.']]);
  assert.equal(f.read().at(-1), 'D: Hello, I just came in now.');
  f.names.undo(f.id); f.names.undo(f.id);
  assert.deepEqual(f.read(), ['A: Shall we start with the budget?', 'B: Yes, I have the new numbers.', 'D: Hello, I just came in now.']);
  await f.say([[3, 'And I am here as well.']]);
  assert.equal(f.read().at(-1), 'E: And I am here as well.', 'the letter C is not given to someone else');
});

test('a part of a word moves the whole word; text without a speaker cannot be moved', async t => {
  const f = await room(t, [[0, 'Shall we start with the budget?'], [1, 'Yes, I have the new numbers.']]);
  const at = f.line('udge');
  f.names.said(f.id, [at], f.person('B'));
  assert.deepEqual(f.read(), ['A: Shall we start with the', 'B: budget?', 'B: Yes, I have the new numbers.']);
  assert.throws(() => f.names.said(f.id, [{ line: 'nowhere:1', from: 0, to: 3, revision: 0 }], null), /no speaker/);
  assert.throws(() => f.names.name(f.id, 'p99', 'Ada'), /no longer/);
});

test('one voice alone shows no names, unless it has one', async t => {
  const f = await room(t, [[0, 'Only I am talking here today.']]);
  assert.equal(f.names.view(f.id)!.show, false); assert.equal(f.names.spokenBy(f.id), undefined);
  f.names.name(f.id, f.person('A'), 'Ada');
  assert.equal(f.names.view(f.id)!.show, true);
  f.names.name(f.id, f.person('A'), '');
  assert.equal(f.names.view(f.id)!.show, false);
});

test('a corrected term moves the parts after it, and the exports carry the names in both texts', async t => {
  const f = await room(t, [[0, 'We use cube flow for that.'], [1, 'Yes, I have the new numbers.']]);
  const line = f.store.segments(f.id).find(s => s.text.includes('cube flow'))!, from = line.text.indexOf('cube flow');
  const text = line.text.replace('cube flow', 'Kubeflow Pipelines');
  f.store.db.prepare('UPDATE segments SET text=?, edits=?, revision=revision+1 WHERE id=?')
    .run(text, JSON.stringify([{ start: from, end: from + 18, from: 'cube flow', to: 'Kubeflow Pipelines' }]), line.id);
  assert.deepEqual(f.read(), ['A: We use Kubeflow Pipelines for that.', 'B: Yes, I have the new numbers.']);
  f.names.name(f.id, f.person('B'), 'Dana');
  assert.match(f.store.plainText(f.id, f.names.spokenBy(f.id)), /Speaker A: We use Kubeflow Pipelines for that\.\n\nDana: Yes, I have the new numbers\./);
  assert.match(f.store.markdown(f.id, 'raw', undefined, f.names.spokenBy(f.id)), /Speaker A: We use cube flow for that\.\n\n\[00:00:\d\d\] Dana: Yes/);
  assert.doesNotMatch(f.store.plainText(f.id), /Speaker/);
  // Chosen before the correction: by its words it is still the same part, by its place in the older text it is refused.
  assert.throws(() => f.names.said(f.id, [{ line: line.id, from: 21, to: 24, revision: line.revision }], f.person('B')), /corrected just now/);
  f.names.said(f.id, [{ line: line.id, first: 4, end: 5 }], f.names.view(f.id)!.people[1].id);
  assert.deepEqual(f.read(), ['A: We use Kubeflow Pipelines', 'Dana: for', 'A: that.', 'Dana: Yes, I have the new numbers.']);
});

test('two words corrected into one term are chosen together, and a change that changes nothing has no Undo', async t => {
  const f = await room(t, [[0, 'We looked at it.'], [1, 'Cube flow runs all of it.']]);
  const line = f.store.segments(f.id).find(s => s.text.includes('Cube flow'))!, at = line.text.indexOf('Cube flow');
  f.store.db.prepare('UPDATE segments SET text=?, edits=?, revision=revision+1 WHERE id=?')
    .run(line.text.replace('Cube flow', 'Kubeflow Pipelines'), JSON.stringify([{ start: at, end: at + 18, from: 'Cube flow', to: 'Kubeflow Pipelines' }]), line.id);
  assert.equal(f.names.words(f.id, [f.line('Pipelines')])[0].to - f.names.words(f.id, [f.line('Pipelines')])[0].from, 'Kubeflow Pipelines'.length);
  f.names.said(f.id, [f.line('Pipelines')], f.person('A'));
  assert.deepEqual(f.read().slice(-2), ['A: Kubeflow Pipelines', 'B: runs all of it.']);
  assert.match(f.store.markdown(f.id, 'raw', undefined, f.names.spokenBy(f.id)), /Cube flow\n\n\[00:00:\d\d\] Speaker B: runs/);
  f.names.undo(f.id); assert.equal(f.names.name(f.id, f.person('A'), '').changed, false); assert.equal(f.names.canUndo(f.id), false);
});

test('a word given to someone before it became part of a term gives them the term, and what stands before it stays apart', async t => {
  const f = await room(t, [[0, 'We use cube flow for that.'], [1, 'Yes, I have the new numbers.']]);
  f.names.said(f.id, [f.line('flow')], f.person('B'));
  const line = f.store.segments(f.id).find(s => s.text.includes('cube flow'))!, at = line.text.indexOf('cube flow');
  f.store.db.prepare('UPDATE segments SET text=?, edits=?, revision=revision+1 WHERE id=?')
    .run(line.text.replace('cube flow', 'Kubeflow'), JSON.stringify([{ start: at, end: at + 8, from: 'cube flow', to: 'Kubeflow' }]), line.id);
  assert.deepEqual(f.read(), ['A: We use', 'B: Kubeflow', 'A: for that.', 'B: Yes, I have the new numbers.']);
  assert.deepEqual(f.names.view(f.id)!.lines.get(line.id)!.map(p => p[3]), [0, 2, 4]);
  assert.match(f.store.markdown(f.id, 'raw', undefined, f.names.spokenBy(f.id)), /Speaker A: We use\n\n\[[^\]]*\] Speaker B: cube flow\n/);
});

test('a corrected term in quotation marks has one owner, and words that are someone\'s already change nothing', async t => {
  const f = await room(t, [[0, 'We use “cube flow” for this.'], [1, 'Yes, I have the new numbers.']]);
  const line = f.store.segments(f.id).find(s => s.text.includes('cube flow'))!, at = line.text.indexOf('cube flow');
  f.store.db.prepare('UPDATE segments SET text=?, edits=?, revision=revision+1 WHERE id=?')
    .run(line.text.replace('cube flow', 'Kubeflow'), JSON.stringify([{ start: at, end: at + 8, from: 'cube flow', to: 'Kubeflow' }]), line.id);
  f.names.said(f.id, [f.line('Kubeflow')], f.person('B'));
  assert.deepEqual(f.read().slice(0, 3), ['A: We use', 'B: “Kubeflow”', 'A: for this.']);
  assert.match(f.store.markdown(f.id, 'raw', undefined, f.names.spokenBy(f.id)), /Speaker B: “cube flow”\n/);
  assert.equal(f.names.said(f.id, [f.line('We use')], f.person('A')).changed, false);
  assert.equal(f.names.said(f.id, [f.line('“Kubeflow”')], f.person('B')).changed, false);
  f.names.undo(f.id); assert.equal(f.read()[0], 'A: We use “Kubeflow” for this.');
});

test('a line without word times is one person\'s, and still its words can be chosen one by one', async t => {
  const f = await room(t, [[0, 'Shall we start with the budget?'], [1, 'Yes, I have the new numbers.']]);
  f.store.db.exec("UPDATE segments SET timing='segment', revision=revision+1");
  assert.deepEqual(f.read(), ['A: Shall we start with the budget?', 'B: Yes, I have the new numbers.']);
  f.names.said(f.id, [f.line('the budget')], f.person('B'));
  assert.deepEqual(f.read().slice(0, 2), ['A: Shall we start with', 'B: the budget?']);
});

test('naming someone new belongs to the step that made them, unless something else was changed in between', async t => {
  const f = await room(t, [[0, 'Shall we start with the budget?'], [1, 'Yes, I have the new numbers.']]);
  const start = f.read(), one = f.names.said(f.id, [f.line('the new')], null);
  f.names.name(f.id, one.who, 'Noor', one.step);
  f.names.undo(f.id); assert.deepEqual(f.read(), start, 'one Undo for both');
  const two = f.names.said(f.id, [f.line('the new')], null);
  f.names.name(f.id, f.person('A'), 'Dana'); f.names.name(f.id, two.who, 'Noor', two.step);
  f.names.undo(f.id);
  assert.deepEqual(f.read().map(l => l.split(':')[0]), ['Dana', 'B', 'D', 'B'], 'only the last name is taken back');
});

test('earlier names come from other meetings, the most used first; deleting a meeting removes its voices', async t => {
  const f = await room(t, [[0, 'Shall we start with the budget?'], [1, 'Yes, I have the new numbers.']]);
  f.names.name(f.id, f.person('A'), 'Dana'); f.names.name(f.id, f.person('B'), 'Noor');
  const other = f.store.createMeeting('Another').id;
  assert.deepEqual(f.names.earlier(other).sort(), ['Dana', 'Noor']); assert.deepEqual(f.names.earlier(f.id), []);
  await f.store.deleteMeeting(f.id);
  for (const table of ['voice_steps', 'voice_runs', 'voice_names']) assert.equal((f.store.db.prepare(`SELECT count(*) n FROM ${table}`).get() as any).n, 0, table);
});
