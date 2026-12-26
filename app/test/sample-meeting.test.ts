import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server.ts';
import { SampleMeeting } from '../src/sample-meeting.ts';
import { paragraphsOf } from '../public/live-shared.js';
import { SAMPLE_ID, SAMPLE_NUMBERS_LINE, SAMPLE_TRY_NOTE, SAMPLE_TRY_WORDS, sampleActions } from '../public/sample.js';
import { createServer } from 'node:http';
import { model } from './helpers/gguf.ts';

/** A server as first opened: setup not seen; `ready` puts a speech model in place. */
async function fixture(t: any, { ready = false, settings = {}, setup = {} }: { ready?: boolean; settings?: object; setup?: object } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sample-meeting-')));
  await writeFile(join(directory, 'settings.json'), JSON.stringify({ aiMode: 'off', ...settings }));
  if (ready) await model(join(directory, 'models/example.gguf'));
  const start = () => startServer({ directory, port: 0, quick: null, heavy: null, drafts: null,
    setup: { worker: { workerScript: new URL('./fixtures/switch-worker.ts', import.meta.url) }, scan: { home: join(directory, 'home'), envModelPath: null, hfHome: null },
      ffmpeg: async () => ({ found: true, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }), ...setup } } as any);
  let app = await start();
  const cookie = async () => (await fetch(`${app.url}/setup`)).headers.get('set-cookie')!.split(';')[0];
  let session = await cookie();
  const request = (path: string, method = 'GET', value?: unknown) => fetch(`${app.url}${path}`, { method, redirect: 'manual',
    headers: { Cookie: session, Origin: app.url, 'Content-Type': 'application/json' }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
  const get = async (path: string) => { const r = await request(path); assert.equal(r.status, 200, path); return r.json(); };
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, request, get, app: () => app, base: `/api/meetings/${SAMPLE_ID}`,
    restart: async () => { await app.close(); app = await start(); session = await cookie(); } };
}

test('every note, card, plan and Try it word of the sample points at words that are in its transcript', () => {
  const sample = new SampleMeeting(), segments = sample.segments();
  const text = new Map(segments.map(s => [s.id, s.text]));
  assert.equal(segments.length, 11);
  assert.ok(text.get(SAMPLE_NUMBERS_LINE)!.includes(SAMPLE_TRY_WORDS));
  const { notes } = sample.notes().notes, items = [...notes.summary, ...notes.decisions, ...notes.actions, ...notes.openQuestions];
  assert.ok(items.some(i => i.text === SAMPLE_TRY_NOTE));
  for (const item of items) for (const cite of item.cites) assert.equal(text.get(cite), item.quote);
  for (const card of sample.board().cards) for (const line of card.occurrences[0].lines) { assert.equal(text.get(line.id), line.text); assert.equal(card.firstMs, line.startMs); }
  // Plans answer the notes' open questions, and their numbers follow from the line they are about.
  const plans = sample.plans().current!.plans, numbers = text.get(SAMPLE_NUMBERS_LINE)!;
  assert.deepEqual(plans.map(p => p.question), notes.openQuestions.map(q => q.text));
  for (const n of ['340', '500']) { assert.ok(numbers.includes(n)); assert.ok((plans[0] as unknown as { why: string }).why.includes(n)); }
  assert.match(plans[0].answer!.text, new RegExp(`^${500 - 340} to go in two weeks, about ${Math.ceil((500 - 340) / 14)} a day\\.$`));
  for (const id of [SAMPLE_ID, ...sample.board().cards.map(c => c.id)]) assert.match(id, /^[a-f0-9-]{36}$/);
  // Each line is a paragraph of its own, as in the picture of it.
  assert.equal(paragraphsOf(segments).length, segments.length);
  segments.forEach((s, i) => assert.ok(s.endMs > s.startMs && (!segments[i + 1] || s.endMs < segments[i + 1].startMs)));
});

test('the sample answers at once: Explain anywhere, the rest only for the sign-up numbers', () => {
  const sample = new SampleMeeting(() => 5000), lines = sample.segments(), numbers = { text: SAMPLE_TRY_WORDS, segmentIds: [SAMPLE_NUMBERS_LINE] };
  assert.deepEqual(sampleActions([SAMPLE_NUMBERS_LINE], 'We have 340'), ['explain', 'answer', 'compute', 'findSource']);
  assert.deepEqual(sampleActions([SAMPLE_NUMBERS_LINE], 'How are sign-ups going?'), ['explain']);
  assert.deepEqual(sampleActions([lines[0].id], '500'), ['explain']);
  for (const line of lines) assert.match(sample.ask({ action: 'explain', selection: { text: line.text, segmentIds: [line.id] } }).job.result!.markdown, /^\*\*.+\.\*\* .+\.$/);
  // Several lines: what Explain says about each, in order.
  const both = sample.ask({ action: 'explain', selection: { text: `${lines[7].text} ${lines[8].text}`, segmentIds: [lines[8].id, lines[7].id] } }).job;
  assert.match(both.result!.markdown, /^\*\*Priya makes the slides\.\*\*[\s\S]+\n\n\*\*They will talk about pricing later\.\*\*/);
  assert.equal(both.context.selection.startMs, lines[7].startMs);
  for (const action of ['answer', 'compute', 'findSource'] as const) {
    const { job } = sample.ask({ action, selection: numbers });
    assert.equal(job.state, 'done'); assert.equal(job.readyMade, true);
    // Every [n] in an answer has its source, and every source is used.
    assert.deepEqual([...job.result!.markdown.matchAll(/\[(\d)\]/g)].map(m => Number(m[1])), job.result!.checks.map(c => c.id));
  }
  assert.throws(() => sample.ask({ action: 'answer', selection: { text: 'Priya owns the deck.', segmentIds: [lines[7].id] } }), { status: 409 });
  for (const action of ['lookUp', 'other', undefined]) assert.throws(() => sample.ask({ action, selection: numbers }), { status: 409 });
  for (const selection of [undefined, { text: '', segmentIds: [lines[0].id] }, { text: 'x', segmentIds: [] }, { text: 'x', segmentIds: ['elsewhere'] }, { text: 'x'.repeat(5000), segmentIds: [lines[0].id] }]) {
    assert.throws(() => sample.ask({ action: 'explain', selection }), { status: 400 });
  }
  // Asked again: the answer that is there, on top.
  const first = sample.ask({ action: 'compute', selection: numbers });
  assert.equal(first.merged, true); assert.equal(sample.actions().jobs[0], first.job);
  assert.equal(new Set(sample.actions().jobs.map(j => j.id)).size, sample.actions().jobs.length);
});

test('the sample is in the list only once it is opened, never in the database, and is removed again', async t => {
  const f = await fixture(t, { ready: true, settings: { setupSeen: true } });
  assert.deepEqual((await f.get('/api/status')).meetings, []);
  assert.equal((await f.request(f.base)).status, 404);
  assert.deepEqual(await (await f.request('/api/sample', 'POST', {})).json(), { id: SAMPLE_ID });
  const own = await (await f.request('/api/meetings', 'POST', { title: 'Own meeting' })).json();
  assert.deepEqual((await f.get('/api/status')).meetings.map((m: any) => [m.title, Boolean(m.sample)]), [['Own meeting', false], ['Launch check-in', true]]);
  assert.deepEqual(f.app().store.meetings().map(m => m.id), [own.id]);

  assert.equal((await f.get(f.base)).meeting.title, 'Launch check-in');
  const page = await f.get(`${f.base}/segments`);
  assert.equal(page.segments.length, 11);
  assert.deepEqual((await f.get(`${f.base}/segments?have=${encodeURIComponent(page.segmentsTag)}`)).segments, []);
  assert.deepEqual(await f.get(`${f.base}/segment-location?id=${encodeURIComponent(SAMPLE_NUMBERS_LINE)}`), { id: SAMPLE_NUMBERS_LINE });
  assert.equal((await f.request(`${f.base}/segment-location?id=nothing`)).status, 404);
  assert.equal((await f.get(`${f.base}/notes`)).notes.notes.decisions.length, 2);
  assert.equal((await f.get(`${f.base}/plans`)).current.plans.length, 2);
  const exported = await f.request(`${f.base}/notes.md?version=1`), markdown = await exported.text();
  assert.match(exported.headers.get('content-disposition')!, /notes\.md/);
  assert.match(markdown, /^# Notes: Launch check-in\n\n\*From HearAlong’s sample meeting\. It is made up\.\*\n/);
  assert.doesNotMatch(markdown, /AI draft|unknown model/);

  const [card] = (await f.get(`${f.base}/board`)).cards;
  for (const [verb, dismissed] of [['dismiss', true], ['restore', false], ['dismiss', true]] as const) {
    assert.equal((await f.request(`${f.base}/board/cards/${card.id}/${verb}`, 'POST', {})).status, 200);
    assert.equal((await f.get(`${f.base}/board`)).cards[0].dismissed, dismissed);
  }
  assert.equal((await f.request(`${f.base}/board/cards/${own.id}/dismiss`, 'POST', {})).status, 404);
  const asked = await (await f.request(`${f.base}/actions`, 'POST', { action: 'compute', selection: { text: SAMPLE_TRY_WORDS, segmentIds: [SAMPLE_NUMBERS_LINE] } })).json();
  assert.deepEqual((await f.get(`${f.base}/actions`)).jobs, [asked.job]);

  // Nothing that records, asks an AI, renames, moves or deletes exists for it.
  for (const [method, path] of [['PATCH', ''], ['DELETE', ''], ['POST', '/notes'], ['POST', '/plans/runs'], ['POST', '/board/scan'], ['POST', `/board/cards/${card.id}/investigate`],
    ['POST', '/project'], ['POST', '/materials'], ['POST', '/memory/update'], ['POST', '/pcm'], ['POST', '/pcm/end'], ['POST', '/upload'], ['POST', '/replay'], ['POST', '/retry'], ['PUT', '/glossary']]) {
    assert.equal((await f.request(`${f.base}${path}`, method, {})).status, 409, `${method} ${path}`);
  }
  for (const path of ['/audio', '/transcript.md', '/deletion', '/glossary']) assert.equal((await f.request(`${f.base}${path}`)).status, 404, path);
  assert.equal((await f.request('/api/projects', 'POST', { name: 'From the sample', fromMeetingId: SAMPLE_ID })).status, 404);

  // Kept across a restart; what was done in it is not.
  await f.restart();
  assert.equal((await f.get('/api/status')).meetings.at(-1).sample, true);
  assert.deepEqual((await f.get(`${f.base}/actions`)).jobs, []);
  assert.equal((await f.get(`${f.base}/board`)).cards.some((c: any) => c.dismissed), false);

  assert.equal((await f.request('/api/sample', 'DELETE', {})).status, 200);
  assert.deepEqual((await f.get('/api/status')).meetings.map((m: any) => m.title), ['Own meeting']);
  assert.equal((await f.request(`${f.base}/notes`)).status, 404);
  assert.equal((await f.request('/api/sample')).status, 405);
  assert.equal(JSON.parse(await readFile(join(f.directory, 'settings.json'), 'utf8')).sample, false);
});

test('the sample opens before setup is finished, and removing it leads back to where the user was', async t => {
  const f = await fixture(t);
  const goes = async () => { const r = await f.request('/'); return r.status === 302 ? r.headers.get('location') : r.status; };
  assert.equal(await goes(), '/setup');
  await f.request('/api/sample', 'POST', {});
  assert.equal(await goes(), 200);
  assert.equal((await f.get('/api/setup')).seen, false); // opening the sample is not finishing setup
  await f.request('/api/sample', 'DELETE', {});
  assert.equal(await goes(), '/setup');

  // Speech became ready meanwhile: the app is where they are now, with or without the sample.
  const g = await fixture(t, { ready: true });
  await g.request('/api/sample', 'POST', {}); await g.request('/api/sample', 'DELETE', {});
  assert.equal((await g.get('/api/setup')).seen, true);
  assert.equal((await g.request('/')).status, 200);
});

test('status says how far the speech model download is while it runs or is paused, and nothing before it or once it is cancelled', async t => {
  let more: () => void = () => {};
  const total = 1000, host = createServer((_, res) => { res.writeHead(200, { 'Content-Length': total }); res.write(Buffer.alloc(440)); more = () => res.end(Buffer.alloc(560)); });
  await new Promise<void>(done => host.listen(0, '127.0.0.1', done));
  t.after(() => { host.closeAllConnections(); host.close(); });
  const f = await fixture(t, { setup: { download: { url: `http://127.0.0.1:${(host.address() as any).port}/model.gguf`, bytes: total, sha256: '0'.repeat(64), freeSpace: async () => 1e12 } } });
  const now = async () => (await f.get('/api/status')).speechDownload;
  const until = async (test: (state: any) => boolean) => { const end = Date.now() + 10_000; for (;;) { const state = await now(); if (test(state)) return state; assert.ok(Date.now() < end, JSON.stringify(state)); await new Promise(r => setTimeout(r, 20)); } };
  assert.equal(await now(), null);
  await f.request('/api/setup/speech/download', 'POST', { use: true });
  assert.deepEqual(await until(s => s?.percent === 44), { state: 'downloading', percent: 44 });
  await f.request('/api/setup/speech/pause', 'POST', {});
  assert.deepEqual(await now(), { state: 'paused' });
  await f.request('/api/setup/speech/cancel', 'POST', {});
  assert.equal(await now(), null);
  more();
});
