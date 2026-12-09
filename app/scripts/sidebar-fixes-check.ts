// Fictional meeting only; headless disposable Chromium and loopback-only requests; scripted model answers.
// The right pane's small bugs found in the 2026-12 sidebar review: errors shown on the card, no "nothing yet" before the board
// loads, drafts kept across Show filters, filters that follow a card's own request, a badge for failures, long words wrapping.
import './check-env.ts';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startServer } from '../src/server.ts';
import { Memory } from '../src/memory.ts';
import { dashboardSetup } from '../test/helpers/dashboard-setup.ts';
import { testBrowser } from './test-browser.ts';

const out = resolve(process.argv[2] ?? 'artifacts/sidebar-fixes');
await mkdir(out, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), 'sidebar-fixes-'));
const lines = [
  'Marta said she can label the new forest clips, but only in November.',
  'The paper says ninety percent recall across all sites, which sounds high to me.',
  'Let us just report it per site, one average hides the forest.',
  'The forest recorder was at twenty two kilohertz, right?',
  'The travel office needs our conference dates this week.',
];
const wanted: Record<string, object> = {
  'The paper says': { type: 'claim', text: 'The paper claims 90% recall across all sites.', confidence: 'high', materials: true, nonProject: false },
  'Let us just report': { type: 'decision', text: 'Report recall per site, not one average.', confidence: 'high', materials: false, nonProject: false },
  'The forest recorder': { type: 'question', text: 'Was the forest recorder set to 22 kHz?', confidence: 'high', materials: true, nonProject: false },
  'The travel office': { type: 'other', text: 'Send the conference dates to the travel office.', confidence: 'medium', materials: false, nonProject: true },
};
const board = async (message: string) => {
  const items = [];
  for (const line of message.split('\n')) {
    const m = line.match(/^(S\d+) \[[^\]]+\] NEW (.*)$/); if (!m) continue;
    const key = Object.keys(wanted).find(k => m[2].includes(k)); if (!key) continue;
    items.push({ ...wanted[key], cites: [m[1]], quote: m[2].replace(/^[^:]*: /, '').split(' ').slice(0, 10).join(' ') });
  }
  return { text: JSON.stringify({ items }), model: 'scripted', ms: 1, attempts: 1, usages: [], aborted: false, stopReason: 'stop' };
};
// Requests wait until the check releases them (no race with a fixed delay); "please fail" in the prompt fails.
let waiting: (() => void)[] = [], closing = false;
const release = () => { const now = waiting; waiting = []; now.forEach(r => r()); };
/** Releases the next request once it is waiting (the server may still be starting it). */
const releaseNext = async () => {
  for (let i = 0; !waiting.length; i++) { if (i > 400) throw new Error('no request reached the scripted model'); await new Promise(r => setTimeout(r, 20)); }
  release();
};
const actions = async ({ inputPath, signal }: { inputPath: string; signal: AbortSignal }) => {
  const { readFile } = await import('node:fs/promises');
  const input = await readFile(inputPath, 'utf8');
  if (!closing && !signal.aborted) await new Promise<void>(r => {
    const done = () => { const i = waiting.indexOf(done); if (i >= 0) waiting.splice(i, 1); r(); };
    waiting.push(done); signal.addEventListener('abort', done, { once: true });
  });
  if (input.includes('please fail')) throw new Error('Scripted failure.');
  return { text: 'Per site is clearer.\n\n<<<META\n{"sources":[],"assumptions":[],"openPoints":[]}\nMETA>>>', model: 'scripted', ms: 1500, tools: [], aborted: false, stopReason: 'stop',
    exitCode: 0, exitSignal: null, settled: true, toolEvents: 0, toolResults: [] };
};
const app = await startServer({ directory, port: 0, publicRoot: process.env.SIDEBAR_FIXES_PUBLIC_ROOT, setup: await dashboardSetup(directory, true), recognizer: null, drafts: null, quick: null, heavy: null, notes: null, board, actions });
const passed: string[] = [], failures: string[] = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); passed.push(name); console.log(`PASS ${name}`); } catch (error) { failures.push(`${name}: ${(error as Error).message}`); console.error(`FAIL ${failures.at(-1)}`); }
}
try {
  const meeting = app.store.createMeeting('Fictional detector check-in');
  for (const [i, text] of lines.entries()) {
    const c = await app.store.addPcm(meeting.id, 'mic:fiction', i, i * 60000, 16000, Buffer.alloc(64000));
    app.store.completeChunk(c.id, { text, words: [], backend: 'scripted', computeMs: 1, decodeMs: 1, audioSeconds: 2, processRssBytes: 0, timestampKind: 'none' });
  }
  const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`${app.url}${path}`, { method: 'POST', headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const t = await r.text(); assert.ok(r.ok, `${path}: ${r.status} ${t}`); return t ? JSON.parse(t) : null;
  };
  const project = await post('/api/projects', { name: 'Fictional bird-call detector', repoPath: null, fromMeetingId: meeting.id });
  new Memory(app.store, Date.now).apply(project.id, { requestId: 'seed', actor: 'ai', changes: [
    { op: 'create', type: 'todo', text: `Check recorder ${'X'.repeat(280)} before the next run.`, confirmed: true, source: { kind: 'chat', text: 'fictional' } },
  ] });
  await post(`/api/meetings/${meeting.id}/board/scan`, {});
  for (let tries = 0; ; tries++) {
    const data = await (await fetch(`${app.url}/api/meetings/${meeting.id}/board`, { headers: { Cookie: cookie } })).json();
    if (data.cards.length === Object.keys(wanted).length && !data.backlog) break;
    if (tries > 200) throw new Error(`cards never arrived: ${data.cards.length}, ${data.lastError}`);
    await new Promise(r => setTimeout(r, 50));
  }
  browser = await chromium.launch({ executablePath: testBrowser(), headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 }, serviceWorkers: 'block' });
  await context.addInitScript(id => localStorage.setItem('meeting-id', id), meeting.id);
  const page = await context.newPage(); page.setDefaultTimeout(8000);
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  const card = (type: string) => page.locator(`#board-cards .board-card.type-${type}`).first();
  const filter = (value: string) => page.locator('#stage-filter').selectOption(value);

  await check('opening a meeting with cards never shows the "nothing yet" text, and the cards come before the 3 s poll', async () => {
    await page.addInitScript(() => {
      const seen: string[] = []; (window as unknown as { emptySeen: string[] }).emptySeen = seen;
      const watch = () => { const e = document.getElementById('board-empty'); if (e && !e.hidden && getComputedStyle(e).display !== 'none') seen.push(`${Math.round(performance.now())}`); requestAnimationFrame(watch); };
      requestAnimationFrame(watch);
    });
    const start = Date.now();
    // The next checks need this meeting's requests (materials, web) loaded.
    const [requests] = await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/actions') && r.request().method() === 'GET' && r.ok()), page.goto(app.url)]);
    await requests.finished();
    await page.locator('#board-cards .board-card').first().waitFor();
    const took = Date.now() - start;
    assert.ok(took < 2500, `cards took ${took} ms`);
    const seen = await page.evaluate(() => (window as unknown as { emptySeen: string[] }).emptySeen);
    assert.deepEqual(seen, [], 'the empty text was on screen');
  });

  await check('Investigate and Check without materials: the reason shows on the card, naming Add materials', async () => {
    await card('question').getByRole('button', { name: 'Investigate' }).click();
    await card('question').locator('.inline-error').filter({ hasText: 'use Add materials next to the meeting name' }).waitFor();
    await card('claim').getByRole('button', { name: 'Check', exact: true }).click();
    await card('claim').locator('.inline-error').filter({ hasText: 'use Add materials' }).waitFor();
  });

  await check('web lookups off: no Look up on the web in Look into it', async () => {
    if (!await page.locator('#board-cards .board-card', { hasText: 'travel office' }).isVisible()) await page.locator('#board-cards details.board-group > summary').first().click();
    const travel = page.locator('#board-cards .board-card', { hasText: 'travel office' });
    await travel.getByRole('button', { name: 'Look into it' }).click();
    assert.equal(await travel.getByRole('button', { name: 'Look up on the web' }).isVisible(), false);
    await travel.getByRole('button', { name: 'Look into it' }).click();
  });

  await check('a question typed into a card survives another Show filter, and the empty filter says so', async () => {
    await filter('meeting');
    await card('decision').getByRole('button', { name: 'Ask about this' }).click();
    const text = 'Does this also hold for the alpine site? '.repeat(10);
    await card('decision').locator(':scope > form.follow-form input').fill(text);
    await filter('investigating');
    await page.locator('#board-cards .board-none', { hasText: 'No investigating cards' }).waitFor();
    await filter('meeting');
    assert.equal(await card('decision').locator(':scope > form.follow-form input').inputValue(), text);
    assert.equal(await card('decision').locator(':scope > form.follow-form').isVisible(), true);
    // Closed without sending: the question is dropped, and a filter round trip leaves the form closed.
    await card('decision').getByRole('button', { name: 'Ask about this' }).click();
    await card('decision').getByRole('button', { name: 'Ask about this' }).click(); // the same form, opened again: the starting prompt
    assert.match(await card('decision').locator(':scope > form.follow-form input').inputValue(), /^About this decision: .* — $/);
    await card('decision').getByRole('button', { name: 'Ask about this' }).click();
    await filter('answered'); await filter('meeting');
    assert.equal(await card('decision').locator(':scope > form.follow-form').isVisible(), false, 'a dropped question came back');
    await filter('investigating');
    await page.locator('#board-cards .board-none button', { hasText: 'Show all' }).click();
    assert.equal(await page.locator('#stage-filter').inputValue(), 'all');
  });

  await check("a decision's own request shows under Investigating while it runs and under Answered after", async () => {
    await filter('meeting');
    if (!await card('decision').locator(':scope > form.follow-form').isVisible()) await card('decision').getByRole('button', { name: 'Ask about this' }).click();
    await card('decision').locator(':scope > form.follow-form input').fill('Per site or per season?');
    await card('decision').locator(':scope > form.follow-form button[type=submit]').click();
    await filter('investigating');
    await card('decision').waitFor();
    await releaseNext();
    await filter('answered');
    await card('decision').waitFor({ timeout: 10000 });
    await filter('all');
  });

  await check('a request that fails while the Board is off screen lights the Board badge', async () => {
    await filter('meeting');
    await card('decision').getByRole('button', { name: 'Ask about this' }).click();
    await card('decision').locator(':scope > form.follow-form input').fill('please fail');
    await card('decision').locator(':scope > form.follow-form button[type=submit]').click();
    await page.locator('#tab-notes').click();
    await releaseNext();
    await page.locator('#board-badge:not([hidden])', { hasText: '!' }).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('#board-badge').getAttribute('title'), 'A request failed');
    await page.locator('#tab-board').click();
    await page.locator('#board-badge[hidden]').waitFor({ state: 'attached' });
    await filter('all');
  });

  await check('a long unbroken word in a project item wraps inside the pane', async () => {
    await page.locator('#tab-project').click();
    await page.locator('#project-filter').selectOption('all');
    await page.locator('.mem-text', { hasText: 'Check recorder' }).waitFor();
    const { scroll, client } = await page.locator('#project-panel').evaluate(p => ({ scroll: p.scrollWidth, client: p.clientWidth }));
    assert.ok(scroll <= client + 1, `the pane scrolls sideways: ${scroll} > ${client}`);
    await page.screenshot({ path: join(out, 'project-long-word.png') });
    assert.deepEqual(errors, []);
  });
} finally {
  closing = true; release(); // nothing left waiting when the server closes
  await browser?.close(); await app.close(); await rm(directory, { recursive: true, force: true });
}
await writeFile(join(out, 'report.json'), JSON.stringify({ passed, failures }, null, 2));
if (failures.length) { console.error(`${failures.length} failed`); process.exitCode = 1; }
else console.log(`PASS right pane fixes (${passed.length} checks)`);
