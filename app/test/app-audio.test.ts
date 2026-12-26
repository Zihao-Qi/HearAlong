import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { MeetingStore } from '../src/store.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppCaptureControl } from '../src/app-capture.ts';
import { rolesFor, compareSegments } from '../src/speakers.ts';
import { startServer } from '../src/server.ts';

const app = { id: 'test.fictional.meet', name: 'Fictional Meet' };
const source = () => `app:${randomUUID()}`;

test('call menu focuses the first visible menu item, never Back or the hidden Chrome tab', async () => {
  const code = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const open = code.slice(code.indexOf('function openCallMenu('), code.indexOf("$('start').onclick ="));
  for (const [desktop, anchor, expected] of [[true, 'start', 'app'], [true, 'add-tab', 'app'], [false, 'start', 'call-tab']] as const) {
    let focused = '';
    const button = (id: string, hidden = false) => ({ hidden, offsetParent: {}, focus() { focused = id; }, setAttribute() {}, parentElement: { append() {} } });
    const back = button('call-back'), tab = button('call-tab', desktop), appItem = button('app');
    const nodes = { start: button('start'), 'add-tab': button('add-tab'), 'call-back': back,
      'call-tab': tab, 'start-menu': { hidden: true, querySelectorAll: (selector: string) => selector === '[role="menuitem"]' ? [tab, appItem] : [back, tab, appItem] } };
    const context = { $: (id: keyof typeof nodes) => nodes[id], closeStartMenu() {}, startMenuStep() {}, callMenuAnchor: null, callMenuTimer: null, callMenuFocusPending: false,
      refreshCallApps: async () => {}, fitStartMenu() {}, setInterval: () => 1 };
    runInNewContext(`${open}\nopenCallMenu(${JSON.stringify(anchor)});`, context);
    assert.equal(focused, expected);
  }
});

test('disappearing focused app row moves focus to a visible item; desktop empty/unavailable copy', async () => {
  const code = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const refresh = code.slice(code.indexOf('async function refreshCallApps('), code.indexOf('function openCallMenu('));
  for (const [desktop, available, adding] of [[true, true, false], [true, false, true], [false, false, false]]) {
    let focused = '';
    const button = (id: string, hidden = false) => ({ hidden, offsetParent: hidden ? null : {}, focus() { focused = id; } });
    const back = button('back', adding), tab = button('tab', desktop), remaining = button('remaining');
    const gone = { dataset: { app: 'gone' }, remove() {} };
    const empty = { textContent: '', hidden: true };
    const nodes = { 'call-apps': { children: [gone] }, 'call-empty': empty, 'call-back': back,
      'start-menu': { querySelectorAll: (selector: string) => selector === '[role="menuitem"]' ? [tab, remaining] : [back, tab, remaining] } };
    const context = { $: (id: keyof typeof nodes) => nodes[id], callMenuAnchor: 'start', callMenuFocusPending: false, helperAvailable: false, helperCheckedAt: 0,
      api: async () => ({ available, apps: [] }), window: { hearalong: { desktop } }, document: { activeElement: gone } };
    await runInNewContext(`${refresh}\nrefreshCallApps();`, context);
    assert.equal(focused, desktop ? 'remaining' : 'tab');
    assert.equal(empty.hidden, false);
    assert.equal(empty.textContent, desktop && !available ? 'Meeting-app audio is not available right now. You can record the microphone.' : 'No meeting app is playing sound.');
  }
});

