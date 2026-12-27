// The desktop hare (launcher/hare-main.swift) against a stand-in for HearAlong: every state, box and way out, over the real
// connection. It shows the hare for about half a minute; the mouse is not touched. node --experimental-strip-types scripts/hare-check.ts
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '..'), folder = mkdtempSync(join(tmpdir(), 'hare-'));
const binary = join(folder, 'hearalong-hare'), socket = join(folder, 'hare.sock'), settings = join(folder, 'hare.json'), launched = join(folder, 'launched');
type Look = { pose: string; box: string[]; hare: number[]; boxFrame: number[]; visible: boolean; fading: boolean; tray: boolean; screens: number[][] };
type Message = Record<string, unknown>;
let hare: ChildProcess | undefined, passed = 0;
const ok = (name: string) => { passed++; console.log('ok  ', name); };

/** HearAlong's end of the line. */
class App {
  heard: Message[] = []; greeting: Message = {}; private rest = ''; private socket: Socket;
  constructor(socket: Socket) {
    this.socket = socket;
    socket.on('data', part => { this.rest += part; const lines = this.rest.split('\n'); this.rest = lines.pop()!; for (const line of lines) this.heard.push(JSON.parse(line)); });
    socket.on('error', () => {});
  }
  static async open() {
    const end = Date.now() + 5000;
    for (;;) {
      const s = await new Promise<Socket | null>(done => { const c = connect(socket, () => done(c)); c.once('error', () => done(null)); });
      if (s) { const app = new App(s); app.say({ hello: '9.9.9' }); app.greeting = await app.next(m => 'version' in m); return app; }
      if (Date.now() > end) throw new Error('The hare does not answer.');
      await wait(40);
    }
  }
  say(message: Message) { this.socket.write(JSON.stringify(message) + '\n'); }
  async next(want: (m: Message) => boolean, ms = 3000) {
    const end = Date.now() + ms;
    for (;;) {
      const at = this.heard.findIndex(want); if (at >= 0) return this.heard.splice(at, 1)[0];
      if (Date.now() > end) throw new Error(`Nothing heard; so far: ${JSON.stringify(this.heard)}`);
      await wait(15);
    }
  }
  async look() { this.say({ look: true }); const l = (await this.next(m => 'look' in m)).look as Look; assert.equal(l.fading, false, 'a moving hare leaves a ghost'); return l; }
  async see(name: string, want: (l: Look) => boolean, ms = 2500) {
    const end = Date.now() + ms; let l: Look;
    do { l = await this.look(); if (want(l)) { ok(name); return l; } await wait(40); } while (Date.now() < end);
    assert.fail(`${name}: ${JSON.stringify(l)}`);
  }
  close() { this.socket.destroy(); }
}
/** A binary built before (HEARALONG_HARE_BINARY) saves the compile. */
const built = process.env.HEARALONG_HARE_BINARY;
const start = () => spawn(built ?? binary, ['--socket', socket, '--settings', settings, '--version', '9.9.9', '--command', JSON.stringify(['/usr/bin/touch', launched])], { env: { PATH: process.env.PATH, HOME: folder, HEARALONG_HARE_TEST: '1' }, stdio: 'inherit' });
const gone = (child: ChildProcess, ms = 4000) => Promise.race([child.exitCode !== null ? Promise.resolve(true) : new Promise<boolean>(r => child.once('exit', () => r(true))), wait(ms).then(() => false)]);
const has = (l: Look, ...words: string[]) => words.every(w => l.box.some(b => b.includes(w)));

