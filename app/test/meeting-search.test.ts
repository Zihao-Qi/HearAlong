import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { around, cut, findPlaces, marksOf, neededWords, wordsOf } from '../public/search.js';
import { searchMeetings } from '../src/meeting-search.ts';
import { startServer } from '../src/server.ts';
import { MeetingStore } from '../src/store.ts';
import { SAMPLE_ID } from '../public/sample.js';

const marked = (text: string, query: string) => marksOf(text, wordsOf(query)).map(([from, to]) => text.slice(from, to));
const shown = (parts: { text: string; hit?: true }[] | null) => parts?.map(p => p.hit ? `[${p.text}]` : p.text).join('') ?? null;
const line = (id: string, startMs: number, text: string, speaker: string | null = null, endMs = startMs + 2500) => ({ id, startMs, endMs, text, speaker });
const ids = (places: { id: string }[][]) => places.map(p => p.map(l => l.id).join('+'));

test('a typed word finds the words it starts, whatever the case, the apostrophe or the quotation marks', () => {
  assert.deepEqual(marked('The pricing and the PRICE, not the enterprise.', 'pric'), ['pric', 'PRIC']);
  assert.deepEqual(marked('I’ll ask Dana’s team. Don\'t.', "dana's"), ['Dana’s']);
  assert.deepEqual(marked('I’ll call', 'll'), [], '"ll" does not start a word in "I’ll"');
  assert.deepEqual(marked('We call it ‘launch’ and "launch".', '“launch”'), ['launch', 'launch']);
  assert.deepEqual(marked('It costs $25,000.', '25,000'), ['25', '000']);
  assert.deepEqual(marked('我们讨论价格。', '价格'), ['价格'], 'words written without spaces');
  assert.deepEqual(marked('İstanbul and the price', 'price'), ['price'], 'a letter that grows in lower case moves nothing');
  assert.deepEqual(wordsOf(' two,  TWO plans! '), ['two', 'plans']);
});

test('several words belong together in one line, or in lines of one speaker close to each other', () => {
  const lines = [line('a', 0, 'We have two'), line('b', 3000, 'plans, a small one'), line('c', 30_000, 'Two plans.'), line('d', 60_000, 'two'), line('e', 75_000, 'plans'),
    line('f', 90_000, 'two', 'Me'), line('g', 92_000, 'plans', 'Them')];
  assert.deepEqual(ids(findPlaces(lines, ['two', 'plans'])), ['a+b', 'c']);
  assert.deepEqual(ids(findPlaces(lines, ['two'])), ['a', 'c', 'd', 'f']);
  assert.deepEqual(ids(findPlaces([line('a', 0, 'plans'), line('b', 1000, 'two'), line('c', 2000, 'two plans')], ['two', 'plans'])), ['a+b', 'c']);
  assert.deepEqual(findPlaces(lines, ['two', 'plans', 'three']), []);
  // A long line counts by where it ends, not by where it began.
  assert.deepEqual(ids(findPlaces([line('a', 0, 'and that is how we came to two', null, 15_000), line('b', 16_000, 'plans')], ['two', 'plans'])), ['a+b']);
  assert.deepEqual(ids(findPlaces([line('a', 0, 'two', null, 4000), line('b', 5000, 'small', null, 9000), line('c', 10_000, 'plans', null, 14_000)], ['two', 'small', 'plans'])), ['a+b+c'], 'each close to the next');
});

test('the title helps only where the lines alone have no such place', () => {
  const lines = [line('a', 0, 'Dana likes the pricing.'), line('b', 60_000, 'Dana left.')];
  assert.deepEqual(ids(findPlaces(lines, ['pricing', 'dana'], 'Pricing review')), ['a']);
  assert.deepEqual(ids(findPlaces(lines.slice(1), ['pricing', 'dana'], 'Pricing review')), ['b']);
  assert.deepEqual(findPlaces(lines, ['review'], 'Pricing review'), [], 'the title alone is not a place in the transcript');
  assert.deepEqual(neededWords(lines.slice(1), ['pricing', 'dana'], 'Pricing review'), ['dana']);
  assert.deepEqual(neededWords(lines, ['pricing', 'dana'], 'Pricing review'), ['pricing', 'dana']);
});

