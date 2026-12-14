// Fictional meetings only; headless disposable Chromium and loopback-only requests; no model.
// "Delete this meeting…": the menu item, the confirmation that names the meeting, Keep it, and after deleting the
// next older meeting in the same list opens, even when a status refresh lands during the deletion; Escape waits for it.
// At the desktop size and a phone-width window.
import './check-env.ts';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startServer } from '../src/server.ts';
import { dashboardSetup } from '../test/helpers/dashboard-setup.ts';
import { testBrowser } from './test-browser.ts';

const out = resolve(process.argv[2] ?? 'artifacts/delete-meeting');
await mkdir(out, { recursive: true });
const passed: string[] = [], failures: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); passed.push(name); console.log(`PASS ${name}`); } catch (error) { failures.push(`${name}: ${(error as Error).message}`); console.error(`FAIL ${failures.at(-1)}`); }
}
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  browser = await chromium.launch({ executablePath: testBrowser(), headless: true });
  for (const [label, viewport] of [['1280', { width: 1280, height: 820 }], ['390', { width: 390, height: 844 }]] as const) {
    const directory = await mkdtemp(join(tmpdir(), 'delete-meeting-'));
    const app = await startServer({ directory, port: 0, setup: await dashboardSetup(directory, true), recognizer: null, drafts: null, quick: null, heavy: null,
      notes: null, actions: null, board: null, plans: null });
    try {
      const make = async (title: string) => { const m = app.store.createMeeting(title); await new Promise(r => setTimeout(r, 15)); return m; };
      const oldest = await make('Fictional garden plan');
      const older = await make('Fictional lab check-in'), target = await make('Fictional budget review');
      const newest = await make('Fictional reading group');
      const piece = await app.store.addPcm(newest.id, 'mic:fiction', 0, 0, 16000, Buffer.alloc(64000));
      app.store.completeChunk(piece.id, { text: 'Chapter four is next.', words: [], backend: 'scripted', computeMs: 1, decodeMs: 1, audioSeconds: 2, processRssBytes: 0, timestampKind: 'none' });
      for (const [i, text] of ['The van is booked for Tuesday.', 'Poster drafts are due next week.'].entries()) {
        const c = await app.store.addPcm(target.id, 'mic:fiction', i, i * 60000, 16000, Buffer.alloc(64000));
        app.store.completeChunk(c.id, { text, words: [], backend: 'scripted', computeMs: 1, decodeMs: 1, audioSeconds: 2, processRssBytes: 0, timestampKind: 'none' });
      }
      const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
      await context.addInitScript(id => localStorage.setItem('meeting-id', id), target.id);
      const page = await context.newPage(); page.setDefaultTimeout(8000);
      const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
      await page.goto(app.url);
      await page.locator('#meeting-title', { hasText: 'Fictional budget review' }).waitFor();

      await check(`${label}: the menu ends with "Delete this meeting…", available when not recording`, async () => {
        await page.locator('#meeting-button').click();
        const item = page.locator('#delete-meeting');
        await item.waitFor();
        assert.equal(await item.isDisabled(), false);
        assert.equal(await page.locator('#delete-meeting-note').isHidden(), true);
        const last = await page.locator('#meeting-menu [role^="menuitem"]:not([hidden])').last().getAttribute('id');
        assert.equal(last, 'delete-meeting');
        assert.ok((await item.boundingBox())!.height >= 44);
        await page.screenshot({ path: join(out, `${label}-menu.png`) });
      });

      await check(`${label}: the confirmation names the meeting and what it holds, with Keep it focused`, async () => {
        await page.locator('#delete-meeting').click();
        const dialog = page.locator('#delete-dialog');
        await dialog.waitFor();
        assert.equal(await page.locator('#delete-meeting-name').textContent(), 'Fictional budget review');
        await page.locator('#delete-meeting-facts', { hasText: 'min' }).waitFor();
        assert.match((await page.locator('#delete-meeting-facts').textContent())!, /^Today · \d+ min$/);
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'delete-keep');
        const box = (await dialog.boundingBox())!;
        assert.ok(box.x >= 0 && box.x + box.width <= viewport.width, 'the dialog fits the window');
        for (const id of ['delete-keep', 'delete-go', 'close-delete-dialog']) assert.ok((await page.locator(`#${id}`).boundingBox())!.height >= 44, `${id} is 44 px`);
        await page.screenshot({ path: join(out, `${label}-dialog.png`) });
      });

      await check(`${label}: Keep it closes the dialog and changes nothing`, async () => {
        await page.locator('#delete-keep').click();
        await page.locator('#delete-dialog').waitFor({ state: 'hidden' });
        assert.equal(app.store.meetings().length, 4);
        assert.equal(await page.locator('#meeting-title').textContent(), 'Fictional budget review');
      });

      await check(`${label}: Delete meeting removes it and opens the next older meeting`, async () => {
        await page.locator('#meeting-button').click();
        await page.locator('#delete-meeting').click();
        await page.locator('#delete-go').click();
        await page.locator('#delete-dialog').waitFor({ state: 'hidden' });
        await page.locator('#meeting-title', { hasText: 'Fictional lab check-in' }).waitFor();
        assert.deepEqual(app.store.meetings().map(m => m.id).includes(target.id), false);
        assert.equal(await page.evaluate(() => localStorage.getItem('meeting-id')), older.id);
        await page.locator('#meeting-button').click();
        assert.equal(await page.locator('#meeting-list', { hasText: 'Fictional budget review' }).count(), 0, 'the list no longer has it');
        await page.keyboard.press('Escape');
        await page.screenshot({ path: join(out, `${label}-after.png`) });
      });

      await check(`${label}: a status refresh during the deletion keeps the next older meeting; Escape waits`, async () => {
        // The server deletes at once; its answer is held 6 s, so the page's 5 s status refresh sees the meeting gone first.
        await page.route('**/api/meetings/*', async route => {
          if (route.request().method() !== 'DELETE') return route.fallback();
          const response = await route.fetch();
          await new Promise(r => setTimeout(r, 6000));
          await route.fulfill({ response });
        });
        await page.locator('#meeting-button').click();
        await page.locator('#delete-meeting').click();
        await page.locator('#delete-go:not([disabled])').waitFor();
        await page.locator('#delete-go').click();
        await page.keyboard.press('Escape');
        assert.equal(await page.locator('#delete-dialog').isVisible(), true, 'the dialog stays while deleting');
        assert.equal(await page.locator('#delete-keep').isDisabled(), true);
        await page.locator('#delete-dialog').waitFor({ state: 'hidden', timeout: 15000 });
        await page.locator('#meeting-title', { hasText: 'Fictional garden plan' }).waitFor();
        assert.equal(app.store.meetings().some(m => m.id === older.id), false);
        assert.equal(await page.evaluate(() => localStorage.getItem('meeting-id')), oldest.id, 'not the newest meeting');
        assert.equal(await page.evaluate(() => document.activeElement?.id), 'meeting-button', 'focus returns to the meeting button');
        await page.unroute('**/api/meetings/*');
      });

      await check(`${label}: after the last meeting goes, nothing of it stays shown`, async () => {
        const remove = async (title: string) => {
          await page.locator('#meeting-title', { hasText: title }).waitFor();
          await page.locator('#meeting-button').click();
          await page.locator('#delete-meeting').click();
          await page.locator('#delete-go:not([disabled])').waitFor();
          await page.locator('#delete-go').click();
          await page.locator('#delete-dialog').waitFor({ state: 'hidden' });
        };
        await remove('Fictional garden plan');
        // The last meeting is in a project and has transcription pieces listed in Settings.
        const made = await page.evaluate(async id => (await fetch('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Fictional book club', fromMeetingId: id }) })).status, newest.id);
        assert.equal(made, 201);
        await page.locator('#tab-project:not([hidden])').waitFor({ state: 'attached' });
        await page.waitForFunction(() => document.querySelectorAll('#jobs .job').length > 0);
        await remove('Fictional reading group');
        assert.equal(app.store.meetings().length, 0);
        await page.waitForFunction(() => !document.querySelector('#jobs .job'));
        assert.equal(await page.locator('#tab-project').isHidden(), true, 'no project tab');
        assert.match((await page.locator('#open-meeting').textContent())!, /Add materials|Materials/);
        assert.equal(await page.locator('#material-scope').isHidden(), true);
        await page.waitForFunction(() => document.activeElement?.id === 'meeting-button', undefined, { timeout: 5000 });
        await page.screenshot({ path: join(out, `${label}-empty.png`) });
      });

      await check(`${label}: no page errors`, async () => { assert.deepEqual(errors, []); });
      await context.close();
    } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
  }
} finally { await browser?.close(); }
console.log(`${passed.length} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