test('late app discovery focuses the first item once, from Back or outside the menu', async () => {
  const code = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const refresh = code.slice(code.indexOf('async function refreshCallApps('), code.indexOf('function fitStartMenu('));
  for (const initial of ['back', 'outside']) {
    const back = {}, outside = {};
    const document = { activeElement: initial === 'back' ? back : outside };
    const row = { hidden: false, offsetParent: {}, dataset: { app: app.id }, focus() { document.activeElement = row; } };
    const menu = { contains: (node: unknown) => node === back || node === row, querySelectorAll: () => [row] };
    const nodes = { 'call-apps': { children: [row] }, 'call-back': back, 'start-menu': menu, 'call-empty': { hidden: true, textContent: '' } };
    const context = { $: (id: keyof typeof nodes) => nodes[id], document, callMenuAnchor: 'start-new', callMenuFocusPending: true,
      helperAvailable: false, helperCheckedAt: 0, window: { hearalong: { desktop: true } }, api: async () => ({ available: true, apps: [app] }) };
    await runInNewContext(`${refresh}\nrefreshCallApps();`, context);
    assert.equal(document.activeElement, row); assert.equal(context.callMenuFocusPending, false);
    document.activeElement = outside;
    await runInNewContext(`${refresh}\nrefreshCallApps();`, context);
    assert.equal(document.activeElement, outside, 'later polls do not steal focus again');
  }
});

test('microphone app processing requests all only when advertised and records the applied mode', async () => {
  const code = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const attach = code.slice(code.indexOf('async function attachApp('), code.indexOf('let appCapturePolling'));
  const settings = code.slice(code.indexOf('function captureSettings('), code.indexOf('async function listMicrophones('));
  for (const capabilities of [undefined, [true, false], ['remote-only', true], ['all', 'remote-only', true]]) {
    const applied: Record<string, unknown>[] = [];
    const track = { getCapabilities: () => ({ echoCancellation: capabilities }), getSettings: () => ({ echoCancellation: true }),
      applyConstraints: async (c: Record<string, unknown>) => { applied.push(c); } };
    const stream = { getAudioTracks: () => [track] };
    const session = { sources: new Map<string, unknown>([['mic', { stream, firstSaved: true }]]), startedAt: Date.now(), offsetMs: 0 };
    const context = { capture: session, crypto: { randomUUID }, pageId: 'page', micSettings: { room: true }, controls() {}, renderLive() {}, lastSnapshot: null, log() {}, post: async () => ({ accepted: true }) };
    const functions = runInNewContext(`${attach}\n${settings}\n({ attachApp, captureSettings })`, context);
    await functions.attachApp(session, app);
    const expected = capabilities?.includes('all' as never) ? 'all' : true;
    assert.deepEqual(JSON.parse(JSON.stringify(applied)), [{ echoCancellation: expected, noiseSuppression: true, autoGainControl: true }]);
    const recorded = functions.captureSettings('mic', stream, true);
    assert.equal(recorded.echoCancellation, expected); assert.equal(recorded.roomMode, false);
  }
});