test('a long text shows the part around the words, and a piece each for words far apart', () => {
  const text = 'First we looked at the numbers for the spring, then Dana said the price is the thing people ask about, and after that we had lunch and talked about the garden.';
  const near = shown(around(text, ['price'], 60))!;
  assert.match(near, /^….*\[price\].*…$/);
  assert.ok(near.length < 70, near);
  assert.ok(text.includes(near.slice(1, -1).replace(/[[\]]/g, '')), near);
  assert.match(shown(around(text, ['numbers', 'price', 'lunch', 'garden'], 90))!, /\[numbers\].*\[price\].*\[lunch\].*\[garden\]/, 'every word stays');
  assert.equal(shown(around('A short price.', ['price'], 60)), 'A short [price].');
  const twice = 'The price at first. ' + 'Something else entirely was said here. '.repeat(3) + 'Then the price again.';
  assert.match(shown(around(twice, ['price'], 40, 100))!, /the \[price\] again\.$/, 'around the place itself, not an earlier mention');
  assert.deepEqual(cut('abc', [[0, 2], [1, 3]]), [{ text: 'ab', hit: true }, { text: 'c', hit: true }]);
});

async function withStore(run: (store: MeetingStore) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-search-'));
  const store = new MeetingStore(directory);
  try { await run(store); } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
}
let chunkNumber = 0;
type Said = [at: number, text: string];
/** One piece of audio with these sentences, each word 300 ms long. */
function say(store: MeetingStore, meetingId: string, source: string, startMs: number, said: Said[]) {
  const id = `00000000-0000-4000-8000-${String(++chunkNumber).padStart(12, '0')}`;
  store.db.prepare(`INSERT INTO chunks (id,meetingId,source,sequence,path,decodeStart,startMs,seconds,sampleRate,status,hash)
    VALUES (?,?,?,?,'audio/x.f32',0,?,30,48000,'queued','x')`).run(id, meetingId, source, chunkNumber, startMs);
  const words = said.flatMap(([at, text]) => text.split(' ').map((word, i) => ({ text: word, t0Ms: at + i * 320, t1Ms: at + i * 320 + 300 })));
  store.completeChunk(id, { text: said.map(s => s[1]).join(' '), words } as never);
}
const named = (store: MeetingStore, title: string, at: number) => { const { id } = store.createMeeting(title); store.db.prepare('UPDATE meetings SET createdAt=? WHERE id=?').run(at, id); return id; };

test('meetings with the words come newest first, with their first place in its surroundings', async () => withStore(async store => {
  const first = named(store, 'Forest planning', 1), second = named(store, 'Pricing review', 2), third = named(store, 'Garden', 3);
  say(store, first, 'mic:a', 0, [[0, 'The forest is quiet today.'], [9000, 'Nobody has asked about the price yet.'], [18_000, 'We can talk about it later.']]);
  say(store, second, 'mic:b', 0, [[0, 'Dana likes the small plan.']]);
  say(store, third, 'mic:c', 0, [[0, 'The enterprise is far away.']]);
  const found = await searchMeetings(store, ['pric']);
  assert.deepEqual(found.map(m => m.title), ['Pricing review', 'Forest planning']);
  assert.equal(found[0].line, null, 'only its title has the word');
  assert.match(shown(found[1].line)!, /quiet today\. Nobody has asked about the \[pric\]e yet\. We can/);
  assert.equal(shown((await searchMeetings(store, ['pricing', 'dana']))[0].line), '[Dana] likes the small plan.');
  assert.deepEqual(await searchMeetings(store, ['giraffe']), []);
  let turns = 0;
  assert.equal((await searchMeetings(store, ['the'], { stopped: () => ++turns === 1 })).length, 1, 'a search nobody waits for ends early');
}));