try {
  if (!built) execFileSync('/usr/bin/swiftc', ['-parse-as-library', '-O', '-target', 'arm64-apple-macosx26.0', '-module-cache-path', join(tmpdir(), 'hare-modules'), '-o', binary, ...['HareDrawing', 'HareView', 'HareBox', 'HareLink', 'hare-main'].map(f => join(root, `launcher/${f}.swift`))], { stdio: ['ignore', 'inherit', 'inherit'] });
  hare = start(); let app = await App.open();
  await app.see('asleep, no box', l => l.pose === 'asleep' && l.visible && !l.box.length);
  const second = start(); assert.equal(await gone(second), true); assert.equal(second.exitCode, 0); ok('a second hare leaves at once');
  app.say({ point: true }); const one = await app.see('pointing opens Start and lifts an ear', l => has(l, 'Start', 'In person') && ['peek', 'perk'].includes(l.pose)); app.say({ point: false }); await app.see('leaving closes it', l => l.pose === 'asleep' && !l.box.length);
  app.say({ point: true }); await app.see('the next time the other ear', l => ['peek', 'perk'].includes(l.pose) && l.pose !== one.pose); assert.ok(one.boxFrame[1] >= one.hare[1] + 101); ok('the box is above the ears');
  app.say({ press: 'Start' }); app.say({ press: 'Start' }); await app.next(m => m.do === 'start'); await wait(100); assert.equal(app.heard.filter(m => m.do === 'start').length, 0); ok('a double click starts once');
  app.say({ state: { mode: 'preparing' } }); await app.see('getting ready', l => has(l, 'Getting ready'));
  const since = Date.now() - 754_000, rec = { mode: 'rec', since }; app.say({ point: false }); app.say({ state: rec }); await app.see('recording, both ears up, the clock right', l => l.pose === 'quiet' && has(l, 'Recording', 'Stop') && l.box.some(b => /^12:3[4-9]$/.test(b)));
  await app.see('its box leaves by itself', l => !l.box.length, 4000);
  app.say({ state: { ...rec, talking: true } }); await app.see('it writes', l => l.pose === 'talking' && !l.box.length);
  app.say({ state: { ...rec, quiet: true, note: 'Check the microphone. Quiet for 1 min.', warn: true } }); await app.see('a quiet microphone is said', l => l.pose === 'nosound' && has(l, 'Check the microphone'));
  app.say({ state: { ...rec, talking: true } }); await app.see('and over', l => l.pose === 'talking' && !l.box.length); app.say({ state: { ...rec, talking: true, note: 'Check the call. Now the microphone only.', warn: true } }); await app.see('a call that ended is said while someone talks', l => l.pose === 'talking' && has(l, 'Now the microphone only'));
  app.say({ state: { ...rec, talking: true } }); app.say({ click: true }); assert.equal((await app.next(m => m.do === 'transcript')).open, true); app.say({ click: true }); assert.equal((await app.next(m => m.do === 'transcript')).open, false); ok('a click opens and closes the transcript');
  app.say({ point: true }); await app.see('pointing offers Stop', l => has(l, 'Stop')); app.say({ press: 'Stop' }); await app.next(m => m.do === 'stop'); app.say({ point: false });
  app.say({ state: { mode: 'stopping' } }); await app.see('saving', l => has(l, 'Saving'));
  app.say({ state: { mode: 'stopped', seconds: 754, notes: true, meeting: 'm1' } }); await app.see('saved', l => l.pose === 'stopped' && has(l, 'Saved · 12:34', 'Continue', 'Write notes'));
  await wait(520); app.say({ press: 'Continue' }); assert.equal((await app.next(m => m.do === 'resume')).meeting, 'm1'); ok('continue names the meeting'); await wait(520); app.say({ press: 'Write notes' }); assert.equal((await app.next(m => m.do === 'notes')).meeting, 'm1'); ok('write notes names it too');
  app.say({ state: { mode: 'notes', note: 'Writing notes…', meeting: 'm1' } }); await app.see('writing notes', l => l.pose === 'notes' && has(l, 'Writing notes')); app.say({ state: { mode: 'ready', meeting: 'm1' } }); await app.see('the page is held up', l => l.pose === 'ready');
  app.close(); await wait(200); assert.ok(!existsSync(launched)); app = await App.open(); await app.see('ready stays when HearAlong closes', l => l.pose === 'ready');
  app.say({ click: true }); assert.deepEqual(await app.next(m => m.do === 'open'), { do: 'open', what: 'notes', meeting: 'm1' }); app.say({ heard: true }); await app.see('opened, it sleeps', l => l.pose === 'asleep');
  app.say({ drag: -300 }); await app.next(m => 'settings' in m); const saved = JSON.parse(readFileSync(settings, 'utf8')); assert.equal(saved.right, 380); ok('dragged along the edge, and remembered'); await app.see('a drag is no click', l => !l.box.length);
  const { screens } = await app.look(), on = (l: Look, [x, y, w]: number[]) => l.hare[1] === y && l.hare[0] + l.hare[2] / 2 >= x && l.hare[0] + l.hare[2] / 2 <= x + w;
  if (screens.length > 1) { for (const n of [1, 0]) { app.say({ carry: n }); await app.see(`carried straight to display ${n + 1}, and no click`, l => on(l, screens[n]) && !l.box.length); } app.say({ drag: 5000 }); app.say({ drag: -320 }); }
  else console.log('one display: carrying to another is not checked');
  app.say({ menu: 'Hide the hare' }); await app.see('hidden, it is in the menu bar', l => l.pose === 'gone' && l.tray); assert.deepEqual((await app.next(m => 'settings' in m && !(m.settings as { shown: boolean }).shown)).settings, { shown: false, keep: true, size: 3 });
  app.say({ set: { shown: true } }); await app.see('shown again from Settings', l => l.pose === 'asleep' && !l.tray && l.visible);
  // Another size from Settings: it stands on the same spot, its box above its ears; one it does not have changes nothing.
  const usual = await app.look(), foot = (l: Look) => [l.hare[0] + l.hare[2] / 2, l.hare[1]]; app.say({ point: true });
  for (const [size, width, ears] of [[5, 222, 144], [1, 108, 70], [3, 156, 101]]) {
    app.say({ set: { size } }); const l = await app.see(`size ${size}`, l => l.hare[2] === width && has(l, 'Start') && l.boxFrame[1] === l.hare[1] + ears + 6); assert.deepEqual(foot(l), foot(usual));
    assert.equal(JSON.parse(readFileSync(settings, 'utf8')).size, size); assert.equal(((await app.next(m => (m.settings as { size?: number })?.size === size)).settings as { size: number }).size, size);
  }
  app.say({ point: false }); app.say({ set: { size: 9 } }); assert.deepEqual((await app.see('a size it does not have', l => l.pose === 'asleep' && !l.box.length)).hare, usual.hare); assert.equal(JSON.parse(readFileSync(settings, 'utf8')).size, 3);
  // Small, at the side of the screen, then big: it stands further in, and is dragged from there.
  app.say({ set: { size: 1 } }); app.say({ drag: 5000 }); app.say({ set: { size: 5 } }); const side = await app.see('big at the side', l => l.hare[2] === 222); app.say({ drag: -100 }); const inward = await app.look(); assert.equal(foot(inward)[0], foot(side)[0] - 100); ok('dragged from where it stands');
  app.say({ set: { size: 3 } }); app.say({ drag: -320 });
  // A wish said while HearAlong is closing: it is opened again, and hears the wish then.
  app.say({ point: true }); await app.see('pointed at', l => has(l, 'Start')); await wait(520); app.say({ press: 'Start' }); app.say({ point: false }); await app.next(m => m.do === 'start'); app.close();
  await wait(1100); assert.ok(existsSync(launched)); rmSync(launched); app = await App.open(); assert.deepEqual(app.greeting.wants, { do: 'start' }); ok('a wish is not lost when HearAlong was just closing');
  // The same when HearAlong has already begun to get ready: it was closing, and nothing was recorded.
  app.say({ state: { mode: 'preparing' } }); await app.see('getting ready again', l => has(l, 'Getting ready')); app.close(); await wait(300); assert.ok(!existsSync(launched), 'opened once only: this HearAlong came for the wish itself');
  app = await App.open(); assert.equal(app.greeting.wants, null); await app.see('twice in vain: what to do', l => has(l, 'Open HearAlong to go on')); app.say({ state: { mode: 'idle' } }); await app.see('asleep', l => l.pose === 'asleep');
  app.say({ point: true }); await app.see('Start once more', l => has(l, 'Start')); await wait(520); app.say({ press: 'Start' }); app.say({ point: false }); await app.next(m => m.do === 'start'); app.say({ state: { mode: 'preparing' } }); await app.see('it gets ready', l => has(l, 'Getting ready')); app.close();
  await wait(1100); assert.ok(existsSync(launched)); rmSync(launched); app = await App.open(); assert.deepEqual(app.greeting.wants, { do: 'start' }); ok('nor when it closed while getting ready');
  app.say({ heard: true }); app.say({ state: { mode: 'idle' } }); await app.see('done with', l => l.pose === 'asleep' && !l.box.length);
  app.say({ click: true }); await app.see('a click opens the box too', l => has(l, 'Start')); await wait(520);
  // The list of calls: asked for while it shows, kept while the user goes to start the call's sound, and said to be over.
  app.say({ press: 'In person' }); await app.see('where the sound comes from', l => has(l, 'Microphone', 'Microphone + online call')); app.say({ press: 'Microphone + online call' });
  await app.see('an online call', l => has(l, 'Online call', 'Start')); await wait(520); app.say({ press: 'Start' }); await app.next(m => m.do === 'calls'); await app.see('looking', l => has(l, 'Looking for the call'));
  app.say({ calls: [] }); await app.see('none yet: what to do', l => has(l, 'Play sound in the call')); app.say({ point: true }); app.say({ point: false }); await wait(350); await app.see('it stays', l => has(l, 'Where is the call?'));
  app.say({ calls: [{ id: 'us.zoom.xos', name: 'Zoom' }] }); await app.see('the call shows', l => has(l, 'Zoom')); app.say({ press: 'Zoom' }); await app.next(m => m.do === 'nocalls');
  assert.deepEqual((await app.next(m => m.do === 'start')).app, { id: 'us.zoom.xos', name: 'Zoom' }); ok('a click on it starts with that call'); app.say({ heard: true });
  app.say({ state: { mode: 'problem', note: 'Open HearAlong to go on' } }); await app.see('something to do', l => has(l, 'Open HearAlong to go on', 'Open')); app.say({ state: { mode: 'idle' } }); await app.see('and over', l => l.pose === 'asleep' && !l.box.length);
  app.say({ state: { mode: 'work', note: 'Transcribing…', calm: true } }); await app.see('other work shows without a box', l => l.pose === 'notes' && !l.box.length); app.say({ state: { mode: 'idle' } });
  app.say({ state: { ...rec, since: Date.now(), calm: true } }); await app.see('HearAlong in front: no box by itself', l => l.pose === 'quiet' && !l.box.length); app.say({ state: { mode: 'idle' } });
  app.say({ click: true }); await app.see('the box by a click', l => has(l, 'Start')); app.say({ press: 'Online call' }); await app.see('the sources again', l => has(l, 'Microphone')); app.say({ press: 'Microphone' }); await app.see('in person again', l => has(l, 'In person'));
  // Back while HearAlong is only on its way: it hears that nothing is wanted, so its window stays unseen. Only that one time.
  app.say({ press: 'In person' }); await app.see('the sources once more', l => has(l, 'Microphone + online call')); app.say({ press: 'Microphone + online call' }); await app.see('online', l => has(l, 'Online call', 'Start'));
  await wait(520); app.say({ later: 0.3, press: 'Start' }); app.say({ later: 0.6, press: 'Back' }); app.close(); await wait(1000); assert.ok(existsSync(launched)); rmSync(launched);
  app = await App.open(); assert.deepEqual(app.greeting.wants, { do: 'nocalls' }); app.close(); app = await App.open(); assert.equal(app.greeting.wants, null); ok('Back before HearAlong is there: nothing is wanted');
  app.say({ click: true }); await app.see('the box for the last part', l => has(l, 'Online call')); app.say({ press: 'Online call' }); await app.see('sources', l => has(l, 'Microphone')); app.say({ press: 'Microphone' }); await app.see('in person for the last part', l => has(l, 'In person'));
  // With nobody on the line, Start opens HearAlong; a caller that says nothing hears nothing. The test hook works over the line, so
  // the press is asked for just before the line closes and falls due after it.
  await wait(520); app.say({ later: 0.3, press: 'Start' }); app.close(); await wait(700); assert.ok(existsSync(launched)); ok('Start with HearAlong closed opens it');
  app = await App.open(); app.say({ look: true }); assert.deepEqual((app.greeting.wants as Message)?.do, 'start'); ok('and says what is wanted'); await app.see('getting ready until then', l => has(l, 'Getting ready'));
  app.say({ state: { mode: 'idle' } }); await app.see('still getting ready', l => has(l, 'Getting ready')); app.say({ state: { mode: 'preparing' } }); app.say({ state: { ...rec, since: Date.now() } }); await app.see('and recording', l => has(l, 'Recording', '0:00') || has(l, 'Recording', '0:01'));
  // HearAlong comes and leaves without a word (it could not start): said, never waited for, and the wish is not kept for later.
  app.say({ state: { mode: 'idle' } }); await app.see('asleep again', l => l.pose === 'asleep'); app.say({ state: { mode: 'ready', meeting: 'm2' } }); await app.see('notes held up', l => l.pose === 'ready');
  app.close(); await wait(200); rmSync(launched, { force: true }); app = await App.open(); app.say({ state: { mode: 'ready', meeting: 'm2' } }); app.say({ later: 0.3, click: true }); app.close(); await wait(900); assert.ok(existsSync(launched));
  app = await App.open(); assert.deepEqual(app.greeting.wants, { do: 'open', what: 'notes', meeting: 'm2' }); app.close(); await wait(300); app = await App.open(); assert.equal(app.greeting.wants, null);
  await app.see('HearAlong left without a word: what to do', l => has(l, 'Open HearAlong to go on', 'Open')); app.say({ press: 'Open' }); assert.deepEqual(await app.next(m => m.do === 'open'), { do: 'open', what: 'window', meeting: 'm2' }); ok('and it still knows which meeting'); app.say({ heard: true });
  hare.kill('SIGTERM'); await gone(hare); writeFileSync(settings, JSON.stringify({ shown: true, keep: false, size: 9, right: 80, online: false }));
  hare = start(); app = await App.open(); assert.equal((app.greeting.settings as Message).size, 5); await app.see('not to stay: no sleeping hare', l => l.pose === 'gone'); app.say({ state: rec }); await app.see('but there while recording', l => l.pose === 'quiet' && l.visible); app.close(); assert.equal(await gone(hare), true); ok('and gone with HearAlong');
  writeFileSync(settings, '{}'); hare = start(); app = await App.open(); app.say({ quit: true }); assert.equal(await gone(hare), true); ok('Quit HearAlong takes the hare along');
  console.log(`hare: ALL OK (${passed})`);
} catch (error) { console.log(`hare: STOP ${(error as Error).stack}`); process.exitCode = 1; }
finally { if (hare && hare.exitCode === null) hare.kill('SIGKILL'); rmSync(folder, { recursive: true, force: true }); }
