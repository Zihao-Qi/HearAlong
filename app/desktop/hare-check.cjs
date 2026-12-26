'use strict';
// Local macOS check, never CI: the real desktop hare, shell, engine and page together, with fictional data and fake audio. It shows
// the hare, and HearAlong's window for a moment at the end. node desktop/hare-check.cjs
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, readlinkSync, readFileSync, rmSync, existsSync } = require('node:fs');
const { createServer, connect } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { locations } = require('./locations.cjs');
const { hareBinary, spawnHare } = require('./hare.cjs');
const electron = require('electron');
const scope = mkdtempSync(join(tmpdir(), 'hac-')), pids = new Set();
const started = Date.now(), passed = text => console.log(`PASS ${text} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(fn, label, ms = 15000) {
  let last; for (const end = Date.now() + ms; Date.now() < end; await delay(80)) { try { last = await fn(); if (last) return last; } catch (error) { last = error.message; } }
  throw new Error(`Timed out: ${label} (${JSON.stringify(last)})`);
}
/** The windows of a program that are on the screen, big enough to be one: their place and size. */
function windows(pid) {
  const text = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import('CoreGraphics'); ObjC.import('Foundation');
    JSON.stringify(ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0))).filter(w => w.kCGWindowOwnerPID === ${pid}).map(w => w.kCGWindowBounds))`], { encoding: 'utf8' });
  return JSON.parse(text).filter(b => b.Width > 200 && b.Height > 150);
}
let finished = false; process.on('exit', () => { if (!finished) { console.log('STOP it ended before its last step'); process.exitCode = 1; } });
(async () => {
  const free = createServer(); await new Promise(done => free.listen(0, '127.0.0.1', done)); const PORT = String(free.address().port); await new Promise(done => free.close(done));
  const binary = await hareBinary({ root: join(__dirname, '..') }, console.log); assert.ok(binary, 'the hare compiles');
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'ELECTRON_RUN_AS_NODE']) delete process.env[key];
  mkdirSync(join(scope, 'home'));
  Object.assign(process.env, { HOME: join(scope, 'home'), MEETING_DATA_DIR: join(scope, 'meetings'), PORT, HEARALONG_NODE: process.execPath, MEETING_CLOUD: '0', MEETING_IDLE_EXIT_S: '4',
    HEARALONG_DESKTOP_TEST: '1', HEARALONG_DESKTOP_TEST_HIDE_DOCK: '1', HEARALONG_DESKTOP_TEST_SETUP: '0', HEARALONG_DESKTOP_TEST_NOTES: '1', HEARALONG_DESKTOP_TEST_HARE: binary, HEARALONG_HARE_TEST: '1',
    HEARALONG_DESKTOP_TEST_CAPTURE: join(__dirname, 'fixture-capture.cjs'), HEARALONG_DESKTOP_TEST_CAPTURE_EVENTS: join(scope, 'capture-events.jsonl'),
    HF_HOME: join(scope, 'hf'), XDG_CACHE_HOME: join(scope, 'cache'), XDG_CONFIG_HOME: join(scope, 'config') });
  const config = { ...locations(process.env), hareOpens: ['--command', JSON.stringify([electron, __dirname])] };
  /** Beside HearAlong's own line to the hare: presses what the mouse would, and looks. */
  const say = message => new Promise((resolve, reject) => {
    const socket = connect(config.hareSocket); let text = ''; socket.setTimeout(2000, () => socket.destroy(new Error('The hare does not answer.')));
    socket.on('error', reject); socket.on('close', () => reject(new Error('The hare has gone.'))); socket.on('data', part => { text += part; if (text.includes('\n')) { socket.destroy(); resolve(JSON.parse(text).look); } }); socket.write(JSON.stringify({ ...message, look: true }) + '\n');
  });
  const see = (label, want, ms) => until(async () => { const l = await say({}); return want(l) ? l : null; }, `${label}`, ms).catch(async error => { throw new Error(`${error.message}; the hare: ${JSON.stringify(await say({}).catch(e => e.message))}`); });
  const has = (l, ...words) => words.every(w => l.box.some(b => b.includes(w)));
  const press = async title => { await delay(520); await say({ press: title }); };
  const shell = () => { const pid = Number(readlinkSync(join(config.userData, 'SingletonLock')).split('-').at(-1)); if (!alive(pid)) return null; pids.add(pid); return pid; };
  let cookie = '';
  const engine = async (path, body) => {
    if (!cookie) cookie = (await fetch(config.origin + '/', { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
    const reply = await fetch(config.origin + path, { method: body ? 'POST' : 'GET', headers: { Cookie: cookie, Origin: config.origin, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    if (reply.status === 403) { cookie = ''; throw new Error('new engine'); } return reply.json();
  };
  try {
    mkdirSync(config.userData, { recursive: true }); mkdirSync(join(scope, 'meetings/logs'), { recursive: true });
    const hares = () => execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n').filter(l => l.includes('hearalong-hare --socket ' + config.hareSocket)).map(l => Number(l.trim().split(' ')[0]));
    spawnHare(binary, config, 'an older one', console.log);
    await see('asleep alone', l => l.pose === 'asleep' && !l.connected); const [older] = hares(); assert.ok(older); await say({ drag: -400 }); passed('the hare sleeps alone, HearAlong closed');

    await say({ point: true }); await see('Start', l => has(l, 'Start', 'In person')); const pressed = Date.now(); await press('Start'); await say({ point: false });
    await see('getting ready', l => has(l, 'Getting ready')); const marks = [], mark = name => marks.push(`${name} ${((Date.now() - pressed - 520) / 1000).toFixed(1)} s`);
    await see('HearAlong is there', l => l.connected); mark('shell'); await until(() => engine('/api/status'), 'the engine answers'); mark('engine');
    await see('recording', l => ['quiet', 'talking'].includes(l.pose) && has(l, 'Recording', 'Stop'), 25000); mark('recording'); passed(`Start opens HearAlong and records; after the press: ${marks.join(', ')}`);
    const pid = shell(); assert.deepEqual(windows(pid), [], 'no window of HearAlong is shown');
    const first = await until(async () => { const w = await engine('/api/live/window'); return w.recording && w; }, 'the engine records');
    assert.equal((await engine(`/api/meetings/${first.meetingId}`)).project, null); passed('recorded with no window on the screen, in no project');
    await see('the hare is there', l => l.connected && !has(l, 'Getting ready')); assert.equal(hares().length, 1); assert.notEqual(hares()[0], older); passed('a hare of this version took the older one\'s place');

    await say({ click: true }); const mini = await until(() => windows(pid)[0], 'the transcript opens'), at = await say({});
    assert.ok(Math.abs(mini.X + mini.Width / 2 - (at.hare[0] + at.hare[2] / 2)) < 20 && mini.Y > 200, `the transcript is above the hare: ${JSON.stringify(mini)}`);
    await say({ click: true }); await until(() => !windows(pid).length, 'the transcript closes'); passed('a click opens the transcript above the hare, and closes it');
    await say({ point: true }); await see('Stop is there', l => has(l, 'Stop')); await press('Stop'); await say({ point: false });
    const saved = await see('saved', l => l.pose === 'stopped' && has(l, 'Saved', 'Continue', 'Write notes'), 12000); passed(`Stop saves: ${saved.box[0]}`);
    await press('Continue'); await see('recording again', l => ['quiet', 'talking'].includes(l.pose), 12000);
    assert.equal((await until(async () => { const w = await engine('/api/live/window'); return w.recording && w; }, 'recording again')).meetingId, first.meetingId); passed('Continue goes on with the same meeting');
    const [crashed] = hares(); process.kill(crashed, 'SIGKILL'); await see('a new hare shows the recording', l => ['quiet', 'talking'].includes(l.pose), 8000); assert.equal(hares().length, 1); assert.notEqual(hares()[0], crashed); passed('a hare that is gone comes back, and the recording went on');
    // Stopped elsewhere this time, as the transcript's own Stop does: HearAlong's window stays unseen.
    await delay(2500); await engine('/api/live/stop', { session: (await engine('/api/live/window')).session }); const seen = []; await see('saved again', l => { seen.push(...windows(pid)); return has(l, 'Saved', 'Write notes'); }, 12000); assert.deepEqual(seen, [], 'no window comes up'); await see('saved again', l => has(l, 'Saved', 'Write notes'), 12000);
    await press('Write notes'); await see('writing notes', l => l.pose === 'notes'); await see('ready', l => l.pose === 'ready', 20000); passed('the notes are written once the last words are in');
    await until(() => !alive(pid), 'HearAlong closes by itself', 25000); assert.equal((await say({})).pose, 'ready'); passed('HearAlong has closed by itself; the hare still holds the notes up');

    await say({ click: true }); const again = await until(shell, 'HearAlong opens again'); await until(() => windows(again)[0]?.Width >= 640, 'its window shows'); await see('asleep once opened', l => l.pose === 'asleep'); passed('a click opens the notes in HearAlong\'s window');
    await say({ menu: 'Hide the hare' }); await see('hidden', l => l.tray && l.pose === 'gone'); assert.equal(JSON.parse(readFileSync(config.hareSettings, 'utf8')).shown, false);
    await say({ menu: 'Quit HearAlong' }); await until(() => !alive(again), 'HearAlong quits', 15000); await until(async () => !(await say({}).catch(() => null)), 'the hare quits too'); passed('Quit HearAlong takes the hare along');

    const open = spawn(electron, [__dirname], { env: process.env, stdio: 'ignore' }); pids.add(open.pid);
    const back = await see('opened by hand, the hare comes back', l => l.connected, 15000); assert.ok(back.tray, 'still hidden, as chosen'); assert.ok(windows(open.pid).length); passed('opened by hand: its window, and the hare where it was left');
    process.kill(open.pid, 'SIGTERM'); await until(() => !alive(open.pid), 'the end'); await until(async () => !(await say({}).catch(() => null)), 'no hare is left');
    const brief = spawn(electron, [__dirname], { env: process.env, stdio: 'ignore' }); pids.add(brief.pid); cookie = '';
    await until(() => engine('/api/status'), 'the engine answers'); process.kill(brief.pid, 'SIGTERM'); await until(() => !alive(brief.pid), 'quits at once', 20000); await delay(300); assert.deepEqual(hares(), []); passed('Quit right after opening leaves no hare behind');
    console.log('hare and HearAlong: ALL OK');
  } catch (error) {
    console.log(`STOP ${error.stack}`); process.exitCode = 1;
    if (existsSync(config.log)) console.log(readFileSync(config.log, 'utf8').split('\n').slice(-25).join('\n'));
  } finally {
    finished = true;
    await say({ menu: 'Quit HearAlong' }).catch(() => {}); await delay(1500);
    try { for (const line of execFileSync('/bin/ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).split('\n')) if (line.includes(scope)) pids.add(Number(line.trim().split(' ')[0])); } catch { /* None. */ }
    try { shell(); } catch { /* Closed. */ }
    for (const pid of pids) if (pid !== process.pid && alive(pid)) process.kill(pid, 'SIGTERM');
    await delay(1000); for (const pid of pids) if (pid !== process.pid && alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(scope, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
})();
