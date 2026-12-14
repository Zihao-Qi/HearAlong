import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanTitleReply, hasDefaultName, MeetingTitles, titlePrompt, titleSample, TITLE_PAUSE_MS, TITLE_WORDS } from '../src/meeting-title.ts';
import { startServer } from '../src/server.ts';
import type { PiAnswer } from '../src/pi-rpc.ts';
import type { Meeting } from '../src/store.ts';
import { until } from './helpers/setup-pi.ts';
import { AiDeferred } from '../src/ai-deferral.ts';

const answer = (text: string, extra: Partial<PiAnswer> = {}): PiAnswer => ({ text, ms: 1, attempts: 1, aborted: false, stopReason: 'stop', usages: [], ...extra });
const words = (n: number, word = 'lantern') => Array.from({ length: n }, (_, i) => `${word}${i}`).join(' ');
const stamp = (at: number) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

test('the sample is the whole transcript when short, else its first words', () => {
  assert.equal(titleSample(['one  two', 'three']), 'one two three');
  const sample = titleSample([words(3000, 'w')]).split(' ');
  assert.equal(sample.length, TITLE_WORDS);
  assert.equal(sample[0], 'w0'); assert.equal(sample.at(-1), `w${TITLE_WORDS - 1}`);
  assert.match(titlePrompt('fictional words'), /<<<\nfictional words\n>>>$/);
});

test('mixed title limits preserve original script boundaries, case and decimal values', () => {
  // Two Han characters count as one word.
  assert.equal(titleSample(['今天比较Model与7.25版本'], 5), '今天比较Model与7.25版');
  assert.equal(titleSample(['周五讨论  Q3预算'], 3), '周五讨论 Q3');
  assert.equal(cleanTitleReply('实验模型对比结果讨论'), '实验模型对比结果讨论', '5 words');
  assert.equal(cleanTitleReply('实验模型对比结果讨论实验模型对比结果讨论'), '实验模型对比结果讨论实验模型对比', 'cut to 8 words');
  assert.equal(cleanTitleReply('本次会议的主要目标是讨论新的实验模型以及下周的发布计划安排'), '', 'a 14-word reply is no title');
});

test('a reply becomes one short clean name, or nothing', () => {
  assert.equal(cleanTitleReply('Lantern parade route'), 'Lantern parade route');
  assert.equal(cleanTitleReply('Title: "Kite festival budget."\nSecond line'), 'Kite festival budget');
  assert.equal(cleanTitleReply('\n\n  Lantern parade route  \n'), 'Lantern parade route');
  assert.equal(cleanTitleReply('one two three four five six seven eight nine ten'), 'one two three four five six seven eight', 'at most 8 words');
  for (const empty of ['', '   ', '""', 'Title:']) assert.equal(cleanTitleReply(empty), '', empty);
  // Markdown, labels and lead-in lines, as models often reply.
  assert.equal(cleanTitleReply('**Q3 lantern plan**'), 'Q3 lantern plan');
  assert.equal(cleanTitleReply('# Q3 lantern plan'), 'Q3 lantern plan');
  assert.equal(cleanTitleReply('- Q3 lantern plan'), 'Q3 lantern plan');
  assert.equal(cleanTitleReply('**Title:** Q3 lantern plan'), 'Q3 lantern plan');
  assert.equal(cleanTitleReply("Here's a title:\nQ3 lantern plan"), 'Q3 lantern plan');
  assert.equal(cleanTitleReply('1. Q3 lantern plan\n2. Kite budget'), 'Q3 lantern plan', 'the first of several');
  assert.equal(cleanTitleReply('```text\nQ3 lantern plan\n```'), 'Q3 lantern plan', 'a fenced block with a language tag');
  assert.equal(cleanTitleReply('I/O performance tuning'), 'I/O performance tuning', 'a title may start with I');
  for (const refusal of ['"I cannot name this."', 'N/A.', 'None.', 'Untitled', "I'm sorry, I can't tell.", 'I\u2019m sorry, I can\u2019t tell.', 'I am sorry.', 'Untitled meeting', 'Meeting 22 Nov, 18:21'])
    assert.equal(cleanTitleReply(refusal), '', refusal);
  assert.equal(cleanTitleReply('```Q3 lantern plan```'), 'Q3 lantern plan', 'a one-line fence');
  assert.equal(cleanTitleReply('Meeting Nov 24, 02:47 PM'), '', 'the page\'s own stamp');
  assert.equal(cleanTitleReply('Meeting 22 Nov, 18:21 notes on Q3 budget plan for next year'), '', 'a stamp that only fits once cut to 8 words');
  for (const title of ['Meeting 2026 roadmap', 'Meeting 2 follow-up']) assert.equal(cleanTitleReply(title), title, title);
  // A refusal or an explanation is no name.
  for (const refusal of ['I cannot determine the topic of this noisy transcript.', "Sorry, there isn't enough to go on.", 'Unable to tell', 'N/A',
    'The participants talked about many unrelated things and no single topic stands out clearly here']) assert.equal(cleanTitleReply(refusal), '', refusal);
});

