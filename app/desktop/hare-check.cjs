'use strict';
// Local macOS check, never CI: the real desktop hare, shell, engine and page together, with fictional data and fake audio. It shows
// the hare, and HearAlong's window for a moment at the end. node desktop/hare-check.cjs [day | endings]: only one part, so the two can run beside
// each other.
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, readlinkSync, readFileSync, rmSync, existsSync } = require('node:fs');
const { createServer, connect } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { locations } = require('./locations.cjs');
const { hareBinary, spawnHare } = require('./hare.cjs');
const { chromium } = require('playwright-core');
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
const part = process.argv[2] ?? '';
let finished = false; process.on('exit', () => { if (!finished) { console.log('STOP it ended before its last step'); process.exitCode = 1; } });
(async () => {
  const freePort = async () => { const free = createServer(); await new Promise(done => free.listen(0, '127.0.0.1', done)); const { port } = free.address(); await new Promise(done => free.close(done)); return String(port); };
  const PORT = await freePort(), DEBUG = await freePort();
  const binary = await hareBinary({ root: join(__dirname, '..') }, console.log); assert.ok(binary, 'the hare compiles');
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'ELECTRON_RUN_AS_NODE']) delete process.env[key];
  mkdirSync(join(scope, 'home'));
  Object.assign(process.env, { HOME: join(scope, 'home'), MEETING_DATA_DIR: join(scope, 'meetings'), PORT, HEARALONG_NODE: process.execPath, MEETING_CLOUD: '0', MEETING_IDLE_EXIT_S: '4',
    HEARALONG_DESKTOP_TEST: '1', HEARALONG_DESKTOP_TEST_HIDE_DOCK: '1', HEARALONG_DESKTOP_TEST_SETUP: '0', HEARALONG_DESKTOP_TEST_NOTES: '1', HEARALONG_DESKTOP_TEST_HARE: binary, HEARALONG_HARE_TEST: '1',
    HEARALONG_DESKTOP_TEST_CAPTURE: join(__dirname, 'fixture-capture.cjs'), HEARALONG_DESKTOP_TEST_CAPTURE_EVENTS: join(scope, 'capture-events.jsonl'),
    HF_HOME: join(scope, 'hf'), XDG_CACHE_HOME: join(scope, 'cache'), XDG_CONFIG_HOME: join(scope, 'config') });
  process.env.HEARALONG_DESKTOP_TEST_HARE_OPENS = JSON.stringify([electron, `--remote-debugging-port=${DEBUG}`, __dirname]);
  const config = locations(process.env);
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
  /** One of HearAlong's pages, to use its own buttons. */
  const inPage = async (path, act) => {
    const browser = await until(() => chromium.connectOverCDP(`http://127.0.0.1:${DEBUG}`), 'the page answers');
    try { return await act(await until(() => browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes(path)), `the page ${path}`)); } finally { await browser.close(); }
  };
  const recording = () => until(async () => { const w = await engine('/api/live/window'); return w.recording && w; }, 'the engine records');
  const engine = async (path, body) => {
    if (!cookie) cookie = (await fetch(config.origin + '/', { redirect: 'manual' })).headers.get('set-cookie').split(';')[0];
    const reply = await fetch(config.origin + path, { method: body ? 'POST' : 'GET', headers: { Cookie: cookie, Origin: config.origin, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    if (reply.status === 403) { cookie = ''; throw new Error('new engine'); } return reply.json();
  };
  try {
    mkdirSync(config.userData, { recursive: true }); mkdirSync(join(scope, 'meetings/logs'), { recursive: true });
    if (part !== 'endings') {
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
    const setSize = size => inPage(`:${PORT}/`, page => page.evaluate(size => window.hearalong.hare({ size }), size));
    await setSize(5); await until(() => windows(pid)[0]?.Y === mini.Y - 43, 'the open transcript stays above a bigger hare'); await setSize(3); await until(() => windows(pid)[0]?.Y === mini.Y, 'and above the usual one');
    const pull = (what, ...to) => inPage('/mini.html', page => page.evaluate(([what, to]) => window[what](...to), [what, to])), foot = w => w && w.Y + w.Height;
    await pull('resizeTo', mini.Width, mini.Height + 40); await until(() => windows(pid)[0]?.Height === mini.Height + 40, 'the transcript is pulled longer'); await setSize(5); await until(() => foot(windows(pid)[0]) === foot(mini) - 43, 'a longer one goes above the ears too');
    await pull('moveTo', 300, 200); await until(() => windows(pid)[0]?.X === 300 && windows(pid)[0].Y === 200, 'the transcript is moved'); await setSize(3); await delay(500); assert.equal(windows(pid)[0].X, 300, 'and stays there');
    await say({ click: true }); await until(() => !windows(pid).length, 'closed'); await say({ click: true }); const kept = await until(() => windows(pid)[0], 'opened again'); assert.deepEqual([kept.X, kept.Y], [300, 200], 'where the user put it'); passed('another size of the hare: its transcript goes along, unless the user has moved it');
    await say({ click: true }); await until(() => !windows(pid).length, 'the transcript closes'); passed('a click opens the transcript above the hare, and closes it');
    await say({ point: true }); await see('Stop is there', l => has(l, 'Stop')); await press('Stop'); await say({ point: false });
    const saved = await see('saved', l => l.pose === 'stopped' && has(l, 'Saved', 'Continue', 'Write notes'), 12000); passed(`Stop saves: ${saved.box[0]}`);
    await press('Continue'); await see('recording again', l => ['quiet', 'talking'].includes(l.pose), 12000);
    assert.equal((await until(async () => { const w = await engine('/api/live/window'); return w.recording && w; }, 'recording again')).meetingId, first.meetingId); passed('Continue goes on with the same meeting');
    const saved_ = async () => (await engine(`/api/meetings/${first.meetingId}`)).audioEndMs ?? 0, growing = async label => { const from = await saved_(); await until(async () => await saved_() > from, label, 6000); };
    await growing('its sound is saved');
    const [crashed] = hares(); process.kill(crashed, 'SIGKILL'); await see('a new hare shows the recording', l => ['quiet', 'talking'].includes(l.pose), 8000); assert.equal(hares().length, 1); assert.notEqual(hares()[0], crashed); await growing('sound is still saved'); passed('a hare that is gone comes back, and the recording went on');
    // Stopped with the transcript's own button this time: HearAlong's window stays unseen.
    await delay(2500); await say({ click: true }); await until(() => windows(pid)[0], 'the transcript again');
    await inPage('/mini.html', async page => { await page.locator('.stop').click(); await page.getByRole('button', { name: 'Stop recording' }).click(); });
    const seen = []; await see('saved again', l => { seen.push(...windows(pid).filter(w => w.Width >= 640)); return has(l, 'Saved', 'Write notes'); }, 12000); assert.deepEqual(seen, [], 'HearAlong\'s window does not come up'); passed('the transcript\'s own Stop leaves HearAlong\'s window unseen'); await see('saved again', l => has(l, 'Saved', 'Write notes'), 12000);
    // Another meeting is the one last looked at: the notes' own must come back with them.
    const other_ = await engine('/api/meetings', {}); await inPage(`:${PORT}/`, page => page.evaluate(id => localStorage.setItem('meeting-id', id), other_.id));
    await press('Write notes'); await see('writing notes', l => l.pose === 'notes'); await see('ready', l => l.pose === 'ready', 20000); passed('the notes are written once the last words are in');
    await until(() => !alive(pid), 'HearAlong closes by itself', 25000); assert.equal((await say({})).pose, 'ready'); passed('HearAlong has closed by itself; the hare still holds the notes up');

    await say({ click: true }); const again = await until(shell, 'HearAlong opens again'); await until(() => windows(again)[0]?.Width >= 640, 'its window shows');
    await inPage(`:${PORT}/`, async page => { await page.locator('#notes-panel').waitFor({ state: 'visible', timeout: 10000 }); assert.equal(await page.evaluate(() => localStorage.getItem('meeting-id')), first.meetingId, 'of the meeting asked for'); }); await see('asleep once opened', l => l.pose === 'asleep'); passed('a click opens the notes in HearAlong\'s window');
    await inPage(`:${PORT}/`, async page => {
      await page.evaluate(() => window.hareAct({ do: 'show', what: 'settings' })); const size = page.locator('#hare-size'); await size.waitFor({ state: 'visible' }); assert.equal(await size.inputValue(), '3');
      await size.press('End'); await see('as big as it gets', l => l.hare[2] === 222); await size.press('Home'); await see('as small as it gets', l => l.hare[2] === 108);
      await size.press('ArrowRight'); await until(() => JSON.parse(readFileSync(config.hareSettings, 'utf8')).size === 2, 'the size is kept');
      await page.locator('#close-settings').click(); await size.evaluate(s => { s.value = '5'; }); await page.evaluate(() => window.hareAct({ do: 'show', what: 'settings' })); await until(async () => await size.inputValue() === '2', 'Settings shows it again'); await page.locator('#close-settings').click();
    }); passed('the size slider in Settings changes the hare at once, and is kept');
    await say({ menu: 'Hide the hare' }); await see('hidden', l => l.tray && l.pose === 'gone'); assert.equal(JSON.parse(readFileSync(config.hareSettings, 'utf8')).shown, false);
    await say({ menu: 'Quit HearAlong' }); await until(() => !alive(again), 'HearAlong quits', 15000); await until(async () => !(await say({}).catch(() => null)), 'the hare quits too'); passed('Quit HearAlong takes the hare along');

    const open = spawn(electron, [__dirname], { env: process.env, stdio: 'ignore' }); pids.add(open.pid);
    const back = await see('opened by hand, the hare comes back', l => l.connected, 15000); assert.ok(back.tray, 'still hidden, as chosen'); assert.ok(windows(open.pid).length); passed('opened by hand: its window, and the hare where it was left');
    process.kill(open.pid, 'SIGTERM'); await until(() => !alive(open.pid), 'the end'); await until(async () => !(await say({}).catch(() => null)), 'no hare is left');
    const brief = spawn(electron, [__dirname], { env: process.env, stdio: 'ignore' }); pids.add(brief.pid); cookie = '';
    await until(() => engine('/api/status'), 'the engine answers'); process.kill(brief.pid, 'SIGTERM'); await until(() => !alive(brief.pid), 'quits at once', 20000); await delay(300); assert.deepEqual(hares(), []); passed('Quit right after opening leaves no hare behind');
    }
    if (part !== 'day') {
    // HearAlong's port is taken: Start says so, and nothing records long after, when the user has put it right.
    rmSync(config.hareSettings, { force: true }); spawnHare(binary, config, 'an older one', console.log); await see('asleep alone again', l => l.pose === 'asleep');
    const other = createServer(socket => socket.destroy()); await new Promise(done => other.listen(Number(PORT), '127.0.0.1', done)); cookie = '';
    await say({ click: true }); await press('Start'); await see('the port is taken: said', l => has(l, 'Open HearAlong to go on'), 12000); const stuck = shell(); await until(() => windows(stuck).length, 'its window says what to do');
    await press('Open'); await delay(300); await say({ click: true }); await see('Start again', l => has(l, 'Start')); await press('Start'); await see('said again, at once', l => has(l, 'Open HearAlong to go on'), 2500);
    await new Promise(done => other.close(done)); await inPage('starting', page => page.locator('#retry').click());
    await until(() => engine('/api/status'), 'it starts now'); await delay(2500); assert.equal((await engine('/api/live/window')).recording, null); passed('a start that failed for a taken port never begins later');

    // Start in the moment HearAlong is ending by itself: the next HearAlong records.
    const ending = Number(execFileSync('/usr/bin/pgrep', ['-P', String(stuck), '-f', 'fixture-server'], { encoding: 'utf8' }).trim().split('\n')[0]);
    await say({ click: true }); await see('Start is there', l => has(l, 'Start')); await delay(520); process.kill(ending, 'SIGTERM'); await say({ press: 'Start' });
    await until(() => !alive(stuck), 'HearAlong ends', 20000); cookie = ''; await see('recording in the next one', l => ['quiet', 'talking'].includes(l.pose) && has(l, 'Stop'), 25000); await recording(); passed('Start while HearAlong is ending records in the next one');
    await press('Stop'); await see('saved at last', l => has(l, 'Saved'), 12000);
    // Nobody sees the box of a hidden hare: when sound is not saved, HearAlong's window comes, open where the reason is.
    await see('at rest', l => l.pose === 'asleep', 15000); await say({ menu: 'Hide the hare' }); await see('hidden', l => l.tray); await say({ menu: 'Start recording' }); await until(async () => (await engine('/api/live/window')).recording, 'the menu bar starts one', 25000);
    const unseen = await until(shell, 'its process'); assert.deepEqual(windows(unseen).filter(w => w.Width >= 640), [], 'recorded unseen');
    await inPage(`:${PORT}/`, async page => {
      await page.route('**/pcm', route => route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"Fictional refusal"}' }));
      await until(() => windows(unseen).some(w => w.Width >= 640), 'its window comes', 12000); await page.locator('#log .error').first().waitFor({ state: 'visible', timeout: 4000 }); assert.match(await page.locator('#log .error').first().textContent(), /could not be saved/);
    }); passed('a hidden hare: the window says what was not saved');
    // Not one second of sound is saved: Open leads to the reason, as it does when a running recording fails.
    await say({ menu: 'Show the hare' }); await see('shown again', l => !l.tray && l.pose === 'asleep', 15000);
    await inPage(`:${PORT}/`, async page => {
      await page.route('**/pcm', route => route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"Refused from the first second"}' }));
      await page.locator('#close-settings').click(); await page.locator('#log').waitFor({ state: 'hidden' });
      await say({ click: true }); await see('Start is there', l => has(l, 'Start')); await press('Start'); await see('it did not begin', l => has(l, 'Open HearAlong to go on'), 25000); await press('Open');
      await page.locator('#log').getByText('could not be confirmed within').first().waitFor({ state: 'visible', timeout: 4000 }); await page.locator('#log').getByText('Refused from the first second').first().waitFor({ state: 'visible', timeout: 4000 });
    }); passed('a recording whose first sound is refused: Open shows why');
    }
    console.log(`hare and HearAlong${part ? ` (${part})` : ''}: ALL OK`);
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
    process.exit(process.exitCode ?? 0); // whatever a step left open
  }
})();
