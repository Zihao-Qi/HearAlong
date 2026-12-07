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
const app = await startServer({ directory, port: 0, setup: await dashboardSetup(directory, true), recognizer: null, drafts: null, quick: null, heavy: null, board: null });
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
    const caret = document.caretRangeFromPoint(column.left + 2, box.top + 12)!;
    const line = caret.startContainer.parentElement!.closest<HTMLElement>('[data-id]')!;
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
  for (let i = 0; i < 90; i++) {
    const c = await app.store.addPcm(meeting.id, 'mic:fiction', i, i * 20000, 16000, Buffer.alloc(64000));
    app.store.completeChunk(c.id, result(`Fictional line ${i + 1}: we compare the shipping quotes, agree who calls the supplier on Friday, and note that the spare parts list needs one more check before the order goes out next week.`));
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
    assert.deepEqual(errors, []);
  });
} finally {
  await browser?.close(); await app.close(); await rm(directory, { recursive: true, force: true });
}
await writeFile(join(out, 'report.json'), JSON.stringify({ passed, failures }, null, 2));
if (failures.length) { console.error(`${failures.length} failed`); process.exitCode = 1; }
else console.log(`PASS transcript keeps its place on resize (${passed.length} checks)`);