test('only a name HearAlong made up counts as default', () => {
  const at = Date.now();
  const meeting = (title: string, autoTitle: string | null, replay: string | null = null) => ({ id: 'm', title, autoTitle, createdAt: at, replay }) as Meeting;
  assert.equal(hasDefaultName(meeting('Untitled meeting', 'Untitled meeting')), true);
  assert.equal(hasDefaultName(meeting(`Meeting ${stamp(at)}`, `Meeting ${stamp(at)}`)), true);
  assert.equal(hasDefaultName(meeting('kite.m4a (replay)', 'kite.m4a (replay)', '{}')), true);
  assert.equal(hasDefaultName(meeting('kite.m4a (replay)', 'kite.m4a (replay)')), false, 'not a replay meeting');
  assert.equal(hasDefaultName(meeting('Lantern parade route', 'Lantern parade route')), false, 'already named by notes or a title pass');
  assert.equal(hasDefaultName(meeting('Untitled meeting', null)), false, 'the user typed it');
  assert.equal(hasDefaultName(meeting('Meeting 22 Nov, 18:21', 'Meeting 22 Nov, 18:21')), true, 'the page\'s stamp in another locale');
  assert.equal(hasDefaultName(meeting('Meeting with the lantern club', 'Meeting with the lantern club')), false, 'no stamp');
  assert.equal(hasDefaultName(meeting('Meeting 2026 roadmap', 'Meeting 2026 roadmap')), false, 'a notes title with digits but no clock time');
  assert.equal(hasDefaultName(meeting('Meeting 24 nov., 08 h 41', 'Meeting 24 nov., 08 h 41')), true, 'a French Canadian stamp');
  assert.equal(hasDefaultName(meeting('Meeting \u0662\u0664 \u0646\u0648\u0641\u060c \u0660\u0668:\u0664\u0661', 'Meeting \u0662\u0664 \u0646\u0648\u0641\u060c \u0660\u0668:\u0664\u0661')), true, 'Arabic-Indic digits');
});

