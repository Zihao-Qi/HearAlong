// Usage: MEETING_TEST_CHROME=<bundled headless shell> node --experimental-strip-types scripts/meeting-search-check.ts [outDir] [--width=1280]
// "Search all meetings" in the meeting menu: typing, the results, the bar over the transcript, the keyboard, and a recording.
// All data is fictional, in a disposable store. No cloud calls or user browser/profile.
import './check-env.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { startServer } from '../src/server.ts';
import { dashboardSetup } from '../test/helpers/dashboard-setup.ts';

const args = process.argv.slice(2), only = Number(args.find(a => a.startsWith('--width='))?.split('=')[1]) || null;
const out = resolve(args.find(a => !a.startsWith('--')) ?? 'artifacts/meeting-search-check');
await mkdir(out, { recursive: true });
assert.ok(process.env.MEETING_TEST_CHROME, 'Explicit bundled headless browser required');
const FILL = ['We began with the numbers from last week.', 'Dana showed the new sign-up page.', 'Two people asked for a shorter form.', 'Sam will write to the design team.', 'The river walk is on Friday.'];
const errors: string[] = [], screenshots: string[] = [];
let browser: Browser | undefined;
try {
  browser = await chromium.launch({ executablePath: process.env.MEETING_TEST_CHROME, headless: true, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  for (const width of only ? [only] : [1280, 390]) {
    const directory = await mkdtemp(join(tmpdir(), 'meeting-search-check-'));
    const app = await startServer({ directory, port: 0, quick: null, heavy: null, drafts: null, notes: null, actions: null, board: null, setup: await dashboardSetup(directory, true),
      recognizer: { async transcribe() { return { text: 'A quiet room.', backend: 'scripted', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' as const }; }, close() {} } });
    let chunk = 0;
    /** A made-up meeting, one sentence every six seconds, 30 seconds to a piece of audio. */
    const meeting = (title: string, day: number, lines: string[]) => {
      const { id } = app.store.createMeeting(title);
      app.store.db.prepare('UPDATE meetings SET createdAt=? WHERE id=?').run(new Date(2026, 10, day, 10).getTime(), id);
      for (let at = 0; at < lines.length; at += 5) {
        const chunkId = `00000000-0000-4000-8000-${String(++chunk).padStart(12, '0')}`;
        app.store.db.prepare(`INSERT INTO chunks (id,meetingId,source,sequence,path,decodeStart,startMs,seconds,sampleRate,status,hash)
          VALUES (?,?,'mic:a',?,'audio/x.f32',0,?,30,48000,'queued','x')`).run(chunkId, id, at / 5, at * 6000);
        const words = lines.slice(at, at + 5).flatMap((text, n) => text.split(' ').map((word, i) => ({ text: word, t0Ms: n * 6000 + i * 250, t1Ms: n * 6000 + i * 250 + 240 })));
        app.store.completeChunk(chunkId, { text: lines.slice(at, at + 5).join(' '), words } as never);
      }
      return id;
    };
    const filled = (count: number, own: Record<number, string>) => Array.from({ length: count }, (_, i) => own[i] ?? FILL[i % FILL.length]);
    meeting('Garden club', 2, filled(20, {}));
    meeting('Weekly check-in', 9, filled(60, { 4: 'I’ll look at the pricing page tomorrow.' }));
    for (let i = 0; i < 9; i++) meeting(`Customer call ${i + 1}`, 10 + i, filled(20, { 6: `Caller ${i + 1} asked what the pricing means for a school.` }));
    const review = meeting('Pricing review', 20, filled(150, { 40: 'So we come back to the talk about the pricing', 70: 'Dana says pricing is what people ask about first.', 100: 'The prices stay as they are.', 149: 'We close with the pricing.' }));
    // Corrected from a glossary: its word is a part of its own in the line.
    const fixed = app.store.segments(review).find(l => l.text.startsWith('Dana says pricing'))!;
    assert.ok(app.store.applyEdits(fixed.id, fixed.revision, fixed.text, [{ start: 10, end: 17, from: 'prizing' }] as never));
    const last = meeting('Spring launch', 21, filled(150, {}));
    const compact = width < 900, context: BrowserContext = await browser.newContext({ viewport: { width, height: 800 }, permissions: ['microphone'] }), page: Page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('pageerror', error => errors.push(`${width}: ${error.message}`));
    page.on('response', response => { if (response.status() >= 400) errors.push(`${width}: ${response.status()} ${response.url()}`); });
    const shot = async (name: string) => { const path = join(out, `${width}-${name}.png`); await page.screenshot({ path }); screenshots.push(path); };
    const field = page.locator('#meeting-search'), menu = page.locator('#meeting-menu'), rows = page.locator('#meeting-found .find-row'), bar = page.locator('#found-bar');
    const focused = () => page.evaluate(() => document.activeElement?.id);
    const texts = (selector: string) => page.locator(selector).evaluateAll(all => all.map(n => n.textContent));
    const title = (name: string) => page.waitForFunction(t => document.getElementById('meeting-title')?.textContent === t, name);
    const position = (text: string) => page.waitForFunction(t => document.getElementById('found-position')?.textContent === t, text);
    const found = (count: number) => page.waitForFunction(n => document.querySelectorAll('#meeting-found .find-row').length === n && !document.getElementById('meeting-found')!.hidden, count);
    /** The marked line is inside the transcript's box, and its text. */
    const lineNow = () => page.evaluate(() => {
      const line = document.querySelector('#transcript .cited')!, box = document.getElementById('transcript')!.getBoundingClientRect(), rect = line.getBoundingClientRect();
      return { text: [...document.querySelectorAll('#transcript .cited')].map(n => n.textContent!.trim()).join(' '), inView: rect.top >= box.top && rect.bottom <= box.bottom }; });
    // A machine without a display can take a while to begin a smooth scroll: the line gets 5 s to come into view, and then the scroll to rest.
    // A scroll that was stopped on its way never brings it there.
    const cited = async () => {
      for (const until = Date.now() + 5000; Date.now() < until && !(await lineNow()).inView;) await page.waitForTimeout(60);
      await page.waitForFunction(() => {
        const w = window as unknown as { at?: number; still?: number }, top = document.getElementById('transcript')!.scrollTop;
        w.still = top === w.at ? (w.still ?? 0) + 1 : 0; w.at = top; return w.still >= 4 ? !(w.still = 0) : false; }, undefined, { polling: 60 });
      return lineNow(); };
    const words = () => page.evaluate(() => [...(CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get('found') ?? []].map(r => r.toString()));
    try {
      await page.goto(app.url);
      await page.waitForFunction(() => document.querySelectorAll('#meeting-list button').length === 13);
      await page.locator('#meeting-button').click();
      await page.locator('#meeting-list button', { hasText: 'Spring launch' }).click();
      await title('Spring launch');

      // 1. The menu opens in the field, over the ordinary menu; the arrows go from there into it and back.
      await page.locator('#meeting-button').click();
      assert.equal(await focused(), 'meeting-search');
      assert.equal((await field.boundingBox())!.height, 44);
      await page.keyboard.press('ArrowDown'); assert.equal(await focused(), 'new-meeting');
      await page.keyboard.press('ArrowUp'); assert.equal(await focused(), 'meeting-search');
      // In a short window the field covers nothing the keys go to.
      await page.setViewportSize({ width, height: 520 });
      await page.keyboard.press('ArrowUp'); await page.keyboard.press('Home');
      assert.equal(await page.evaluate(() => document.activeElement!.getBoundingClientRect().top >= document.querySelector('.find-stay')!.getBoundingClientRect().bottom - 1 && document.activeElement!.id), 'new-meeting');
      await page.setViewportSize({ width, height: 800 });
      await page.keyboard.press('ArrowUp');
      await shot('1-menu');
      await page.keyboard.press('p');
      assert.deepEqual(await texts('#meeting-search-hint span'), ['Type one more letter.']);
      assert.equal(await page.locator('#new-meeting').isVisible(), false);

      // 2. The results: newest first, the words marked, the field staying put while they scroll.
      await page.keyboard.type('ricing');
      await found(11);
      assert.deepEqual((await texts('#meeting-found .find-name')).slice(0, 3), ['Pricing review', 'Customer call 9', 'Customer call 8']);
      assert.match((await texts('#meeting-found .find-line'))[0]!, /about the pricing/);
      assert.deepEqual((await texts('#meeting-found .find-row:first-child .find-hit')), ['Pricing', 'pricing']);
      assert.equal(await page.locator('#meeting-search-count').textContent(), '11 meetings');
      await shot('2-pricing');
      assert.equal(await menu.evaluate(m => { m.scrollTop = 9999; const f = document.querySelector('.find-stay')!.getBoundingClientRect(), box = m.getBoundingClientRect(); return m.scrollTop > 0 && Math.abs(f.top - box.top) <= 1.5; }), true, 'the field stays while the results scroll');
      await shot('2b-scrolled');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);

      // 3. The arrows and Return: the third result opens at its line, with the bar for one line.
      for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
      assert.equal(await page.locator('.find-row.on .find-name').textContent(), 'Customer call 8');
      await page.keyboard.press('Enter');
      await title('Customer call 8'); await position('1 line');
      assert.equal(await page.locator('#found-next').isVisible(), false);
      assert.equal(await focused(), 'found-close');
      assert.deepEqual(await cited(), { text: 'Caller 8 asked what the pricing means for a school.', inView: true });

      // 4. The menu again: the results are still there, with the opened one marked. Another one opens.
      await page.locator('#meeting-button').click();
      await page.waitForFunction(() => document.querySelector('.find-row.on .find-name')?.textContent === 'Customer call 8');
      await rows.first().click();
      await title('Pricing review'); await position('Line 1 of 3');
      assert.equal(await menu.isVisible(), false);
      assert.deepEqual(await cited(), { text: 'So we come back to the talk about the pricing', inView: true });
      assert.deepEqual(await words(), ['pricing', 'pricing', 'pricing']);
      for (const id of ['found-previous', 'found-next', 'found-close']) { const box = (await page.locator(`#${id}`).boundingBox())!; assert.ok(box.width >= 44 && box.height >= 44, id); }
      await shot('3-opened');
      await page.keyboard.press('Enter'); await position('Line 2 of 3');
      assert.deepEqual(await cited(), { text: 'Dana says pricing is what people ask about first.', inView: true });
      await page.locator('#found-previous').click(); await page.locator('#found-previous').click(); await position('Line 3 of 3');
      assert.deepEqual(await cited(), { text: 'We close with the pricing.', inView: true });
      await shot('3b-last');
      // Every step arrives, wherever between two of the page's one-second redraws it is made.
      for (let i = 0; i < 6; i++) { await page.waitForTimeout(i * 170); await page.locator('#found-next').click(); assert.equal((await cited()).inView, true, `step ${i} arrives`); }
      await page.waitForTimeout(2200); // polls go by: nothing moves or loses its mark
      assert.deepEqual([await cited(), await words()], [{ text: 'We close with the pricing.', inView: true }, ['pricing', 'pricing', 'pricing']]);

      // 5. Close: the marks go, and the next opening shows the ordinary menu.
      await page.locator('#found-close').click();
      assert.deepEqual([await bar.isVisible(), await words(), await page.locator('#transcript .cited').count()], [false, [], 0]);
      await page.locator('#meeting-button').click();
      assert.deepEqual([await field.inputValue(), await page.locator('#new-meeting').isVisible(), await page.locator('#meeting-found').isVisible()], ['', true, false]);

      // 6. Several words, over two lines and with the title; nothing found; only a title; Return before the results are there.
      await field.fill('dana pricing'); await page.keyboard.press('Enter');
      await position('Line 1 of 2');
      assert.deepEqual(await cited(), { text: 'So we come back to the talk about the pricing Dana showed the new sign-up page.', inView: true }, 'words said right after each other, in two lines, from the far end of the open meeting');
      await page.locator('#meeting-button').click();
      await field.fill('review walk'); await found(1);
      await page.keyboard.press('Enter'); await position('Line 1 of 29');
      assert.match(await page.locator('#transcript .cited').first().innerText(), /river walk/);
      await page.locator('#meeting-button').click();
      await field.fill('giraffe');
      await page.waitForFunction(() => document.getElementById('meeting-search-hint')!.textContent === '0 meetingsTry a shorter word, or another spelling of a name.');
      assert.equal(await bar.isVisible(), false, 'another word is another search');
      await shot('4-none');
      await page.locator('#meeting-search-clear').click();
      assert.deepEqual([await field.inputValue(), await focused(), await page.locator('#new-meeting').isVisible()], ['', 'meeting-search', true]);
      await field.fill('garden'); await found(1); await rows.first().click(); await title('Garden club');
      assert.equal(await bar.isVisible(), false);
      await page.locator('#meeting-button').click();
      assert.equal(await field.inputValue(), '', 'a title alone leaves no search behind');
      await field.fill('pricing'); await found(11);
      await page.keyboard.press('Escape');
      assert.deepEqual([await menu.isVisible(), await focused()], [false, 'meeting-button']);
      await page.locator('#meeting-button').click();
      assert.deepEqual([await field.inputValue(), await page.locator('#new-meeting').isVisible()], ['', true]);

      // Pasted, with Down and Return at once: the keys are already the search's, not the ordinary menu's behind it.
      const before = app.store.meetings().length;
      await page.route('**/api/search?*', async route => { await new Promise(done => setTimeout(done, 400)); await route.continue(); });
      await field.fill('zebra'); // an answer that comes too late must not come back over what is typed next
      await page.waitForTimeout(200);
      await field.fill('review'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
      await title('Pricing review');
      assert.deepEqual([app.store.meetings().length, await menu.isVisible()], [before, false]);
      await page.unroute('**/api/search?*');
      await page.locator('#meeting-button').click();

      // 7. The meeting that is open grows: its new line counts, and the reader stays at theirs.
      await field.fill('pricing'); await found(11); await rows.first().click(); await position('Line 1 of 3');
      const extra = '00000000-0000-4000-8000-999999999999';
      app.store.db.prepare(`INSERT INTO chunks (id,meetingId,source,sequence,path,decodeStart,startMs,seconds,sampleRate,status,hash) VALUES (?,?,'mic:a',900,'audio/x.f32',0,930000,30,48000,'queued','x')`).run(extra, review);
      app.store.completeChunk(extra, { text: 'More pricing.', words: [{ text: 'More', t0Ms: 0, t1Ms: 200 }, { text: 'pricing.', t0Ms: 250, t1Ms: 500 }] } as never);
      await position('Line 1 of 4');
      assert.deepEqual([(await cited()).inView, (await words()).length], [true, 4]);

      // 8. A click on a note goes somewhere else: the search ends, and the note's line is the marked one.
      const cookie = (await context.cookies()).map(c => `${c.name}=${c.value}`).join('; ');
      await fetch(`${app.url}/api/sample`, { method: 'POST', headers: { Cookie: cookie, Origin: app.url } });
      await page.locator('#meeting-button').click();
      await field.fill('sign-up launch'); await page.waitForFunction(() => [...document.querySelectorAll('.find-row .when')].at(-1)?.textContent === 'sample');
      await rows.last().click(); await bar.waitFor();
      if (compact) await page.locator('#ctab-notes').click(); else await page.locator('#tab-notes').click();
      await page.locator('#notes-body .note-sentence').last().click();
      await bar.waitFor({ state: 'hidden' });
      const [marked, lit] = [await cited(), await page.locator('.note-sentence.lit').count()];
      assert.ok(marked.text && marked.inView && lit === 1); assert.deepEqual(await words(), []);

      // 9. Recording: past meetings can be read but wait to be opened, and it says so under the field.
      await page.locator('#meeting-button').click(); await field.fill('spring launch'); await rows.first().click(); await title('Spring launch');
      await page.waitForFunction(() => document.querySelectorAll('#transcript .para').length > 50);
      assert.equal(await bar.isVisible(), false);
      if (compact) { await page.locator('#topbar-more').click(); await page.locator('#more-continue').click(); } else await page.locator('#start').click();
      await page.locator('#start-mic').click();
      await page.locator('#stop').waitFor({ state: 'visible' });
      await page.locator('#meeting-button').click();
      await field.fill('pricing school'); await found(9);
      assert.deepEqual([await rows.evaluateAll(all => all.every(r => r.getAttribute('aria-disabled') === 'true')), await texts('#meeting-search-hint span')], [true, ['Open past meetings after you stop recording.']]);
      await page.keyboard.press('Enter');
      for (let i = 0; i < 9; i++) await page.keyboard.press('ArrowDown');
      const read = await page.evaluate(() => { const row = document.querySelector('.find-row.on')!, rect = row.getBoundingClientRect(), box = document.getElementById('meeting-menu')!.getBoundingClientRect();
        return { name: row.querySelector('.find-name')!.textContent, seen: rect.top >= box.top && rect.bottom <= box.bottom, named: document.getElementById('meeting-search')!.getAttribute('aria-activedescendant') === row.id }; });
      assert.deepEqual(read, { name: 'Customer call 1', seen: true, named: true }, 'the arrows reach what can only be read');
      await page.keyboard.press('Enter');
      assert.deepEqual([await page.locator('#meeting-title').textContent(), await menu.isVisible()], ['Spring launch', true]);
      await shot('5-recording');
      await field.fill('river walk'); await found(13);
      assert.deepEqual(await rows.evaluateAll(all => all.filter(r => r.getAttribute('aria-disabled') === 'false').map(r => r.querySelector('.find-name')!.textContent)), ['Spring launch']);
      await page.keyboard.press('Enter'); await position('Line 1 of 30');
      await page.locator('#stop').click(); await page.locator('#stop').waitFor({ state: 'hidden' });
      assert.equal(await page.locator('.find-row[aria-disabled="true"]').count(), 0, 'after it stops they open again');
      if (compact) assert.equal(await page.locator('#ctab-live').getAttribute('aria-selected'), 'true');
      assert.equal(app.store.meeting(last).title, 'Spring launch');
      console.log(`PASS ${width}`);
    } catch (error) { await shot('failed').catch(() => {}); throw error; }
    finally { await context.close(); await app.close(); await rm(directory, { recursive: true, force: true }); }
  }
  assert.deepEqual(errors, []);
  await writeFile(join(out, 'index.md'), '# Search all meetings\n\n' + screenshots.map(s => `- ${s}`).join('\n') + '\n');
} finally { await browser?.close(); }