test('export and AI context wording distinguishes tab-only, app-only and mixed meetings', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hearalong-call-words-'));
  const store = new MeetingStore(directory);
  try {
    for (const [kinds, expected] of [[['tab'], 'meeting tab'], [['app'], 'meeting app'], [['tab', 'app'], 'meeting tab or app']] as const) {
      const meeting = store.createMeeting('Fictional call');
      for (const kind of kinds) await store.addPcm(meeting.id, `${kind}:${randomUUID()}`, 0, 0, 16000, Buffer.alloc(64000));
      assert.ok(store.markdown(meeting.id).includes(`"Them" is the ${expected} (everyone on the call)`));
    }
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
test('app control: discovery lease, recording/page fencing, one Them, stop and late completion', () => {
  let now = 100_000;
  const control = new AppCaptureControl(() => now);
  assert.equal(control.available(), false);
  control.report({ available: true, apps: [app] });
  assert.deepEqual(control.requestList(), { available: true, apps: [app] });
  assert.equal(control.wantsList(), true);
  const request = { app, source: source(), meetingId: randomUUID(), pageId: 'page', recordingId: randomUUID(), clockStart: now };
  const current = { ...request, sources: [`mic:${randomUUID()}`], stopping: false };
  assert.equal(control.start(request, null), false);
  assert.equal(control.start(request, { ...current, pageId: 'other' }), false);
  assert.equal(control.start(request, { ...current, recordingId: randomUUID() }), false);
  assert.throws(() => control.start({ ...request, source: 'bad' }, current), /Invalid/);
  assert.throws(() => control.start(request, { ...current, sources: [`tab:${randomUUID()}`] }), /one call/);
  assert.equal(control.start(request, current), true);
  assert.throws(() => control.start({ ...request, source: source() }, current), /one call/);
  control.stop(source()); assert.equal(control.command()!.stopping, false);
  control.stop(request.source); assert.equal(control.command()!.stopping, true);
  control.ended(source(), 'late'); assert.equal(control.state!.ended, false);
  control.notice(request.source, 'quiet'); control.notice(request.source, 'duplicate');
  assert.equal(control.state!.notice, 'quiet');
  now += 3501; assert.equal(control.lost(), true); assert.equal(control.available(), false);
  control.ended(request.source, 'closed'); assert.equal(control.command(), null);
  now += 1500; assert.equal(control.wantsList(), false);
});

test('app roles and mic-first ties match the call source; imported speech stays unlabelled', () => {
  const mic = `mic:${randomUUID()}`, remote = source();
  const roles = rolesFor([{ source: mic, startMs: 0, endMs: 9000 }, { source: remote, startMs: 3000, endMs: 6000 }]);
  assert.equal(roles.roleOf(remote, 3000, 4000), 'them');
  assert.equal(roles.roleOf(mic, 0, 1000), undefined);
  assert.equal(roles.roleOf(mic, 4000, 5000), 'me');
  assert.equal(roles.roleOf('import', 4000, 5000), undefined);
  assert.ok(compareSegments({ source: mic, startMs: 0, id: 'a' }, { source: remote, startMs: 0, id: 'b' }) < 0);
});

test('loopback app capture: endpoints, PCM, Them labels, notices, Stop and end protocol', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'hearalong-app-audio-'));
  const server = await startServer({ directory, port: 0, quick: null, heavy: null, recognizer: {
    async transcribe() { return { text: 'Fictional call words.', backend: 'test', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' }; }, close() {},
  } });
  try {
    const cookie = (await fetch(`${server.url}/mini.html`)).headers.get('set-cookie')!.split(';')[0];
    const request = (path: string, options: RequestInit = {}) => fetch(`${server.url}${path}`, { ...options, headers: { Cookie: cookie, Origin: server.url, 'X-Page': 'page', 'Content-Type': 'application/json', ...options.headers } });
    const post = (path: string, value: unknown) => request(path, { method: 'POST', body: JSON.stringify(value) });
    const meeting = await (await post('/api/meetings', {})).json();
    const mic = `mic:${randomUUID()}`, recordingId = randomUUID(), remote = source();
    const clockStart = Date.now() - 5000;
    const pcm = (id: string, sequence: number) => request(`/api/meetings/${meeting.id}/pcm`, { method: 'POST', body: Buffer.alloc(16000 * 4), headers: { 'X-Audio-Source': id, 'X-Sequence': String(sequence), 'X-Sample-Rate': '16000', 'X-Start-Ms': String(sequence * 1000), 'X-Clock-Start': String(clockStart), 'X-Recording': recordingId } });
    assert.equal((await pcm(mic, 0)).status, 201);
    assert.equal((await post('/api/live/apps', { available: true, apps: [app] })).status, 200);
    assert.equal((await post('/api/live/apps', { available: true, apps: [{ id: '../bad', name: 'bad' }] })).status, 400);
    assert.deepEqual((await (await request('/api/live/apps')).json()).apps, [app]);
    const value = { app, meetingId: meeting.id, recordingId, source: remote, pageId: 'page', clockStart };
    // The app has stopped playing before its capture began: the recording goes on, and the mini view and the hare say what is missing.
    const note = async () => (await (await request('/api/live/window')).json()).recording.note;
    assert.equal(await note(), null);
    assert.equal((await post('/api/live/app-capture', { ...value, app: { id: 'fictional.silent', name: 'Fictional silent' }, source: source() })).status, 400);
    assert.equal(await note(), 'call-ended'); assert.match(JSON.stringify((await (await request('/api/live')).json()).recording), /Recording the microphone only\. That app is no longer playing sound\./);
    assert.equal((await (await post('/api/live/app-capture', { ...value, recordingId: randomUUID() })).json()).accepted, false);
    assert.equal((await (await post('/api/live/app-capture', value)).json()).accepted, true); assert.equal(await note(), null, 'the call is there now');
    assert.equal((await post('/api/live/app-capture', { ...value, source: source() })).status, 400);
    assert.equal((await fetch(`${server.url}/api/live/capture`)).status, 403);
    assert.equal((await request('/api/live/capture', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    const capture = await (await request('/api/live/capture')).json();
    assert.equal(capture.appList, true); assert.equal(capture.appCapture.source, remote);
    const window = await (await request('/api/live/window')).json();
    assert.deepEqual(Object.keys(window).sort(), ['canWriteNotes', 'meeting', 'meetingId', 'recording', 'saving', 'session', 'show', 'unsaved', 'work', 'writing'], 'no capture command: only the capturing process asks for those');
    assert.equal((await pcm(`tab:${randomUUID()}`, 0)).status, 409);
    assert.equal((await pcm(remote, 0)).status, 201);
    const live = (await (await request('/api/live')).json()).recording;
    assert.deepEqual(live.drafts.map((s: { source: string; speaker: string }) => [s.source, s.speaker]), [[mic, 'Me'], [remote, 'Them']]);
    await post('/api/live/app-capture/notice', { source: remote, message: 'No sound from Fictional Meet yet.' });
    assert.equal((await (await request('/api/live/app-capture')).json()).state.notice, 'No sound from Fictional Meet yet.');
    const ended = await post(`/api/meetings/${meeting.id}/pcm/end`, { source: remote, lastSequence: 0, stopping: false, message: 'Fictional Meet closed; the microphone keeps recording.' });
    assert.equal(ended.status, 200);
    assert.equal((await (await request('/api/live/app-capture')).json()).state.ended, true);
    const remaining = (await (await request('/api/live')).json()).recording;
    assert.deepEqual(remaining.drafts.map((s: { source: string }) => s.source), [mic]);
    assert.equal(remaining.notices[0].text, 'Fictional Meet closed; the microphone keeps recording.');
    assert.equal((await pcm(remote, 1)).status, 409, 'an ended app must not be reopened by a late upload');
    assert.equal(server.store!.openRecordings().filter(s => s.source === remote).length, 0);
    assert.equal((await pcm(mic, 1)).status, 201);
    await post('/api/live/stop', { sources: [mic] });
    assert.equal((await post(`/api/meetings/${meeting.id}/pcm/end`, { source: mic, lastSequence: 1, stopping: true })).status, 200);
    assert.equal((await (await request('/api/live')).json()).recording, null);
    assert.equal((await (await post('/api/live/app-capture', { ...value, source: source() })).json()).accepted, false);
  } finally { await server.close(); await rm(directory, { recursive: true, force: true }); }
});

async function appFixture(withAppFrame = true) {
  const directory = await mkdtemp(join(tmpdir(), 'hearalong-app-lifetime-'));
  let now = 1_800_000_000_000;
  const server = await startServer({ directory, port: 0, clock: () => now, quick: null, heavy: null, recognizer: {
    async transcribe() { return { text: 'Fictional words.', backend: 'test', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' }; }, close() {},
  } });
  const cookie = (await fetch(`${server.url}/mini.html`)).headers.get('set-cookie')!.split(';')[0];
  const request = (path: string, options: RequestInit = {}) => fetch(`${server.url}${path}`, { ...options, headers: { Cookie: cookie, Origin: server.url, 'X-Page': 'page', 'Content-Type': 'application/json', ...options.headers } });
  const post = (path: string, value: unknown) => request(path, { method: 'POST', body: JSON.stringify(value) });
  const meeting = await (await post('/api/meetings', {})).json();
  const mic = `mic:${randomUUID()}`, source = `app:${randomUUID()}`, recordingId = randomUUID();
  const pcm = (id: string, n: number) => request(`/api/meetings/${meeting.id}/pcm`, { method: 'POST', body: Buffer.alloc(64000), headers: { 'X-Audio-Source': id, 'X-Sequence': String(n), 'X-Sample-Rate': '16000', 'X-Start-Ms': String(n * 1000), 'X-Clock-Start': String(now), 'X-Recording': recordingId } });
  assert.equal((await pcm(mic, 0)).status, 201);
  await post('/api/live/apps', { available: true, apps: [app] });
  assert.equal((await (await post('/api/live/app-capture', { app, meetingId: meeting.id, source, recordingId, pageId: 'page', clockStart: now })).json()).accepted, true);
  if (withAppFrame) assert.equal((await pcm(source, 0)).status, 201);
  return { server, meeting, source, mic, pcm, post, request, cookie, recordingId,
    advance(ms: number) { now += ms; },
    endedAt: () => (server.store.db.prepare('SELECT recordingEndedAt FROM meetings WHERE id=?').get(meeting.id) as { recordingEndedAt: number | null }).recordingEndedAt,
    state: async () => (await (await request('/api/live/app-capture')).json()).state,
    end: (id: string) => post(`/api/meetings/${meeting.id}/pcm/end`, { source: id, lastSequence: 0, stopping: true }),
    async close() { await server.close(); await rm(directory, { recursive: true, force: true }); },
  };
}

test('capture heartbeat owns liveness; window polls cannot keep a dead capture alive', async () => {
  const f = await appFixture();
  try {
    await f.request('/api/live/capture');
    for (let i = 0; i < 6; i++) { f.advance(500); await f.request('/api/live/window'); }
    assert.equal((await f.state()).ended, false);
    await f.request('/api/live/capture');
    f.advance(3000); await f.request('/api/live/window');
    assert.equal((await f.state()).ended, false, 'capture heartbeat extended the lease');
    f.advance(501); await f.request('/api/live/window');
    const state = await f.state();
    assert.equal(state.ended, true);
    assert.equal(state.message, "Fictional Meet capture stopped because HearAlong's audio capture stopped; the microphone keeps recording.");
    assert.equal(f.server.store.openRecordings().some(r => r.source === f.mic), true);
    assert.equal((await f.pcm(f.source, 1)).status, 409);
  } finally { await f.close(); }
});

test('capture poll stops stale capture when the microphone ends', async () => {
  const f = await appFixture();
  try {
    await f.end(f.mic);
    const capture = await (await f.request('/api/live/capture')).json();
    assert.equal(capture.appCapture.source, f.source);
    assert.equal(capture.appCapture.stopping, true);
  } finally { await f.close(); }
});

test('goodbye permanently ends app admission; a late frame cannot reopen an abandoned meeting', async () => {
  const f = await appFixture();
  try {
    const now = async () => (await (await f.request('/api/live/window')).json()).recording;
    assert.deepEqual((await now()).call, app, 'the call of the recording now, for Continue');
    assert.equal((await f.post('/api/bye?page=page', {})).status, 204);
    assert.equal(await now(), null, 'left: not a recording for another minute');
    const endedAt = f.endedAt();
    assert.notEqual(endedAt, null);
    assert.equal((await f.pcm(f.source, 1)).status, 409);
    // The capture program then says that its last part-second was not saved: refused on purpose, so nothing is missing.
    assert.equal((await f.post(`/api/meetings/${f.meeting.id}/pcm/end`, { source: f.source, lastSequence: null, stopping: false, unsaved: true, message: 'Fictional refusal' })).status, 200);
    assert.equal((await (await f.request('/api/live/window')).json()).unsaved, false, 'left, as the user chose');
    assert.equal(f.endedAt(), endedAt);
    assert.equal(f.server.store.openRecordings().length, 0);
    assert.equal(f.server.capture.sourceEnded(f.source), true);
    assert.equal((await f.state()).ended, true);
    assert.throws(() => f.server.store.claimRecording(f.meeting.id, f.source, 'page'), /ended|abandoned/i);
    assert.equal(f.endedAt(), endedAt);
  } finally { await f.close(); }
});

test('call sound that could not be saved is told, unless its page was left', async () => {
  const f = await appFixture();
  try {
    assert.equal((await f.post(`/api/meetings/${f.meeting.id}/pcm/end`, { source: f.source, lastSequence: null, stopping: false, unsaved: true, message: 'Fictional failure' })).status, 200);
    assert.equal((await (await f.request('/api/live/window')).json()).unsaved, true);
  } finally { await f.close(); }
});

test('a call whose first sound is still on its way when the microphone has ended is being saved, not over', async () => {
  const f = await appFixture(false);
  try {
    const now = async () => { const { recording, saving, unsaved } = await (await f.request('/api/live/window')).json(); return { recording: Boolean(recording), saving, unsaved }; };
    assert.deepEqual(await now(), { recording: true, saving: false, unsaved: false });
    // The Mac has slept: nothing for over a minute, and nobody asked to stop. The capture program is back first, then the sound.
    f.advance(61_000); await f.request('/api/live/capture'); assert.deepEqual(await now(), { recording: false, saving: false, unsaved: false }, 'not taken for a Stop');
    assert.equal((await f.pcm(f.mic, 1)).status, 201); assert.deepEqual(await now(), { recording: true, saving: false, unsaved: false });
    await f.post('/api/live/stop', { sources: [f.mic] });
    assert.equal((await f.post(`/api/meetings/${f.meeting.id}/pcm/end`, { source: f.mic, lastSequence: 1, stopping: true })).status, 200);
    assert.deepEqual(await now(), { recording: false, saving: true, unsaved: false });
    assert.equal((await f.post(`/api/meetings/${f.meeting.id}/pcm/end`, { source: f.source, lastSequence: null, stopping: true, unsaved: true })).status, 200);
    assert.deepEqual(await now(), { recording: false, saving: false, unsaved: true });
  } finally { await f.close(); }
});

test('durable admission survives the ten-minute in-memory source sweep', async () => {
  const f = await appFixture();
  try {
    await f.end(f.source); await f.end(f.mic);
    const endedAt = f.endedAt();
    f.advance(10 * 60_000 + 1); await f.server.capture.sweep();
    assert.equal(f.server.capture.sourceEnded(f.source), false, 'the regression must exercise a forgotten source');
    assert.equal((await f.pcm(f.source, 1)).status, 409);
    assert.equal(f.server.store.openRecordings().length, 0);
    assert.equal(f.endedAt(), endedAt);
  } finally { await f.close(); }
});

test('accepted PCM is liveness even while helper window polling is stale', async () => {
  const f = await appFixture();
  try {
    f.advance(3501); assert.equal((await f.pcm(f.source, 1)).status, 201);
    assert.equal((await f.state()).ended, false);
    assert.equal((await f.pcm(f.source, 2)).status, 201);
  } finally { await f.close(); }
});

test('an empty loss seal yields to a concurrent capture poll before committing end', async () => {
  const f = await appFixture(false);
  const endIfInactive = f.server.capture.endIfInactive.bind(f.server.capture);
  let lostAtEntry = false, macrotaskRan = false, macrotaskBeforeReturn = false;
  f.server.capture.endIfInactive = async (meetingId, source, inactive) => {
    lostAtEntry = inactive();
    setImmediate(() => { macrotaskRan = true; });
    const ended = await endIfInactive(meetingId, source, inactive);
    macrotaskBeforeReturn = macrotaskRan;
    return ended;
  };
  try {
    // Warm both connections before advancing the fake clock: both requests below are already queued I/O.
    const warm = await Promise.all([f.request('/api/live/capture'), f.request('/api/live/capture')]);
    await Promise.all(warm.map(response => response.json()));
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(f.server.store.heldFrames(f.meeting.id, f.source).length, 0);
    f.advance(3501);
    const [state] = await Promise.all([f.state(), f.request('/api/live/capture')]);
    assert.equal(lostAtEntry, true, 'exercise an actual loss decision, not a fresh poll before entry');
    assert.equal(macrotaskBeforeReturn, true, 'even an empty seal must yield beyond microtasks');
    assert.equal(state.ended, false);
    assert.equal(f.server.store.recordingSourceOpen(f.meeting.id, f.source, 'page'), true);
    assert.equal((await f.pcm(f.source, 0)).status, 201);
  } finally { await f.close(); }
});

test('PCM headers arriving during a seal cancel loss before their body or queued admission finishes', async () => {
  const f = await appFixture();
  let release!: () => void, entered!: () => void, headersSeen!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sealing = new Promise<void>(resolve => { entered = resolve; });
  const admittedHeaders = new Promise<void>(resolve => { headersSeen = resolve; });
  const seal = f.server.store.sealWindow.bind(f.server.store);
  f.server.store.sealWindow = async (...args) => { entered(); await gate; return seal(...args); };
  // Header admission checks ownership without claiming durable activity before PCM validation.
  const sourceOpen = f.server.store.recordingSourceOpen.bind(f.server.store);
  f.server.store.recordingSourceOpen = (...args) => {
    const open = sourceOpen(...args);
    if (open && args[1] === f.source) headersSeen();
    return open;
  };
  const upload = httpRequest(`${f.server.url}/api/meetings/${f.meeting.id}/pcm`, { method: 'POST', headers: {
    Cookie: f.cookie, Origin: f.server.url, 'X-Page': 'page', 'X-Audio-Source': f.source,
    'X-Sequence': '1', 'X-Sample-Rate': '16000', 'X-Start-Ms': '1000', 'X-Recording': f.recordingId, 'Content-Length': '64000',
  } });
  const response = new Promise<number>((resolve, reject) => { upload.on('error', reject); upload.on('response', res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); }); });
  try {
    f.advance(3501);
    const pending = f.state(); await sealing;
    upload.flushHeaders(); await admittedHeaders;
    // Hold the PCM body until loss handling has completed. Only its validated headers prove life here.
    release(); const state = await pending;
    upload.end(Buffer.alloc(64000));
    assert.equal(await response, 201);
    assert.equal(state.ended, false);
    assert.equal(f.server.store.recordingSourceOpen(f.meeting.id, f.source, 'page'), true);
  } finally { release(); upload.destroy(); await response.catch(() => {}); await f.close(); }
});

test('a heartbeat during a slow loss seal cancels disconnect and keeps subsequent PCM admissible', async () => {
  const f = await appFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const sealing = new Promise<void>(resolve => { entered = resolve; });
  const seal = f.server.store.sealWindow.bind(f.server.store);
  f.server.store.sealWindow = async (...args) => { entered(); await gate; return seal(...args); };
  try {
    f.advance(3501);
    const pending = f.state(); await sealing;
    await f.request('/api/live/capture'); release();
    assert.equal((await pending).ended, false);
    assert.equal((await f.pcm(f.source, 1)).status, 201);
    assert.equal(f.server.store.openRecordings().filter(r => r.source === f.source).length, 1);
    assert.equal((await (await f.request('/api/live')).json()).recording.notices.some((n: { text: string }) => /disconnected/.test(n.text)), false);
  } finally { release(); await f.close(); }
});
