// Fictional meeting only; headless disposable Chromium and loopback-only requests.
// A width change rewraps every paragraph: the transcript keeps the reader's line, or the live bottom, in the same frame.
import './check-env.ts';
import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright-core';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startServer } from '../src/server.ts';
import { dashboardSetup } from '../test/helpers/dashboard-setup.ts';

const out = resolve(process.argv[2] ?? 'artifacts/transcript-resize');
await mkdir(out, { recursive: true });
const directory = await mkdtemp(join(tmpdir(), 'transcript-resize-'));
const lineText = (i: number) => `Fictional line ${i + 1}: we compare the shipping quotes, agree who calls the supplier on Friday, and note that the spare parts list needs one more check before the order goes out next week.`;
// Scripted notes: one summary sentence citing line 5, far above where the reader is.
const empty = { summary: [], decisions: [], actions: [], openQuestions: [], otherMatters: [], otherTalk: [] };
const notes = async () => ({ model: 'scripted', text: JSON.stringify({ title: 'Fictional planning', ...empty,
  summary: [{ text: 'The supplier call is on Friday.', cites: ['S5'], quote: 'agree who calls the supplier on Friday' }] }) });
const app = await startServer({ directory, port: 0, setup: await dashboardSetup(directory, true), recognizer: null, drafts: null, quick: null, heavy: null, board: null, notes, actions: null });
const result = (text: string) => ({ text, words: [], backend: 'scripted', computeMs: 1, decodeMs: 1, audioSeconds: 4, processRssBytes: 0, timestampKind: 'none' as const });
const passed: string[] = [], failures: string[] = [];
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); passed.push(name); console.log(`PASS ${name}`); } catch (error) { failures.push(`${name}: ${(error as Error).message}`); console.error(`FAIL ${failures.at(-1)}`); }
}
// Measured one frame later: the resize frame runs rAF callbacks before layout and ResizeObserver, so the frame after it
// shows what was painted.
const nextFrame = 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))';
/** The character at the start of the top visible line: its segment, offset and how far below the top its line sits. */
async function topLine(page: Page) {
  await page.evaluate(nextFrame);
  return page.evaluate(() => {
    const box = document.getElementById('transcript')!.getBoundingClientRect();
    const column = document.querySelector('#transcript .para p')!.getBoundingClientRect();
    // Probe a little lower if the point falls in the gap between two paragraphs (font metrics differ by machine).
    let caret: Range | null = null, line: HTMLElement | null = null;
    for (let dy = 12; dy < 80 && !line; dy += 4) {
      caret = document.caretRangeFromPoint(column.left + 2, box.top + dy);
      line = caret?.startContainer.parentElement?.closest<HTMLElement>('[data-id]') ?? null;
    }
    if (!caret || !line) throw new Error('no transcript line near the top');
    const prefix = document.createRange(); prefix.selectNodeContents(line); prefix.setEnd(caret.startContainer, caret.startOffset);
    caret.setEnd(caret.startContainer, Math.min(caret.startOffset + 1, (caret.startContainer as Text).length));
    return { id: line.dataset.id!, offset: prefix.toString().length, y: Math.round(caret.getBoundingClientRect().top - box.top) };
  });
}
/** Where a remembered character is now, relative to the transcript's top. */
async function lineY(page: Page, id: string, offset: number) {
  await page.evaluate(nextFrame);
  return page.evaluate(([id, offset]) => {
    const box = document.getElementById('transcript')!;
    const line = [...box.querySelectorAll<HTMLElement>('[data-id]')].find(n => n.dataset.id === id)!;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT); let left = offset, text;
    while ((text = walker.nextNode() as Text | null)) {
      if (left <= text.length) { const r = document.createRange(); r.setStart(text, left); r.setEnd(text, Math.min(left + 1, text.length)); return Math.round(r.getBoundingClientRect().top - box.getBoundingClientRect().top); }
      left -= text.length;
    }
    return NaN;
  }, [id, offset] as const);
}
/** Pixels between the transcript's bottom and the end of its content, measured in the frame after a resize. */
async function fromBottom(page: Page) {
  await page.evaluate(nextFrame);
  return page.evaluate(() => { const box = document.getElementById('transcript')!; return box.scrollHeight - box.clientHeight - box.scrollTop; });
}
try {
  const meeting = app.store.createMeeting('Fictional planning meeting');
  const addLine = async (i: number) => {
    const c = await app.store.addPcm(meeting.id, 'mic:fiction', i, i * 20000, 16000, Buffer.alloc(64000));
    app.store.completeChunk(c.id, result(lineText(i)));
  };
  for (let i = 0; i < 90; i++) await addLine(i);
  const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
  const made = await fetch(`${app.url}/api/meetings/${meeting.id}/notes`, { method: 'POST', headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }, body: '{}' });
  assert.ok(made.ok, await made.text());
  for (let tries = 0; ; tries++) { // the notes job runs in the background
    const body = await (await fetch(`${app.url}/api/meetings/${meeting.id}/notes`, { headers: { Cookie: cookie } })).json();
    if (body.notes) break;
    if (tries > 100) throw new Error(`notes never arrived: ${JSON.stringify(body).slice(0, 300)}`);
    await new Promise(r => setTimeout(r, 50));
  }
  browser = await chromium.launch({ executablePath: process.env.MEETING_TEST_CHROME, headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, serviceWorkers: 'block' });
  await context.addInitScript(id => localStorage.setItem('meeting-id', id), meeting.id);
  const page = await context.newPage(); page.setDefaultTimeout(8000);
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(app.url); await page.locator('.para[data-kind="final"]').nth(80).waitFor({ state: 'attached' });
  const transcript = page.locator('#transcript');

  await check('following live: a narrower or shorter window stays at the bottom in the same frame', async () => {
    await page.locator('#transcript').evaluate(box => { box.scrollTop = box.scrollHeight; });
    await page.waitForTimeout(300);
    for (const [width, height] of [[1000, 860], [1400, 860], [1280, 600], [960, 860], [1280, 860]]) {
      await page.setViewportSize({ width, height });
      const gap = await fromBottom(page); assert.ok(gap < 2, `${width}×${height}: ${gap} px from the bottom`);
    }
  });

  await check('reading: the same line stays at the top through width changes, the divider and the compact layout', async () => {
    await transcript.evaluate(box => { box.scrollTop = box.scrollHeight * 0.4; });
    await page.waitForTimeout(400); // the reader's scroll settles and is saved
    const before = await topLine(page);
    const same = async (what: string) => {
      const y = await lineY(page, before.id, before.offset);
      assert.ok(Math.abs(y - before.y) <= 2, `${what}: the top line moved from ${before.y} to ${y} px`);
    };
    for (const width of [1000, 1400, 960, 1180]) { await page.setViewportSize({ width, height: 860 }); await same(`${width} px`); }
    await page.locator('#divider').focus();
    for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowLeft');
    await same('board widened with the divider');
    await page.setViewportSize({ width: 700, height: 860 }); await same('compact layout');
    await page.setViewportSize({ width: 1280, height: 860 }); await same('back to two panes');
    // Another tab and back: the transcript was hidden (display: none) and still opens at the same line.
    await page.setViewportSize({ width: 700, height: 860 });
    await page.locator('#ctab-board').click(); await page.locator('#ctab-live').click(); await same('Board tab and back');
  });

  await check('folding the right pane: drag or grip click folds, the edge bar opens by click or drag, the line stays, the choice is kept', async () => {
    await page.setViewportSize({ width: 1280, height: 860 });
    const divider = page.locator('#divider');
    const folded = () => page.locator('#board-pane').isHidden();
    const box = async () => (await divider.boundingBox())!;
    const width = async () => Math.round((await page.locator('#board-pane').boundingBox())!.width);
    const press = async (x: number, y: number, toX = x) => {
      await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(toX, y, { steps: 8 }); await page.mouse.up();
    };
    await transcript.evaluate(n => { n.scrollTop = n.scrollHeight * 0.4; }); await page.waitForTimeout(400);
    const before = await topLine(page);
    const open = await width();
    let b = await box();
    await press(b.x + 4, b.y + 40); // a click off the grip does nothing
    assert.ok(!(await folded()), 'a click off the grip folded the pane');
    await press(b.x + 4, b.y + b.height / 2, b.x + 6); // on the grip, with a 2 px wobble: still a click
    assert.ok(await folded(), 'a click on the grip did not fold the pane');
    const y = await lineY(page, before.id, before.offset);
    assert.ok(Math.abs(y - before.y) <= 2, `folding moved the top line from ${before.y} to ${y} px`);
    b = await box();
    assert.ok(Math.round(b.width) === 12 && Math.round(b.x + b.width) === 1280, `the folded bar is ${b.width} px wide at x ${b.x}`);
    assert.equal(await divider.getAttribute('aria-valuetext'), 'Board folded');
    assert.equal(await divider.getAttribute('aria-valuemin'), '0');
    await page.reload(); await page.locator('.para').first().waitFor();
    assert.ok(await folded(), 'a reload did not keep the pane folded');
    b = await box();
    await press(b.x + 6, b.y + 40); // anywhere on the bar
    assert.ok(!(await folded()) && Math.abs(await width() - open) <= 1, `the bar opened the pane at ${await width()} px, not the earlier ${open}`);
    b = await box();
    await press(b.x + 4, b.y + 40, 1279); // a drag to the right edge folds
    assert.ok(await folded(), 'a drag to the right edge did not fold the pane');
    b = await box();
    await press(b.x + 6, b.y + 40, 1280 - 520); // dragging the bar opens the pane at the pointer
    assert.ok(!(await folded()) && Math.abs(await width() - 512) <= 2, `dragging the bar opened the pane at ${await width()} px, expected about 512`);
    const chosen = await width();
    b = await box(); // a slow drag to the edge passes through the narrowest width; opening again restores the chosen one
    await page.mouse.move(b.x + 4, b.y + 40); await page.mouse.down(); await page.mouse.move(1279, b.y + 40, { steps: 60 }); await page.mouse.up();
    assert.ok(await folded(), 'a slow drag to the edge did not fold the pane');
    await divider.focus(); await page.keyboard.press('ArrowLeft');
    assert.ok(!(await folded()) && Math.abs(await width() - chosen) <= 1, `after a slow fold the pane opened at ${await width()} px, not ${chosen}`);
    b = await box(); // a press that moves only vertically past the slop is a drag, not a click
    await page.mouse.move(b.x + 4, b.y + b.height / 2); await page.mouse.down(); await page.mouse.move(b.x + 4, b.y + b.height / 2 + 30, { steps: 4 }); await page.mouse.up();
    assert.ok(!(await folded()), 'a vertical drag on the grip folded the pane');
    await divider.focus(); await page.keyboard.press(' ');
    assert.ok(await folded(), 'Space did not fold the pane');
    await page.setViewportSize({ width: 700, height: 860 }); await page.evaluate(nextFrame);
    await page.locator('#ctab-board').click();
    assert.ok(await page.locator('#board-panel').isVisible(), 'the compact Board tab is hidden while the wide pane is folded');
    await page.locator('#ctab-live').click();
    await page.setViewportSize({ width: 1280, height: 860 }); await page.evaluate(nextFrame);
    assert.ok(await folded() && await divider.isVisible(), 'back to two panes, the pane did not stay folded');
    await divider.focus(); await page.keyboard.press('Enter');
    assert.ok(!(await folded()), 'Enter did not open the folded pane');
  });

  await check('a note citation opened from the Notes tab in the compact layout stays on the cited line', async () => {
    await page.setViewportSize({ width: 700, height: 860 });
    await page.locator('#ctab-live').click();
    await transcript.evaluate(box => { box.scrollTop = box.scrollHeight * 0.6; }); await page.waitForTimeout(400);
    await page.locator('#ctab-notes').click();
    await page.locator('.note-sentence', { hasText: 'The supplier call is on Friday.' }).click();
    for (let frame = 0; frame < 3; frame++) {
      await page.evaluate(nextFrame);
      const shown = await page.evaluate(() => {
        const box = document.getElementById('transcript')!.getBoundingClientRect(), cited = document.querySelector('#transcript .cited')!.getBoundingClientRect();
        return cited.top >= box.top && cited.bottom <= box.bottom;
      });
      assert.ok(shown, `frame ${frame}: the cited line is off screen`);
    }
  });

  // Closed long after the reader's scroll, and right after it (while its save still waits for the 120 ms debounce).
  for (const wait of [400, 30]) await check(`closing the player ${wait} ms after scrolling near the bottom does not switch following on`, async () => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.locator('.listen-time').last().click(); await page.locator('#listen-close').waitFor();
    await page.waitForTimeout(300);
    await transcript.evaluate(box => { box.scrollTop = box.scrollHeight - box.clientHeight - 56; }); // reading: past the 48 px 'at the end' zone, within the player's 64 px
    await page.waitForTimeout(wait);
    await page.locator('#listen-close').click(); // the box grows by the player's height: scrollTop is clamped, not scrolled
    await page.waitForTimeout(300);
    const before = await topLine(page);
    const count = await page.locator('.para[data-kind="final"]').count();
    await addLine(wait === 400 ? 90 : 91);
    await page.waitForFunction(n => document.querySelectorAll('.para[data-kind="final"]').length > n, count);
    await page.waitForTimeout(200);
    const y = await lineY(page, before.id, before.offset);
    assert.ok(Math.abs(y - before.y) <= 2, `a new line moved the view from ${before.y} to ${y} px: following was switched on`);
  });

  await check('following ends without a scroll (a selection held while lines arrive): a resize keeps that spot, not an older one', async () => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await transcript.evaluate(box => { box.scrollTop = box.scrollHeight * 0.3; });
    await page.waitForTimeout(400); // an old place, saved here
    await page.locator('#jump').click(); await page.waitForTimeout(300);
    await page.locator('.para[data-kind="final"] p').last().evaluate(p => { const r = document.createRange(); r.selectNodeContents(p); getSelection()!.removeAllRanges(); getSelection()!.addRange(r); });
    const count = await page.locator('.para[data-kind="final"]').count();
    for (let i = 92; i < 100; i++) await addLine(i);
    await page.waitForFunction(n => document.querySelectorAll('.para[data-kind="final"]').length > n, count);
    await page.evaluate(() => getSelection()!.removeAllRanges()); await page.waitForTimeout(300);
    const before = await topLine(page);
    await page.setViewportSize({ width: 1000, height: 860 });
    const y = await lineY(page, before.id, before.offset);
    assert.ok(Math.abs(y - before.y) <= 2, `the top line moved from ${before.y} to ${y} px`);
    assert.deepEqual(errors, []);
  });
} finally {
  await browser?.close(); await app.close(); await rm(directory, { recursive: true, force: true });
}
await writeFile(join(out, 'report.json'), JSON.stringify({ passed, failures }, null, 2));
if (failures.length) { console.error(`${failures.length} failed`); process.exitCode = 1; }
else console.log(`PASS transcript keeps its place on resize (${passed.length} checks)`);
