// The page's side of the desktop hare: its Settings section, and what the hare may ask of the page (window.hareAct), with the shell's
// answers stood in for. Fictional meeting; headless disposable Chromium with its own fake microphone; loopback only.
import './check-env.ts';
import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright-core';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startServer } from '../src/server.ts';
import { dashboardSetup } from '../test/helpers/dashboard-setup.ts';
import { testBrowser } from './test-browser.ts';

const out = resolve(process.argv[2] ?? 'artifacts/hare-page');
await mkdir(out, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), 'hare-page-'));
const standIn = join(directory, 'model-stand-in'); await writeFile(standIn, 'Not a model. The recognizer below is scripted.'); process.env.MEETING_MODEL_PATH = standIn;
const recognizer = { async transcribe() { return { text: 'Fictional words.', backend: 'scripted', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' as const }; }, close() {} };
const app = await startServer({ directory, port: 0, setup: await dashboardSetup(directory, true), recognizer, drafts: null, quick: null, heavy: null, board: null });
const browser = await chromium.launch({ executablePath: testBrowser(), headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
type Hearalong = { asked: object[]; starts: number; choices: Record<string, boolean> };
const errors: string[] = []; let failed = 0;
const pass = (name: string) => console.log('PASS', name);
async function step(name: string, work: () => Promise<void>) { try { await work(); pass(name); } catch (error) { failed++; console.log('FAIL', name, (error as Error).message); } }
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } }); context.setDefaultTimeout(15_000);
  const open = async (hare: boolean) => {
    const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
    if (hare) await page.addInitScript(() => {
      const shell = { asked: [] as object[], starts: 0, wait: 0, choices: { shown: true, keep: true, size: 4 } as Record<string, boolean | number> }; (window as unknown as { shell: object }).shell = shell;
      (window as unknown as { hearalong: object }).hearalong = { desktop: true, activate() {}, microphoneStatus: async () => 'granted', allowMicrophone: async () => true, openMicrophoneSettings: async () => {},
        recordingStarts: () => { shell.starts++; }, hare: async (change?: Record<string, boolean | number>) => { if (change) { shell.asked.push(change); Object.assign(shell.choices, change); } const reply = { ...shell.choices }; await new Promise(done => setTimeout(done, shell.wait)); return reply; } };
    });
    await page.goto(app.url); await page.locator('#open-system').waitFor(); return page;
  };
  const act = (page: Page, message: object) => page.evaluate(m => (window as unknown as { hareAct(m: object): Promise<{ meeting?: string; problem?: string }> }).hareAct(m), message);
  const shell = (page: Page) => page.evaluate(() => (window as unknown as { shell: Hearalong }).shell);
  const page = await open(true);
  /** The engine has the first sound of the recording now: what the hare calls recording. */
  const recorded = async (id: string) => { const end = Date.now() + 10_000; for (;;) { const w = await (await page.request.get(`${app.url}/api/live/window`)).json(); if (w.recording && !w.recording.stopping && w.meetingId === id) return; assert.ok(Date.now() < end, 'the engine records'); await page.waitForTimeout(100); } };

  await step('Settings: the section is the hare\'s, with its three switches and its size as saved', async () => {
    await act(page, { do: 'show', what: 'settings' });
    await page.locator('#hare-shown').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#settings .settings-nav [aria-current="page"]').textContent(), 'Desktop hare');
    assert.equal(await page.locator('#mini-heading').textContent(), 'Desktop hare');
    assert.deepEqual(await page.locator('[data-section="mini"] input[type="checkbox"]').evaluateAll(all => all.map(b => [(b as HTMLInputElement).id, (b as HTMLInputElement).checked])), [['hare-shown', true], ['hare-keep', true], ['mini-by-itself', false]]);
    await page.locator('#settings').screenshot({ path: join(out, 'settings.png') });
    const rows = await page.locator('.settings-section[data-section="mini"] label').evaluateAll(all => all.map(l => { const r = l.getBoundingClientRect(), words = document.createRange(); words.selectNodeContents(l.querySelector('span') ?? l); return [Math.round(words.getBoundingClientRect().left), Math.round(r.top), Math.round(r.bottom)]; }));
    assert.equal(rows.length, 4); assert.equal(new Set(rows.map(r => r[0])).size, 1, `all words start on one line: ${JSON.stringify(rows)}`); for (let i = 1; i < rows.length; i++) assert.ok(rows[i][1] >= rows[i - 1][2], 'one below the other');
    const size = page.locator('#hare-size'); assert.equal(await size.inputValue(), '4'); assert.ok((await size.boundingBox())!.height >= 44);
    const slow = (wait: number) => page.evaluate(ms => { (window as unknown as { shell: { wait: number } }).shell.wait = ms; }, wait); await slow(400); // every step is sent, also while the last is on its way
    await size.focus(); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft');
    await page.waitForTimeout(600); assert.equal(await size.inputValue(), '3');
    // Settings opened again, and moved before its first answer is there: the older answer changes nothing.
    await page.locator('#close-settings').click(); await act(page, { do: 'show', what: 'settings' }); await size.focus(); await page.waitForTimeout(150); await page.keyboard.press('ArrowLeft'); await page.waitForTimeout(300); assert.equal(await size.inputValue(), '2');
    await page.waitForTimeout(300); await page.keyboard.press('ArrowRight'); await page.waitForTimeout(450); assert.equal(await size.inputValue(), '3'); await slow(0);
    await page.evaluate(() => { const s = (window as unknown as { shell: { choices: Record<string, number> } }).shell; s.choices.size = 1; }); // the hare's word about an earlier size, just before the next choice
    await page.locator('#hare-keep').click(); await page.waitForFunction(() => !(document.getElementById('hare-keep') as HTMLInputElement).dataset.running); await page.evaluate(() => { (window as unknown as { shell: { choices: Record<string, boolean> } }).shell.choices.keep = true; }); // and about an earlier Keep
    await page.locator('#hare-shown').click();
    await page.waitForFunction(() => (window as unknown as { shell: Hearalong }).shell.asked.length === 7);
    assert.deepEqual((await shell(page)).asked, [{ size: 5 }, { size: 4 }, { size: 3 }, { size: 2 }, { size: 3 }, { keep: false }, { shown: false }]); assert.equal(await page.locator('#hare-shown').isChecked(), false);
    await page.waitForFunction(() => (document.getElementById('hare-size') as HTMLInputElement).disabled); assert.equal(await size.inputValue(), '3'); assert.equal(await page.locator('#hare-keep').isChecked(), false); await page.locator('#settings').screenshot({ path: join(out, 'settings-hidden.png') }); // nothing to see while it is hidden
    await page.locator('#close-settings').click();
  });
  let first = '';
  await step('a recording asked for by the hare is a new meeting, in no project', async () => {
    // The meeting shown is in a project; the hare's recording is still in none.
    const own = (await (await page.request.post(`${app.url}/api/meetings`, { data: { title: 'In a project' }, headers: { Origin: app.url } })).json()).id;
    assert.ok((await page.request.post(`${app.url}/api/projects`, { data: { name: 'Example project', repoPath: null, fromMeetingId: own }, headers: { Origin: app.url } })).ok());
    await page.evaluate(id => localStorage.setItem('meeting-id', id), own); await page.reload(); await page.waitForFunction(() => /In a project/.test(document.getElementById('meeting-title')!.textContent!) && /Example project/.test(document.body.textContent!));
    const began = await act(page, { do: 'record' }); assert.equal(began.problem, undefined); first = began.meeting!; assert.notEqual(first, own);
    await page.locator('#mini-view').waitFor({ state: 'visible' }); assert.equal((await shell(page)).starts, 1, 'the shell hears of it at once'); await recorded(first);
    assert.equal((await act(page, { do: 'record' })).meeting, first, 'asked twice, still one recording');
    assert.equal((await (await page.request.get(`${app.url}/api/meetings/${first}`)).json()).project, null);
    await page.locator('#stop').click(); await page.locator('#start').waitFor({ state: 'visible' });
  });
  await step('Continue goes on with the meeting asked for, whichever is shown; a meeting that is gone is said', async () => {
    const second = (await act(page, { do: 'record' })).meeting!; assert.notEqual(second, first); await recorded(second);
    // Continue at once, while the page still saves the recording before.
    const [, again] = await Promise.all([page.locator('#stop').click(), page.waitForFunction(() => document.getElementById('mini-view')!.hidden).then(() => act(page, { do: 'record', meeting: first }))]);
    assert.deepEqual(again, { meeting: first }); await recorded(first); // a refusal shows its reason
    await page.locator('#stop').click(); await page.locator('#start').waitFor({ state: 'visible' });
    assert.match((await act(page, { do: 'record', meeting: crypto.randomUUID() })).problem!, /no longer there/);
    await act(page, { do: 'show', what: 'notes', meeting: second }); await page.locator('#notes-panel').waitFor({ state: 'visible' });
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('meeting-id') ?? 'null') ?? localStorage.getItem('meeting-id')).catch(() => page.evaluate(() => localStorage.getItem('meeting-id'))), second, 'its notes are shown');
  });
  await step('a recording begins before the page has its meeting\'s first answer: it is not taken for one that failed', async () => {
    let letGo = () => {}; const held = new Promise<void>(done => { letGo = done; }); await page.route('**/segments*', async route => { await held; await route.continue().catch(() => {}); });
    const began = await act(page, { do: 'record' }); assert.equal(began.problem, undefined); await recorded(began.meeting!);
    assert.equal(await page.locator('#mini-view').isVisible(), true);
    letGo(); await page.unroute('**/segments*'); await page.locator('#stop').click(); await page.locator('#start').waitFor({ state: 'visible' });
  });
  await step('asked too long ago, or while a file is being imported: no recording begins', async () => {
    assert.match((await act(page, { do: 'record', until: Date.now() - 1 })).problem!, /too long ago/);
    let letGo = () => {}; const held = new Promise<void>(done => { letGo = done; }); await page.route('**/upload', async route => { await held; await route.abort(); });
    await page.locator('#replay-file').setInputFiles({ name: 'fictional.wav', mimeType: 'audio/wav', buffer: Buffer.alloc(64) });
    const asked = page.waitForRequest('**/upload'); await page.evaluate(() => document.getElementById('replay')!.click()); await asked;
    assert.match((await act(page, { do: 'record' })).problem!, /import or replay/); assert.match((await page.locator('#log .error').first().textContent())!, /import or replay/, 'also in Activity, where the hare\'s Open leads'); const over = page.waitForEvent('requestfailed'); letGo(); await over; await page.unroute('**/upload');
    assert.equal((await (await page.request.get(`${app.url}/api/live/window`)).json()).recording, null);
  });
  await step('the microphone is allowed only after the hare has given up: no recording begins, and it is let go', async () => {
    await page.evaluate(() => { const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); Object.assign(window, { real }); navigator.mediaDevices.getUserMedia = async wanted => { const stream = await real(wanted); await new Promise(done => setTimeout(done, 1500)); Object.assign(window, { late: stream }); return stream; }; });
    assert.match((await act(page, { do: 'record', until: Date.now() + 700 })).problem!, /over a minute/);
    assert.deepEqual(await page.evaluate(() => (window as unknown as { late: MediaStream }).late.getTracks().map(t => t.readyState)), ['ended']);
    assert.equal((await (await page.request.get(`${app.url}/api/live/window`)).json()).recording, null);
    await page.evaluate(() => { navigator.mediaDevices.getUserMedia = (window as unknown as { real: typeof navigator.mediaDevices.getUserMedia }).real; });
  });
  await step('sound that could not be saved is told to the engine, so the hare does not say "Saved"', async () => {
    const id = (await act(page, { do: 'record' })).meeting!; await recorded(id);
    const window_ = async () => (await (await page.request.get(`${app.url}/api/live/window`)).json()); assert.equal((await window_()).unsaved, false);
    await page.route('**/pcm', route => route.fulfill({ status: 409, contentType: 'application/json', body: '{"error":"Fictional refusal"}' }));
    const end = Date.now() + 15_000; while ((await window_()).recording) { assert.ok(Date.now() < end, 'the recording ends'); await page.waitForTimeout(150); }
    assert.equal((await window_()).unsaved, true); await page.unroute('**/pcm'); await page.locator('#start').waitFor({ state: 'visible' });
    await act(page, { do: 'show', what: 'activity', meeting: id }); await page.locator('#log').waitFor({ state: 'visible' }); assert.match((await page.locator('#log .error').first().textContent())!, /could not be saved/); await page.locator('#settings').screenshot({ path: join(out, 'activity.png') }); await page.locator('#close-settings').click();
  });
  await step('a recording that cannot start says so', async () => {
    await page.evaluate(() => { navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Permission denied', 'NotAllowedError'); }; });
    assert.ok((await act(page, { do: 'record' })).problem);
    await act(page, { do: 'failed', problem: 'Fictional reason' }); assert.match((await page.locator('#log .error').first().textContent())!, /Fictional reason/, 'what only the shell knows is in Activity too');
  });
  await step('without a hare the section stays the mini window\'s', async () => {
    const plain = await open(false); await act(plain, { do: 'show', what: 'settings' }); await plain.locator('#mini-by-itself').waitFor({ state: 'visible' });
    assert.equal(await plain.locator('#mini-heading').textContent(), 'Mini window'); assert.equal(await plain.locator('#hare-shown').isVisible(), false); await plain.close();
  });
  await step('no page errors', async () => assert.deepEqual(errors, []));
} finally { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }); }
console.log(failed ? `${failed} failed` : 'hare page: ALL OK'); process.exitCode = failed ? 1 : 0;