test('a search shows only what the transcript shows: no doubled call lines, nothing a replay has not reached', async () => withStore(async store => {
  const call = named(store, 'Call', 1);
  say(store, call, 'mic:a', 0, [[100, 'The giraffe price is seven dollars today.'], [12_000, 'My own zebra idea.']]);
  assert.equal((await searchMeetings(store, ['giraffe'])).length, 1);
  say(store, call, 'tab:b', 0, [[0, 'The giraffe price is seven dollars today.']]);
  const [twice] = store.segments(call).filter(s => /giraffe/.test(s.text));
  assert.equal(twice.source, 'tab:b', 'the microphone line is a doubled one');
  const whole = store.segments(call).map(l => [l.source === 'mic:a' ? 'Me' : 'Them', l.text]);
  // Asked for many meetings, the four transcripts being looked at are kept.
  const looked = [1, 2, 3, 4].map(n => { const id = named(store, `Looked at ${n}`, 10 + n); say(store, id, 'mic:x', 0, [[0, 'Nothing here.']]); store.segments(id); return id; });
  const kept = store as unknown as { transcripts: Map<string, unknown> };
  assert.deepEqual([...kept.transcripts.keys()], looked);
  const lines = store.db.prepare('SELECT id,source,startMs,endMs,text FROM segments WHERE meetingId=? ORDER BY startMs, ord').all(call) as { id: string; source: string; startMs: number; endMs: number; text: string }[];
  assert.deepEqual(store.shownLines(call, lines).map(l => [l.speaker, l.text]), whole);
  assert.equal((await searchMeetings(store, ['giraffe'])).length, 1);
  assert.equal(shown((await searchMeetings(store, ['zebra']))[0].line), 'My own [zebra] idea.', 'the other speaker’s words are not run into it');
  assert.deepEqual([...kept.transcripts.keys()], looked);

  // While that call is recorded, a fresh microphone line waits until the call's own audio has settled whether it is a doubled one.
  say(store, call, 'mic:a', 40_000, [[0, 'A fresh walrus appears.']]);
  store.db.prepare(`INSERT INTO chunks (id,meetingId,source,sequence,path,decodeStart,startMs,seconds,sampleRate,status,hash)
    VALUES ('00000000-0000-4000-8000-000000000000',?,'tab:b',999,'audio/x.f32',0,40000,30,48000,'queued','x')`).run(call);
  const live = (now: number) => searchMeetings(store, ['walrus'], { callSources: id => id === call ? ['tab:b'] : [], now: () => now });
  const at = Date.now(), seen = (now: number) => store.displaySegments(call, ['tab:b'], now).segments.some(s => /walrus/.test(s.text));
  assert.deepEqual([(await live(at)).length, seen(at)], [0, false]);
  assert.deepEqual([(await live(at + 9000)).length, seen(at + 9000)], [1, true]);

  const replay = named(store, 'Replay', 20);
  say(store, replay, 'file:r', 0, [[0, 'The lion is awake.'], [20_000, 'The tiger is asleep.']]);
  store.startReplay(replay, 'file:r', 1, 1000);
  assert.equal((await searchMeetings(store, ['lion'], { now: () => 6000 })).length, 1);
  assert.equal((await searchMeetings(store, ['tiger'], { now: () => 6000 })).length, 0);
  assert.equal((await searchMeetings(store, ['tiger'], { now: () => 40_000 })).length, 1);
}));

test('GET /api/search: at least two letters, the sample meeting last while it is in the list', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-search-'));
  const app = await startServer({ directory, port: 0, quick: null, heavy: null, drafts: null, notes: null, actions: null, board: null });
  try {
    const id = named(app.store, 'Own launch', 1);
    say(app.store, id, 'mic:a', 0, [[0, 'The launch is in May.']]);
    const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
    const get = (q: string) => fetch(`${app.url}/api/search?q=${encodeURIComponent(q)}`, { headers: { Cookie: cookie } });
    const meetings = async (q: string) => ((await (await get(q)).json()) as { meetings: { id: string; title: string; line: { text: string; hit?: true }[] }[] }).meetings;
    for (const q of ['', 'a', '!?', 'x'.repeat(201)]) assert.equal((await get(q)).status, 400, q.slice(0, 5));
    assert.equal((await fetch(`${app.url}/api/search?q=launch`)).status === 200, false, 'only the app’s own page');
    assert.deepEqual((await meetings('launch')).map(m => m.id), [id]);
    await fetch(`${app.url}/api/sample`, { method: 'POST', headers: { Cookie: cookie, Origin: app.url } });
    const both = await meetings('launch');
    assert.deepEqual(both.map(m => m.id), [id, SAMPLE_ID]);
    assert.equal(shown(both[0].line), 'The [launch] is in May.');
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
