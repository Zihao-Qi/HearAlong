// Checks the page in a browser when the local server stops (it explains npm start, then comes back by itself), and the desktop
// app's call chooser with a stand-in for the shell. No model is called.
// Usage: node --experimental-strip-types scripts/app-check.ts
import './check-env.ts';
import { testBrowser } from './test-browser.ts';
import { chromium } from 'playwright-core';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/server.ts';
import { dashboardSetup } from '../test/helpers/dashboard-setup.ts';

const results: string[] = [];
const check = (name: string, ok: boolean, detail = '') => { results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); };
const directory = await mkdtemp(join(tmpdir(), 'meeting-app-'));
let port = 0;
const setup = await dashboardSetup(directory, true);
let app = await startServer({ directory, port, setup, quick: null, heavy: null, recognizer: null, drafts: null });
port = Number(new URL(app.url).port);
const profile = await mkdtemp(join(tmpdir(), 'meeting-app-profile-'));
const context = await chromium.launchPersistentContext(profile, { executablePath: testBrowser(), headless: true, viewport: { width: 1280, height: 860 } });
try {
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(app.url);
  // Installation caches the Starting page; activation claims this tab. Both must finish before the server stops.
  // Keep the predicate synchronous: waitForFunction treats an async predicate's Promise as truthy, even if it resolves false.
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === 'activated', null, { timeout: 15_000 });
  check('the service worker is active', true);
  check('the Wide/Compact switch is gone', await page.locator('#layout-switch').count() === 0);

  // The server stops: the offline page asks for npm start and launches nothing.
  const externalRequests: string[] = [];
  page.on('request', request => { if (!request.url().startsWith(app.url)) externalRequests.push(request.url()); });
  await app.close();
  await page.goto(`http://127.0.0.1:${port}/`).catch(() => {});
  await page.getByText('HearAlong server is not running', { exact: true }).waitFor({ timeout: 20_000 });
  check('offline page explains npm start', await page.locator('#detail').innerText() === 'Start it with npm start from the app folder, then try again.');
  check('offline page keeps its styling without the server', await page.locator('main').evaluate(e => getComputedStyle(e).maxWidth) === '440px');
  check('only the offline page is cached, no app shell', await page.evaluate(async () => {
    const names = await caches.keys(), paths = await Promise.all(names.map(async name => (await (await caches.open(name)).keys()).map(r => new URL(r.url).pathname)));
    return paths.flat().sort().join() === ['/icons/icon-192.png', '/starting.css', '/starting.html', '/starting.js'].join();
  }));
  app = await startServer({ directory, port, setup, quick: null, heavy: null, recognizer: null, drafts: null });
  await page.locator('#meeting-button').waitFor({ timeout: 15_000 });
  check('the page comes back by itself when the server is started', true);
  check('no update line after a plain restart', await page.locator('#update-bar').isHidden());
  // A second stop: the offline page still answers, and a navigation reaches the server again once it runs.
  await app.close();
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.getByText('HearAlong server is not running', { exact: true }).waitFor();
  app = await startServer({ directory, port, setup, quick: null, heavy: null, recognizer: null, drafts: null });
  await page.locator('#meeting-button').waitFor();
  check('a second stop and start behaves the same', true);
  const desktop = await context.newPage();
  desktop.on('pageerror', e => errors.push(e.message));
  await desktop.addInitScript(() => {
    Object.defineProperty(window, 'hearalong', { value: { desktop: true, microphoneStatus: async () => 'granted' } });
    const register = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    navigator.serviceWorker.register = (...args) => { document.documentElement.dataset.registered = 'yes'; return register(...args); };
  });
  for (const path of ['/setup', '/']) {
    await desktop.goto(app.url + path);
    await desktop.locator(path === '/' ? '#meeting-button' : '#setup-rows [data-setup-row]').first().waitFor();
    check(`the desktop app's ${path} page registers no service worker`, await desktop.evaluate(() => !document.documentElement.dataset.registered));
  }
  await desktop.evaluate(async () => {
    const meeting = await (await fetch('/api/meetings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Fictional desktop focus' }) })).json();
    localStorage.setItem('meeting-id', meeting.id);
  });
  await desktop.reload();
  await desktop.route('**/api/live/apps', route => route.fulfill({ json: { available: true, apps: [
    { id: 'fictional.call.one', name: 'Fictional Call One' }, { id: 'fictional.call.two', name: 'Fictional Call Two' },
  ] } }));
  await desktop.locator('#start').click(); await desktop.locator('#start-online').click();
  check('desktop call chooser keeps the Chrome tab hidden', await desktop.locator('#call-tab').isHidden());
  await desktop.waitForFunction(() => document.activeElement === document.querySelector('#call-apps button'));
  check('desktop call chooser focuses the first visible menu item, not Back', await desktop.evaluate(() => document.activeElement === [...document.querySelectorAll<HTMLButtonElement>('#start-menu [role="menuitem"]')].find(item => !item.hidden && item.offsetParent)));
  await desktop.keyboard.press('Escape'); await desktop.close();
  check('no external launch requests', externalRequests.length === 0, externalRequests.join(' | '));
  check('no page errors', errors.length === 0, errors.join(' | '));
} catch (error) {
  check('the run finished', false, (error as Error).message.split('\n')[0]);
} finally {
  await context.close();
  await app.close();
  await rm(directory, { recursive: true, force: true });
  await rm(profile, { recursive: true, force: true });
}
console.log(results.join('\n'));
console.log(`${results.filter(r => r.startsWith('PASS')).length}/${results.length} passed`);
if (results.some(r => r.startsWith('FAIL'))) process.exitCode = 1;