async function server(t: any, ask: ((message: string) => Promise<PiAnswer>) | null) {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-title-auto-'));
  const asked: string[] = [];
  const app = await startServer({ directory, port: 0, recognizer: null, drafts: null, quick: null, heavy: null, notes: null, board: null, actions: null, plans: null,
    titles: ask && (message => { asked.push(message); return ask(message); }), titleTickMs: 20 });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  /** A meeting with `n` transcript words whose recording has just ended. */
  const recorded = async (title: string, n: number, madeUp = true, word = 'lantern', replayFrom?: number) => {
    const meeting = app.store.createMeeting(title, madeUp);
    const chunk = await app.store.addPcm(meeting.id, 'mic:fixture', 0, 0, 16000, Buffer.alloc(64000));
    app.store.completeChunk(chunk.id, { text: words(n, word), words: [], backend: 'fixture', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' });
    // A replay meeting takes no new audio: it becomes one after its transcript is in, before its end is recorded.
    if (replayFrom !== undefined) app.store.startReplay(meeting.id, 'mic:fixture', 1, replayFrom);
    app.store.recordingEnded(meeting.id, Date.now());
    return meeting.id;
  };
  const title = (id: string) => app.store.meeting(id).title;
  /** Enough ticks for every waiting meeting to be looked at. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 200));
  return { app, asked, recorded, title, settle };
}

test('after a recording ends, a meeting with a made-up name is named from its transcript', async t => {
  const s = await server(t, async () => answer('"Lantern parade route."'));
  const id = await s.recorded(`Meeting ${stamp(Date.now())}`, 200);
  await until(() => s.title(id) === 'Lantern parade route', 5000, 'the meeting to be named');
  assert.equal(s.app.store.meeting(id).autoTitle, 'Lantern parade route', 'still the app\'s name: notes may improve it, a rename protects it');
  assert.equal(s.asked.length, 1);
  assert.match(s.asked[0], /lantern0 lantern1/);
});

test('no call for a name the user gave, a short recording, or one that ended before the app started', async t => {
  const s = await server(t, async () => answer('Kite festival'));
  const old = s.app.store.createMeeting('Untitled meeting', true);
  const chunk = await s.app.store.addPcm(old.id, 'mic:fixture', 0, 0, 16000, Buffer.alloc(64000));
  s.app.store.completeChunk(chunk.id, { text: words(300), words: [], backend: 'fixture', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' });
  s.app.store.recordingEnded(old.id, Date.now() - 3_600_000);
  const typed = await s.recorded('Untitled meeting', 300, false);
  const short = await s.recorded('Untitled meeting', 100);
  await s.settle();
  assert.deepEqual(s.asked, []);
  assert.deepEqual([s.title(old.id), s.title(typed), s.title(short)], ['Untitled meeting', 'Untitled meeting', 'Untitled meeting']);
});

test('a failed or unusable answer leaves the name and is not retried', async t => {
  let mode: 'throw' | 'empty' | 'cut' = 'throw';
  const s = await server(t, async () => {
    if (mode === 'throw') throw new Error('fictional model failure');
    return mode === 'empty' ? answer('  ') : answer('Kite festival', { stopReason: 'length' });
  });
  const failed = await s.recorded('Untitled meeting', 200);
  await until(() => s.asked.length === 1, 5000, 'the first call');
  mode = 'empty';
  const empty = await s.recorded('Untitled meeting', 200, true, 'kite');
  await until(() => s.asked.length === 2, 5000, 'the second call');
  mode = 'cut';
  const cut = await s.recorded('Untitled meeting', 200, true, 'ribbon');
  await until(() => s.asked.length === 3, 5000, 'the third call');
  await s.settle();
  assert.equal(s.asked.length, 3, 'one attempt each');
  assert.deepEqual([s.title(failed), s.title(empty), s.title(cut)], ['Untitled meeting', 'Untitled meeting', 'Untitled meeting']);
});

test('notes or the user naming the meeting during the call win', async t => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const s = await server(t, async () => { await held; return answer('Kite festival'); });
  const id = await s.recorded('Untitled meeting', 200);
  await until(() => s.asked.length === 1, 5000, 'the call');
  assert.equal(s.app.store.titleFromNotes(id, 'Lantern parade route'), true);
  release();
  await s.settle();
  assert.equal(s.title(id), 'Lantern parade route');
});

test('one call per meeting: a later recording after an unusable answer does not ask again', async t => {
  let reply = '';
  const s = await server(t, async () => answer(reply));
  const id = await s.recorded('Untitled meeting', 200);
  await until(() => s.asked.length === 1, 5000, 'the first call');
  reply = 'Lantern parade route';
  s.app.store.recordingEnded(id, Date.now() + 1);
  await s.settle();
  assert.equal(s.asked.length, 1);
  assert.equal(s.title(id), 'Untitled meeting');
});

/** The naming loop driven by hand: which meetings record, what is still coming in, and the time. */
async function titlesFor(t: any, reply: () => Promise<PiAnswer> = async () => answer('Lantern parade route')) {
  const s = await server(t, null);
  const asked: string[] = [], recording = new Set<string>(), coming = new Set<string>();
  let at = Date.now();
  const titles = new MeetingTitles({ store: s.app.store, since: at - 1000, now: () => at, recording: () => recording,
    stillComing: id => coming.has(id), ask: () => async message => { asked.push(message); return reply(); }, log: () => {} });
  const chunk = async (id: string, sequence: number, n: number, word: string) => {
    const piece = await s.app.store.addPcm(id, 'mic:fixture', sequence, sequence * 60_000, 16000, Buffer.alloc(64000));
    s.app.store.completeChunk(piece.id, { text: words(n, word), words: [], backend: 'fixture', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' });
  };
  return { ...s, titles, asked, recording, coming, chunk, setNow: (value: number) => { at = value; } };
}

test('the title trigger and sample count the same unspaced Mandarin characters', async t => {
  const s = await titlesFor(t);
  const id = s.app.store.createMeeting('Untitled meeting', true).id;
  s.recording.add(id); s.coming.add(id);
  const chunk = await s.app.store.addPcm(id, 'mic:fixture', 0, 0, 16000, Buffer.alloc(64000));
  const text = '实验'.repeat(TITLE_WORDS); // two Han characters are one word
  s.app.store.completeChunk(chunk.id, { text: text + '结束', words: [], backend: 'fixture', computeMs: 1, decodeMs: 1,
    audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' });
  await s.titles.tick();
  assert.deepEqual(s.asked, [titlePrompt(text)]);
});

test(`during a recording the meeting is named from its first ${TITLE_WORDS} words as soon as they are in`, async t => {
  const s = await titlesFor(t);
  const id = s.app.store.createMeeting('Untitled meeting', true).id;
  s.recording.add(id); s.coming.add(id);
  await s.chunk(id, 0, 900, 'kite');
  await s.titles.tick();
  assert.equal(s.asked.length, 0, 'still short of the words it needs');
  await s.chunk(id, 1, 900, 'ribbon');
  await s.titles.tick();
  assert.equal(s.asked.length, 1);
  assert.equal(s.title(id), 'Lantern parade route', 'named while still recording');
  const sample = s.asked[0].split('<<<\n')[1].split('\n>>>')[0].split(' ');
  assert.equal(sample.length, TITLE_WORDS);
  assert.deepEqual([sample[0], sample.at(-1)], ['kite0', 'ribbon99'], 'the first words, nothing later');
  await s.titles.tick();
  assert.equal(s.asked.length, 1, 'one call');
});

test('while recording, words after a piece still waiting for its retry do not count: the name comes from the real start', async t => {
  const s = await titlesFor(t);
  const id = s.app.store.createMeeting('Untitled meeting', true).id;
  s.recording.add(id); s.coming.add(id);
  const first = await s.app.store.addPcm(id, 'mic:fixture', 0, 0, 16000, Buffer.alloc(64000));
  s.app.store.failChunk(first.id, 'fictional recognizer failure', Date.now() + 60_000);
  await s.chunk(id, 1, 1200, 'ribbon');
  await s.titles.tick();
  assert.equal(s.asked.length, 0, 'the first minute is missing');
  s.app.store.completeChunk(first.id, { text: words(300, 'kite'), words: [], backend: 'fixture', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' });
  await s.titles.tick();
  assert.equal(s.asked.length, 1);
  assert.match(s.asked[0]!, /<<<\nkite0 .* ribbon699\n>>>/);
});

test('a rate limit keeps the meeting\'s try: no call for a while, then it is named', async t => {
  let limited = true;
  const s = await titlesFor(t, async () => {
    if (limited) { limited = false; return answer('', { stopReason: 'error', errorMessage: '429 Too Many Requests' }); }
    return answer('Lantern parade route');
  });
  const id = s.app.store.createMeeting('Untitled meeting', true).id;
  await s.chunk(id, 0, 300, 'kite'); s.app.store.recordingEnded(id, Date.now());
  const start = Date.now(); s.setNow(start);
  await s.titles.tick();
  assert.equal(s.asked.length, 1);
  s.setNow(start + TITLE_PAUSE_MS - 1000);
  await s.titles.tick();
  assert.equal(s.asked.length, 1, 'paused');
  s.setNow(start + TITLE_PAUSE_MS + 1);
  await s.titles.tick();
  assert.equal(s.asked.length, 2);
  assert.equal(s.title(id), 'Lantern parade route');
});

test('while recording, a piece that failed for good does not hold the name back', async t => {
  const s = await titlesFor(t);
  const id = s.app.store.createMeeting('Untitled meeting', true).id;
  s.recording.add(id); s.coming.add(id);
  const first = await s.app.store.addPcm(id, 'mic:fixture', 0, 0, 16000, Buffer.alloc(64000));
  s.app.store.failChunk(first.id, 'fictional recognizer failure', null);
  await s.chunk(id, 1, 1200, 'ribbon');
  await s.titles.tick();
  assert.equal(s.asked.length, 1);
  assert.match(s.asked[0]!, /<<<\nribbon0 /);
});

test('while recording, a piece that ends with no words is counted again: the words after it are no longer held back', async t => {
  const s = await titlesFor(t);
  const id = s.app.store.createMeeting('Untitled meeting', true).id;
  s.recording.add(id); s.coming.add(id);
  const silent = await s.app.store.addPcm(id, 'mic:fixture', 0, 0, 16000, Buffer.alloc(64000));
  await s.chunk(id, 1, 1200, 'ribbon');
  await s.titles.tick();
  assert.equal(s.asked.length, 0, 'held back by the piece still queued');
  s.app.store.completeChunk(silent.id, { text: '', words: [], backend: 'fixture', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' });
  await s.titles.tick();
  assert.equal(s.asked.length, 1);
});

test('while recording, mic words past the call audio not yet cut into a piece are held back (their echo is not yet known)', async t => {
  const s = await titlesFor(t);
  const id = s.app.store.createMeeting('Untitled meeting', true).id;
  s.recording.add(id); s.coming.add(id);
  await s.chunk(id, 0, 600, 'kite');
  await s.app.store.addFrame(id, 'tab:fixture', 0, 30_000, Buffer.alloc(64000));
  await s.chunk(id, 1, 600, 'ribbon');
  await s.titles.tick();
  assert.equal(s.asked.length, 0, 'only the 600 words before the call audio count');
  s.app.store.db.prepare('DELETE FROM frames WHERE meetingId=?').run(id); // the call window sealed and transcribed (silent)
  await s.titles.tick();
  assert.equal(s.asked.length, 1);
});

test('a meeting that stops short of the words is named once it ends, though its transcript did not change', async t => {
  const s = await titlesFor(t);
  const id = s.app.store.createMeeting('Untitled meeting', true).id;
  s.recording.add(id); s.coming.add(id);
  await s.chunk(id, 0, 300, 'kite');
  await s.titles.tick();
  assert.equal(s.asked.length, 0);
  s.recording.delete(id); s.coming.delete(id); s.app.store.recordingEnded(id, Date.now());
  await s.titles.tick();
  assert.equal(s.title(id), 'Lantern parade route');
  assert.match(s.asked[0], /kite0 .* kite299\n>>>/);
});

test('a meeting that ended before the app started is named when it is recorded again', async t => {
  const s = await titlesFor(t);
  const id = s.app.store.createMeeting('Untitled meeting', true).id;
  await s.chunk(id, 0, 600, 'kite');
  s.app.store.recordingEnded(id, Date.now() - 3_600_000);
  await s.titles.tick();
  assert.equal(s.asked.length, 0, 'an old meeting keeps its name');
  s.recording.add(id); s.coming.add(id);
  await s.chunk(id, 1, 600, 'ribbon');
  await s.titles.tick();
  assert.equal(s.title(id), 'Lantern parade route');
});

test(`a replay is named once ${TITLE_WORDS} words have played, from those words only`, async t => {
  const s = await titlesFor(t);
  const id = s.app.store.createMeeting('kite.m4a (replay)', true).id;
  await s.chunk(id, 0, 600, 'kite'); await s.chunk(id, 1, 600, 'ribbon');
  const startedAt = Date.now();
  s.app.store.startReplay(id, 'mic:fixture', 1, startedAt);
  s.app.store.recordingEnded(id, startedAt);
  s.coming.add(id);
  s.setNow(startedAt + 30_000);
  await s.titles.tick();
  assert.equal(s.asked.length, 0, 'only the first 600 words have played');
  s.setNow(startedAt + 62_000);
  await s.titles.tick();
  assert.equal(s.title(id), 'Lantern parade route', 'named before the replay ends');
  assert.match(s.asked[0], /kite0 .* ribbon399\n>>>/);
});

test('replays are named when the replay has played to its end', async t => {
  const s = await server(t, async () => answer('Kite festival'));
  // Its 1 s of audio still playing for a moment: still coming in, so it waits; then it has played to its end.
  const id = await s.recorded('kite.m4a (replay)', 200, true, 'kite', Date.now() - 500);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.deepEqual(s.asked, [], 'not while the replay plays');
  await until(() => s.title(id) === 'Kite festival', 5000, 'the replay to be named');
});

test('a call the model lane postpones is not an attempt: a later tick names the meeting', async t => {
  let postpone = true;
  const s = await server(t, async () => {
    if (postpone) { postpone = false; throw new AiDeferred(); }
    return answer('Lantern parade route');
  });
  const id = await s.recorded('Untitled meeting', 200);
  await until(() => s.title(id) === 'Lantern parade route', 5000, 'the retry');
  assert.equal(s.asked.length, 2);
});

test('a meeting that is not ready yet is checked again: a replay marked just after its upload, words added by a retry', async t => {
  const s = await server(t, async () => answer('Kite festival'));
  // Its end is recorded before it is marked as a replay (as /upload then /replay do).
  const replay = await s.recorded('kite.m4a (replay)', 200);
  // 100 words came through; the second piece failed, and the user retries it later.
  const short = s.app.store.createMeeting('Untitled meeting', true).id;
  const done = await s.app.store.addPcm(short, 'mic:fixture', 0, 0, 16000, Buffer.alloc(64000));
  s.app.store.completeChunk(done.id, { text: words(100, 'ribbon'), words: [], backend: 'fixture', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' });
  const failed = await s.app.store.addPcm(short, 'mic:fixture', 1, 1000, 16000, Buffer.alloc(64000));
  s.app.store.failChunk(failed.id, 'fictional recognizer failure', null);
  s.app.store.recordingEnded(short, Date.now());
  await s.settle();
  assert.deepEqual(s.asked, []);
  s.app.store.startReplay(replay, 'mic:fixture', 1, Date.now() - 60_000);
  s.app.store.retryChunk(failed.id);
  s.app.store.completeChunk(failed.id, { text: words(100, 'kite'), words: [], backend: 'fixture', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none' });
  await until(() => s.title(replay) === 'Kite festival' && s.title(short) === 'Kite festival', 5000, 'both to be named');
});

test('a meeting named by notes is looked at once, not on every tick', async t => {
  const s = await server(t, async () => answer('Kite festival'));
  const id = await s.recorded('Untitled meeting', 200);
  // Notes name it before the first tick sees it.
  assert.equal(s.app.store.titleFromNotes(id, 'Lantern parade route'), true);
  let looks = 0;
  const meeting = s.app.store.meeting.bind(s.app.store);
  t.mock.method(s.app.store, 'meeting', (meetingId: string) => { if (meetingId === id) looks++; return meeting(meetingId); });
  await s.settle(); await s.settle();
  assert.ok(looks <= 1, `looked at ${looks} times`);
  assert.deepEqual(s.asked, []);
  assert.equal(s.title(id), 'Lantern parade route');
});

test('a short meeting is counted again only when its transcript changes, not on every tick', async t => {
  const s = await server(t, async () => answer('Kite festival'));
  const id = await s.recorded('Untitled meeting', 100);
  let counts = 0;
  const segments = s.app.store.segments.bind(s.app.store);
  t.mock.method(s.app.store, 'segments', (meetingId: string) => { if (meetingId === id) counts++; return segments(meetingId); });
  await s.settle(); await s.settle();
  assert.ok(counts <= 1, `counted ${counts} times over about 20 ticks`);
  assert.deepEqual(s.asked, []);
});
