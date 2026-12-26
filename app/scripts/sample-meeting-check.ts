// Usage: MEETING_TEST_CHROME=<bundled headless shell> node --experimental-strip-types scripts/sample-meeting-check.ts [outDir] [--width=1280]
// The sample meeting as a new user meets it: from the setup page while the speech model downloads, through "Try it", to its removal.
// All data is fictional, in a disposable store. No cloud calls or user browser/profile.
import './check-env.ts';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { startServer } from '../src/server.ts';
import { SAMPLE_ID, SAMPLE_NUMBERS_LINE, SAMPLE_TRY_WORDS } from '../public/sample.js';

const args = process.argv.slice(2), only = Number(args.find(a => a.startsWith('--width='))?.split('=')[1]) || null;
const out = resolve(args.find(a => !a.startsWith('--')) ?? 'artifacts/sample-meeting-check');
await mkdir(out, { recursive: true });
assert.ok(process.env.MEETING_TEST_CHROME, 'Explicit bundled headless browser required');
// A speech model that stops arriving at 44% until it is told to go on.
const TOTAL = 1000, release: (() => void)[] = [];
const host = createServer((req, res) => {
  const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1] ?? 0);
  res.writeHead(from ? 206 : 200, { 'Content-Length': TOTAL - from, ...(from ? { 'Content-Range': `bytes ${from}-${TOTAL - 1}/${TOTAL}` } : {}) });
  if (from < 440) res.write(Buffer.alloc(440 - from));
  release.push(() => res.end());
});
await new Promise<void>(done => host.listen(0, '127.0.0.1', done));
const errors: string[] = [], screenshots: string[] = [];
let browser: Browser | undefined;
try {
  browser = await chromium.launch({ executablePath: process.env.MEETING_TEST_CHROME, headless: true });
  for (const width of only ? [only] : [1280, 390]) {
    const directory = await mkdtemp(join(tmpdir(), 'sample-meeting-check-'));
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ aiMode: 'off' }));
    const app = await startServer({ directory, port: 0, quick: null, heavy: null, drafts: null, notes: null, actions: null, board: null, setup: {
      scan: { home: join(directory, 'home'), envModelPath: null, hfHome: null }, ffmpeg: async () => ({ found: true, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }),
      download: { url: `http://127.0.0.1:${(host.address() as AddressInfo).port}/model.gguf`, bytes: TOTAL, sha256: '0'.repeat(64), freeSpace: async () => 1e12 } } });
    const compact = width < 900, tab = (name: string) => page.locator(`#${compact ? 'ctab' : 'tab'}-${name}`);
    const context = await browser.newContext({ viewport: { width, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const page: Page = await context.newPage();
    page.setDefaultTimeout(15_000);
    let letGo = () => {}; // lets a reply held below through; also when a step fails, or closing the page would wait for it
    page.on('pageerror', error => errors.push(`${width}: ${error.message}`));
    const gone = new Set<string>(); // deleted, here or in "another window": this page may ask about them until it hears of it
    page.on('response', response => { if (response.status() >= 400 && !(response.status() === 404 && gone.has(new URL(response.url()).pathname.split('/')[3]))) errors.push(`${width}: ${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`); });
    const shot = async (name: string) => { const path = join(out, `${width}-${name}.png`); await page.screenshot({ path }); screenshots.push(path); };
    const text = async (selector: string) => (await page.locator(selector).innerText()).replace(/\s+/g, ' ').trim();
    const target = async (selector: string) => { const box = await page.locator(selector).boundingBox(); assert.ok(box && box.height >= 44, `${selector} is a 44 px target (${box?.height})`); };
    /** No sideways scroll and nothing of the top bar outside the window. */
    const fits = async (where: string) => assert.deepEqual(await page.evaluate(() => ({ wide: document.documentElement.scrollWidth > innerWidth,
      outside: [...document.querySelectorAll('.topbar button, .topbar .conn')].filter(n => n.getClientRects().length && n.getBoundingClientRect().right > innerWidth + 0.5).map(n => n.id) })), { wide: false, outside: [] }, where);
    try {
      // 1. The setup page, while the model downloads.
      await page.goto(app.url);
      assert.equal(new URL(page.url()).pathname, '/setup');
      await page.getByRole('button', { name: 'Download' }).click();
      await page.locator('.su-bar').waitFor();
      assert.equal(await page.locator('#open-app').isDisabled(), true);
      await target('#see-sample');
      const [see, open] = await Promise.all(['#see-sample', '#open-app'].map(id => page.locator(id).boundingBox()));
      assert.ok(see!.y === open!.y && see!.x + see!.width <= open!.x, 'the two ways on share one row');
      await shot('1-setup');
      await page.locator('#see-sample').click();
      await page.waitForURL(`${app.url}/`);

      // 2. The sample: its name, its tab, "Try it"; nothing that only a meeting of one's own has.
      await page.waitForFunction(() => document.querySelectorAll('#transcript .para').length === 11 && document.getElementById('meeting-title')?.textContent === 'Launch check-in');
      assert.equal(await text('#meeting-project'), 'SAMPLE');
      await page.waitForFunction(() => document.getElementById('open-speech')?.textContent === 'Speech model: 44%');
      assert.equal(await page.locator('#status-dot').isVisible(), false);
      assert.equal(await page.locator('#start-new').isVisible(), true);
      for (const id of ['start', 'open-meeting', 'live-chip', 'connection']) assert.equal(await page.locator(`#${id}`).isVisible() && (await text(`#${id}`)) !== '', false, `#${id} is not shown`);
      assert.equal(await page.locator('#transcript .listen-time').count(), 0, 'its times play no audio');
      assert.equal(await tab(compact ? 'board' : 'notes').getAttribute('aria-selected'), 'true');
      assert.match(await text('#after-meeting'), /^TRY IT A made-up meeting to look around in\. Click a note to see where it was said Show me Select words to ask about them Show me$/);
      assert.equal(await page.evaluate(() => localStorage.getItem('right-tab')), null, 'its tab is not saved as the user’s');
      await fits('sample');
      await shot('2-sample');

      // 3. "Show me" a note: the note is lit, its line is marked and on screen.
      await page.locator('#after-meeting').getByRole('button', { name: 'Show me: Click a note' }).click();
      const cited = page.locator('#transcript .cited');
      await cited.waitFor();
      assert.match(await cited.innerText(), /move the review forward a week/);
      assert.equal(await page.locator('#notes-body .note-sentence.lit').textContent(), 'Move the review one week earlier.');
      await shot('3-note');
      if (compact) { assert.equal(await tab('live').getAttribute('aria-selected'), 'true'); await tab('board').click(); }
      assert.match(await text('#after-meeting'), /Click a note to see where it was said done Select words/);

      // 4. "Show me" words: selected for real, with the menu beside them.
      await page.locator('#after-meeting').getByRole('button', { name: 'Show me: Select words' }).click();
      const menu = page.locator('#selection-menu');
      await menu.waitFor();
      assert.equal(await page.evaluate(() => getSelection()!.toString()), SAMPLE_TRY_WORDS);
      const offered = async () => menu.getByRole('menuitem').allInnerTexts();
      assert.deepEqual(await offered(), ['Explain', 'Answer', 'Compute', 'Find source']);
      const place = await page.evaluate(() => { const m = document.getElementById('selection-menu')!.getBoundingClientRect(), s = getSelection()!.getRangeAt(0).getBoundingClientRect(), p = document.getElementById('transcript-pane')!.getBoundingClientRect();
        return { over: m.top < s.bottom && m.bottom > s.top, inside: m.left >= p.left && m.right <= p.right && m.top >= p.top && m.bottom <= p.bottom }; });
      assert.deepEqual(place, { over: false, inside: true });
      await shot('4-words');
      await menu.getByRole('menuitem', { name: 'Find source' }).click();

      // 5. The answer, on the Board at once.
      const answer = page.locator('#actions-list .action-card').first();
      await answer.locator('.answer').waitFor();
      assert.equal(await tab('board').getAttribute('aria-selected'), 'true');
      assert.equal(await page.locator('#answers-note').innerText(), 'Ready-made here. In your meetings, AI writes them.');
      assert.deepEqual([await answer.locator('.action-state').innerText(), await answer.locator('.check-pill').count(), await answer.locator('.action-controls button').allInnerTexts()], ['Done', 0, ['Copy']]);
      await answer.locator('.cite-ref').first().click();
      assert.equal(await answer.locator('details.source[open] .source-preview').innerText(), 'First goal: 500 sign-ups by launch day');
      await shot('5-answer');
      await answer.getByRole('button', { name: 'Copy' }).click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'Two sample files mention this. The launch plan sets the goal [1], and the weekly notes track it [2].\n');
      assert.match(await text('#after-meeting'), /^TRY IT Fold .+ done .+ done$/);
      await page.locator('#after-meeting').getByRole('button', { name: 'Fold' }).click();
      assert.equal(await text('#after-meeting'), 'Try it · all done ›');
      await target('#after-meeting button');

      // 6. Any other words: Explain. By the user's own selection.
      if (compact) await tab('live').click();
      await page.locator('#transcript').evaluate((box, id) => {
        const line = box.querySelector(`span[data-id="${CSS.escape(id)}"]`)!; line.scrollIntoView({ block: 'center' }); getSelection()!.selectAllChildren(line);
      }, SAMPLE_NUMBERS_LINE.replace('05:0', '09:0'));
      await menu.waitFor();
      assert.deepEqual(await offered(), ['Explain']);
      await shot('6-explain');
      await menu.getByRole('menuitem', { name: 'Explain' }).click();
      await page.locator('#actions-list .answer', { hasText: 'They will talk about pricing later.' }).waitFor();
      assert.equal(await page.locator('#actions-list .action-card.collapsed').count(), 1);

      // 7. Cards jump and can be dismissed; there is no AI to ask about them.
      assert.deepEqual(await page.locator('#board-cards .board-card .card-jump').allInnerTexts(), ['What should happen with pricing?', 'Priya makes the slides for the review', 'Move the review one week earlier']);
      assert.equal(await page.locator('#board-cards').getByRole('button', { name: /Ask|Investigate|Check/ }).count(), 0);
      assert.equal(await page.locator('#scan-board').isVisible(), false);
      await page.locator('#board-cards .dismiss').first().click();
      await page.locator('#board-cards').getByRole('button', { name: 'Undo' }).click();
      await page.waitForFunction(() => document.querySelectorAll('#board-cards .card-jump').length === 3);

      // 8. Notes: an export only. Plans: rows with their details.
      await tab('notes').click();
      await page.locator('#notes-options').click();
      assert.deepEqual(await page.locator('#notes-menu').getByRole('menuitem').allInnerTexts(), ['Download (.md)', 'Copy as Markdown']);
      assert.equal(await page.locator('#notes-about').isVisible(), false);
      await page.keyboard.press('End');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'copy-notes');
      await shot('8-notes');
      await page.keyboard.press('Escape');
      await tab('plans').click();
      await page.locator('.plan').nth(1).waitFor();
      await page.locator('.plan-chev').first().click();
      assert.deepEqual(await page.locator('.plan-details .plan-line').allInnerTexts(), ['The question: How to reach 500 sign-ups by launch.', 'Why: They have 340 now, and the launch plan says 500.']);
      assert.equal(await page.locator('#plans-panel, .pane-head').getByRole('button', { name: /Options|Plan again|Explore/ }).count(), 0);
      await shot('8-plans');

      // 9. A reload stays in the sample, with what was tried and asked.
      await page.reload();
      await page.waitForFunction(() => document.querySelectorAll('#transcript .para').length === 11);
      assert.equal(await tab(compact ? 'board' : 'notes').getAttribute('aria-selected'), 'true');
      assert.equal(await text('#after-meeting'), 'Try it · all done ›');
      await tab('board').click();
      await page.locator('#actions-list .action-card').nth(1).waitFor();
      assert.equal(await page.locator('#actions-list .action-card').count(), 2, 'both answers are still there');

      // 10. Settings: this Mac's sections only, with the way back to the sample. The top bar's link opens it.
      await page.locator('#open-speech').click();
      assert.deepEqual(await page.locator('.settings-nav button').evaluateAll(all => all.filter(b => b.getClientRects().length).map(b => b.textContent)), ['Setup', 'Microphone', 'Mini window', 'Speech', 'AI', 'Activity']);
      await page.locator('.settings #see-sample').scrollIntoViewIfNeeded();
      await target('.settings #see-sample');
      await shot('10-settings');
      await page.locator('#close-settings').click();

      // 11. The menu, and removing the sample: the first page, with the way back.
      await page.locator('#meeting-button').click();
      const items = () => page.locator('#meeting-menu [role^=menuitem]').evaluateAll(all => all.filter(n => n.getClientRects().length).map(n => (n.firstElementChild?.matches('span:not(.muted)') ? [...n.children].map(c => c.textContent).join(' · ') : n.firstChild?.textContent)));
      assert.deepEqual(await items(), ['New meeting', 'Replay a recording…', 'Launch check-in · sample', 'Remove the sample']);
      await shot('11-menu');
      gone.add(SAMPLE_ID); await page.locator('#remove-sample').click();
      const empty = page.locator('#transcript .empty');
      await page.waitForFunction(() => document.querySelector('#transcript .empty button'));
      await page.waitForFunction(() => document.getElementById('meeting-title')?.textContent === 'No meetings yet');
      assert.equal(await empty.evaluate(n => n.firstChild?.textContent), 'You can record once the speech model is here.');
      assert.equal(await page.locator('#after-meeting').isVisible(), false);
      for (const id of ['requests-title', 'answers-note']) assert.equal(await page.locator(`#${id}`).isVisible(), false, `#${id} went with the sample`);
      assert.equal(await tab(compact ? 'live' : 'board').getAttribute('aria-selected'), 'true', 'the user’s own tab is back');
      // The button keeps the focus through the polls, and works.
      await empty.getByRole('button').focus();
      await page.waitForTimeout(2500);
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'See a sample meeting');
      await fits('empty');
      await shot('12-empty');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.querySelectorAll('#transcript .para').length === 11);
      assert.match(await text('#after-meeting'), /^TRY IT A made-up/, 'opened again: as new');
      assert.equal(await page.locator('#actions-list .action-card').count(), 0);

      // 12. A meeting of the user's own: everything it has is there, and the sample waits at the end of the list.
      const cookie = (await context.cookies()).map(c => `${c.name}=${c.value}`).join('; ');
      await fetch(`${app.url}/api/meetings`, { method: 'POST', headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Own meeting' }) });
      await page.waitForFunction(() => document.querySelectorAll('#meeting-list button').length === 2, undefined, { timeout: 15_000 });
      assert.equal(await text('#meeting-title'), 'Launch check-in', 'a new meeting elsewhere does not take the page away');
      await page.locator('#meeting-button').click();
      await page.locator('#meeting-list button').first().click();
      await page.waitForFunction(() => document.getElementById('meeting-title')?.textContent === 'Own meeting');
      assert.equal(await page.locator('#meeting-project').isVisible(), false);
      assert.equal(await tab(compact ? 'live' : 'board').getAttribute('aria-selected'), 'true');
      await page.locator('#meeting-button').click();
      const own = await items();
      assert.ok(own.includes('Rename this meeting…') && own.includes('Delete this meeting…') && !own.includes('Remove the sample'), own.join(', '));
      assert.equal(own.indexOf('Launch check-in · sample') - own.findIndex(i => i?.startsWith('Own meeting')), 1);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => /Set up speech|Ready to record/.test(document.querySelector('#transcript .empty')?.textContent ?? ''));
      assert.equal(await page.locator('#transcript .empty button').count(), 0);
      assert.equal(app.store.meetings().some(m => m.id === SAMPLE_ID), false);
      await fits('own meeting');
      await shot('13-own');

      // 13. What can happen in between. A reply that comes late never takes the user away from where they went meanwhile.
      const title = (name: string) => page.waitForFunction(t => document.getElementById('meeting-title')?.textContent === t, name);
      const pick = async (name: string) => { await page.locator('#meeting-button').click(); await page.locator('#meeting-list button', { hasText: name }).click(); await title(name); };
      const call = (path: string, method: string, body = {}) => fetch(`${app.url}${path}`, { method, headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
      const listed = (count: number) => page.waitForFunction(n => document.querySelectorAll('#meeting-list button').length === n, count, { timeout: 15_000 });
      const second = await call('/api/meetings', 'POST', { title: 'Second meeting' }) as { id: string };
      await listed(3);
      await page.route('**/api/sample', async route => { await new Promise<void>(done => { letGo = done; }); await route.continue(); });
      const held = () => page.waitForRequest('**/api/sample'), answered = () => page.waitForResponse('**/api/sample');
      await pick('Launch check-in');
      await page.locator('#meeting-button').click();
      let [asked, reply] = [held(), answered()];
      gone.add(SAMPLE_ID); await page.locator('#remove-sample').click();
      await asked; await pick('Own meeting'); letGo(); await reply; await listed(2);
      assert.equal(await text('#meeting-title'), 'Own meeting', 'removed while another meeting was opened: that one stays');
      await page.locator('#open-system').click();
      await page.locator('.settings-nav [data-section="setup"]').click();
      [asked, reply] = [held(), answered()];
      await page.locator('.settings #see-sample').click();
      await asked; await page.keyboard.press('Escape'); await pick('Second meeting'); letGo(); await reply; await listed(3);
      assert.equal(await text('#meeting-title'), 'Second meeting', 'opened while another meeting was opened: that one stays');
      await page.unroute('**/api/sample');

      // By keyboard, each "Show me" leaves the focus on what it leads to.
      await pick('Launch check-in');
      /** Closing Settings, or a link that goes, hands the focus over a moment later. */
      const focusIs = (id: string) => page.waitForFunction(i => document.activeElement?.id === i, id);
      await page.locator('#after-meeting').getByRole('button', { name: 'Show me: Click a note' }).press('Enter');
      await page.locator('#transcript .cited').waitFor();
      if (compact) { await focusIs('ctab-live'); await tab('board').click(); }
      else assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.focus), 'try:note', 'the button gave way to "done": its row keeps the focus');
      await page.locator('#after-meeting').getByRole('button', { name: 'Show me: Select words' }).press('Enter');
      await page.waitForFunction(() => (document.activeElement as HTMLElement)?.dataset.action === 'explain');
      await page.waitForTimeout(300); // the selection's own timer: the menu stays
      await page.keyboard.press('ArrowRight'); await page.keyboard.press('Enter');
      await page.locator('#actions-list .answer').waitFor();
      await focusIs(compact ? 'ctab-board' : 'tab-board');
      assert.match(await text('#after-meeting'), /done .+ done$/);

      // Removed in another window: this one goes on to a meeting, and the sample opened again is as new.
      await page.evaluate(() => localStorage.setItem('sample-tried', '{}'));
      gone.add(SAMPLE_ID);
      await call('/api/sample', 'DELETE');
      await title('Second meeting');
      await call('/api/sample', 'POST'); await listed(3); await pick('Launch check-in');
      assert.match(await text('#after-meeting'), /^TRY IT A made-up .+ Show me .+ Show me$/);

      // A pane left folded: the sample opens with it on screen, also after a reload, and it is folded again after it.
      if (!compact) {
        await pick('Second meeting');
        const divider = (await page.locator('#divider').boundingBox())!;
        await page.mouse.click(divider.x + divider.width / 2, divider.y + divider.height / 2);
        await page.locator('#board-pane').waitFor({ state: 'hidden' });
        await pick('Launch check-in');
        assert.equal(await page.locator('#after-meeting').isVisible(), true);
        await page.reload(); await title('Launch check-in');
        await page.locator('#after-meeting').waitFor();
        await pick('Second meeting');
        assert.equal(await page.locator('#board-pane').isVisible(), false);
      } else await pick('Second meeting');

      // A Project tab left open: the sample has none, the project's meeting gets it back, and one without a project shows a tab it has.
      const project = await call('/api/projects', 'POST', { name: 'Example project', fromMeetingId: second.id }) as { project?: { id: string }; id?: string };
      assert.ok(project.project?.id ?? project.id, JSON.stringify(project));
      const selected = () => page.locator(compact ? '#compact-tabs [aria-selected="true"]' : '.board-pane .tabs [aria-selected="true"]').evaluateAll(all => all.map(t => [t.id, t.getClientRects().length > 0]));
      const tabIsShown = (id: string) => page.waitForFunction(i => { const t = document.getElementById(i); return t?.getAttribute('aria-selected') === 'true' && t.getClientRects().length > 0; }, id);
      /** Through "Show another project's meetings" when the meeting is not in the shown one's project. */
      const go = async (name: string, group: string | null) => {
        await page.locator('#meeting-button').click();
        if (!await page.locator('#meeting-list button', { hasText: name }).count()) {
          await page.locator('#switch-project').click();
          await page.locator('#project-choices label', { hasText: group ?? 'Meetings without a project' }).click();
          await page.locator('#project-dialog-go').click();
        }
        await page.locator('#meeting-list button', { hasText: name }).click(); await title(name);
      };
      await page.reload(); await title('Second meeting');
      if (!compact) { await page.evaluate(() => localStorage.setItem('pane-folded', '0')); await page.reload(); await title('Second meeting'); }
      await tab('project').click();
      await go('Launch check-in', null);
      assert.deepEqual(await selected(), [[compact ? 'ctab-board' : 'tab-notes', true]]);
      await go('Second meeting', 'Example project');
      await tabIsShown(compact ? 'ctab-project' : 'tab-project');
      await go('Launch check-in', null);
      await go('Own meeting', null);
      assert.deepEqual(await selected(), [[compact ? 'ctab-live' : 'tab-board', true]]);
      // From one own meeting to another it is the same, also when the window has been made narrower in between.
      await go('Second meeting', 'Example project');
      await tabIsShown(compact ? 'ctab-project' : 'tab-project');
      if (!compact) { await page.setViewportSize({ width: 700, height: 900 }); await page.locator('#ctab-project').click(); await page.setViewportSize({ width, height: 900 }); }
      await go('Own meeting', null);
      await page.waitForFunction(() => document.getElementById('ctab-project')!.hidden); // its details are here
      if (!compact) await page.setViewportSize({ width: 700, height: 900 });
      await tabIsShown('ctab-live');
      if (!compact) await page.setViewportSize({ width, height: 900 });
      await go('Second meeting', 'Example project');
      await tabIsShown(compact ? 'ctab-project' : 'tab-project');
      await go('Own meeting', null);

      // The own meetings deleted in another window while Settings shows one's Export: the sample has no such section.
      await page.locator('#open-system').click();
      await page.locator('.settings-nav [data-section="export"]').click();
      const own1 = app.store.meetings().find(m => m.title === 'Own meeting')!;
      for (const id of [own1.id, second.id]) { gone.add(id); await call(`/api/meetings/${id}`, 'DELETE'); }
      await title('Launch check-in');
      assert.deepEqual(await page.locator('.settings-nav button[aria-current="page"]').evaluateAll(all => all.map(b => [b.textContent, (b as HTMLElement).tabIndex, document.activeElement === b])), [['Setup', 0, !compact]]);
      // Compact: Settings covers the tabs, so showing the sample's tab closed it, and the focus is back on its button.
      assert.equal(await page.evaluate(() => (document.getElementById('settings') as HTMLDialogElement).open), !compact);
      if (compact) await focusIs('open-system');

      // The download ends: its link goes, and the focus that was on it (or comes back to it from Settings) goes to the gear.
      if (!compact) await page.locator('#close-settings').click();
      const link = page.locator('#open-speech');
      await link.click();
      await call('/api/setup/speech/cancel', 'POST');
      await link.waitFor({ state: 'hidden' });
      await page.keyboard.press('Escape');
      await focusIs('open-system');
      await call('/api/setup/speech/download', 'POST', { use: true });
      await link.waitFor(); await link.focus();
      await call('/api/setup/speech/cancel', 'POST');
      await link.waitFor({ state: 'hidden' });
      await focusIs('open-system');
    } catch (error) { letGo(); await shot('failed').catch(() => {}); throw error; }
    finally { letGo(); await context.close(); await app.close(); await rm(directory, { recursive: true, force: true }); }
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, screenshots: screenshots.length }));
} catch (error) {
  console.error(`FAIL ${(error as Error).stack ?? error}`);
  if (errors.length) console.error(errors.join('\n'));
  process.exitCode = 1;
} finally { await browser?.close(); for (const end of release) end(); host.closeAllConnections(); host.close(); }
