// Item links in the real page (right-pane redesign §4–§5), with fictional data and no model calls: a notes run that is given the
// meeting's Board cards (scripted), a confirmed project item linked to a bullet and its card, and a waiting suggestion whose
// bullet is a Board card. Checked at 1280 and 390 px: the card and the bullet carry the item's tag; a tag opens Project with the
// item outlined and focused; the suggestion names its Board card, and that time opens the Board at the card; every tag and time
// is a 44 px target; small Board cards (no quote; the text jumps to its line); the after-meeting checklist (where it sits, its
// lines, "N to review" opening the suggestions, folding when all is done); no count on the Project tab; no console errors.
// Usage: node --experimental-strip-types scripts/item-links-check.ts [outDir]
import './check-env.ts';
import { checkSizes } from './check-sizes.ts';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { startServer } from '../src/server.ts';
import { dashboardSetup } from '../test/helpers/dashboard-setup.ts';
import { MeetingStore } from '../src/store.ts';
import { Memory } from '../src/memory.ts';
import { Proposals, sourcesFromNotes } from '../src/proposals.ts';
import type { NotesRecord } from '../src/notes.ts';
import type { Recognition } from '../src/recognizer.ts';
import { testBrowser } from './test-browser.ts';

const out = resolve(process.argv[2] ?? 'artifacts/item-links');
await mkdir(out, { recursive: true });
const LINES = [
  'Let us look at the greenhouse sensors first, two of them stopped reporting on Monday.',
  'The humidity readings from bench four look far too high to me.',
  'Is the humidity sensor on bench four miscalibrated, or is the bench really that wet?',
  'We agreed to water the seedlings only in the morning from now on.',
  'Somebody should order two spare sensors before the end of the month.',
  'Priya will order the spare sensors this week.',
  'And who checks bench two?',
];
const recognition = (text: string): Recognition => ({ text, words: [], backend: 't', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, timestampKind: 'none', retries: 0 });
const directory = await mkdtemp(join(tmpdir(), 'item-links-'));
let meetingId = '', silentId = '', laterId = '';
{
  const store = new MeetingStore(directory);
  // A recording whose speech came out empty (silence): audio, no transcript.
  const silent = store.createMeeting('Silent recording');
  silentId = silent.id;
  for (let i = 0; i < 3; i++) store.completeChunk((await store.addPcm(silent.id, 'mic:t', i, i * 30_000, 16000, Buffer.alloc(16000 * 4))).id, recognition(''));
  // A later meeting of the same project, where the first meeting's plan answer is listed with the other suggestions.
  laterId = store.createMeeting('Bench follow-up').id;
  const meeting = store.createMeeting('Greenhouse check-in');
  meetingId = meeting.id;
  for (const [i, line] of LINES.entries()) {
    const chunk = await store.addPcm(meeting.id, 'mic:t', i, i * 30_000, 16000, Buffer.alloc(16000 * 4, i + 1));
    store.completeChunk(chunk.id, recognition(line));
  }
  // The live Board's cards: a question on line 3 and an action on lines 5–6.
  const segments = store.visibleSegments(meeting.id, Date.now());
  const line = (n: number) => ({ id: segments[n - 1].id, revision: segments[n - 1].revision, startMs: segments[n - 1].startMs, endMs: segments[n - 1].endMs, text: LINES[n - 1], originalText: LINES[n - 1] });
  const card = (id: string, type: string, text: string, lines: number[]) => ({ id, type, text, confidence: 'high', materials: false, nonProject: false,
    firstMs: line(lines[0]).startMs, createdAt: 0, dismissed: false, attempts: [],
    occurrences: [{ scanId: 's1', lines: lines.map(line), quote: LINES[lines[0] - 1], matched: 'corrected', publishedAt: 0, glossaryVersion: null }] });
  await mkdir(join(directory, 'board'), { recursive: true });
  await writeFile(join(directory, 'board', `${meeting.id}.json`), JSON.stringify({ version: 1, meetingId: meeting.id, covered: {}, autoUsed: 0, scans: [], lastScanAt: null, preset: 'discussion',
    cards: [card('card-question', 'question', 'Is the bench four humidity sensor miscalibrated?', [3]), card('card-action', 'action', 'Order two spare sensors.', [5, 6])] }));
  store.close();
}
// The scripted notes run names the question card it was given (C1); the action is matched by its lines.
let notesInput = '';
const notes = async (call: { inputPath: string }) => {
  // The same scripted runner also answers the memory run (whose input is not a transcript).
  const input = await readFile(call.inputPath, 'utf8');
  if (input.startsWith('<<<TRANSCRIPT DATA') && input.includes('Board cards')) notesInput = input; // the parts that can name a card
  const item = (text: string, n: number, cards: string[] = []) => ({ text, cites: [`S${n}`], quote: LINES[n - 1], cards });
  return { model: 'scripted', text: JSON.stringify({
    title: 'Greenhouse check-in',
    summary: [{ text: 'Two greenhouse sensors stopped reporting.', cites: ['S1'], quote: LINES[0] }],
    decisions: [item('Water the seedlings only in the morning.', 4)],
    actions: [item('Order two spare sensors before the end of the month.', 5)],
    // Two adjacent short bullets, each with a tag: their 44 px targets must not overlap.
    openQuestions: [item('Is the bench four humidity sensor miscalibrated?', 3, ['C1']), item('Who checks bench two?', 7)],
    otherMatters: [], otherTalk: [],
  }) };
};
await dashboardSetup(directory);
const app = await startServer({ directory, port: 0, recognizer: null, drafts: null, quick: null, heavy: null, notes: notes as never, actions: null, board: null });
const results: string[] = [];
const check = (name: string, ok: boolean, detail = '') => { results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? ` — ${detail}` : ''}`); return ok; };
let browser: Browser | undefined;
try {
  const cookie = (await fetch(app.url)).headers.get('set-cookie')!.split(';')[0];
  const call = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(`${app.url}${path}`, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: app.url }, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
    return data;
  };
  const project = await call('/api/projects', 'POST', { name: 'Greenhouse', repoPath: null, fromMeetingId: meetingId });
  await call(`/api/meetings/${laterId}/project`, 'POST', { projectId: project.id });
  await call(`/api/meetings/${meetingId}/notes`, 'POST', {});
  let record: NotesRecord | null = null;
  for (let i = 0; i < 100 && !record; i++) { record = (await call(`/api/meetings/${meetingId}/notes`)).notes; if (!record) await new Promise(r => setTimeout(r, 100)); }
  if (!record) throw new Error('The scripted notes were not written.');
  check('the notes run is given the open Board cards', /^C1 \[question\] Is the bench four humidity sensor miscalibrated\? \(S3\)$/m.test(notesInput) && /^C2 \[action\] Order two spare sensors\. \(S5, S6\)$/m.test(notesInput), notesInput.slice(-300));
  check('bullets keep their cards (named, and matched by lines)', JSON.stringify([record.notes.openQuestions[0].cards, record.notes.actions[0].cards, record.notes.decisions[0].cards]) === JSON.stringify([['card-question'], ['card-action'], undefined]),
    JSON.stringify([record.notes.openQuestions[0].cards, record.notes.actions[0].cards]));
  // The user's Yes on the question (as proposals.ts records it), and a waiting "New to-do" from the action bullet.
  const memory = new Memory(app.store);
  const [question, action] = ['openQuestions', 'actions'].map(section => sourcesFromNotes(record!).find(s => s.section === section)!);
  memory.apply(project.id, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'create', type: 'question', text: question.text, confirmed: true, source: question.source }] });
  const second = sourcesFromNotes(record).filter(s => s.section === 'openQuestions')[1];
  memory.apply(project.id, { requestId: randomUUID(), actor: 'user', changes: [{ op: 'create', type: 'question', text: second.text, confirmed: true, source: second.source }] });
  new Proposals(app.store, memory, { clock: Date.now } as never).propose(project.id, 'item-links', [{ key: action.key, source: action.source, sourceText: action.text, section: 'actions',
    kind: 'new', lane: 'ok', flags: [], alternatives: [], reason: '', targets: {}, summary: `New to-do: ${action.text}`,
    changes: [{ op: 'create', type: 'todo', text: action.text, source: action.source }] }] as never, {});
  // propose() is the file-capture path; a meeting's run records its meeting, which groups the row under "This meeting".
  app.store.db.prepare("UPDATE memory_proposals SET meetingId=? WHERE run='item-links'").run(meetingId);
  // A plan's checked answer to Q-1 (right-pane redesign §6.4), as the server makes it after a plan is published. This meeting has
  // no real plan, so the next change (the Yes below) withdraws it again: made anew for each size.
  const seedAnswer = (n: string) => {
    const answerSource = { kind: 'planAnswer' as const, meetingId, run: 'run-gone', version: 1, plan: 'p1', answerHash: '0123456789abcdef' };
    new Proposals(app.store, memory, { clock: Date.now } as never).syncPlanAnswers(project.id, meetingId, [{ key: `planAnswer:check:${n}`, source: answerSource,
      sourceText: 'Yes: bench four reads 9 points high against the reference meter.', section: null, kind: 'update', lane: 'ok', flags: [], alternatives: [], reason: '',
      targets: { 'Q-1': memory.items(project.id).find(i => i.id === 'Q-1')!.version }, summary: 'Q-1 answered',
      changes: [{ op: 'answer', item: 'Q-1', text: 'Yes: bench four reads 9 points high against the reference meter.', source: answerSource }] }] as never);
  };

  browser = await chromium.launch({ executablePath: testBrowser(), headless: true });
  for (const size of checkSizes([{ name: '1280', width: 1280, height: 900 }, { name: '390', width: 390, height: 844 }], size => size.name)) {
    const t = `@${size.name}`;
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height } });
    await context.addInitScript(id => { localStorage.setItem('meeting-id', id); localStorage.setItem('right-tab', 'board'); localStorage.setItem('compact-tab', 'board'); }, meetingId);
    seedAnswer(size.name);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    try {
      await page.goto(app.url);
      const compact = size.width < 900;
      const tab = (name: string) => page.locator(compact ? `#ctab-${name}` : `#tab-${name}`);
      await tab('board').click();
      // The Board: the question card has Q-1; the action card (only suggested) has no tag.
      const cardTag = page.locator('[data-card="card-question"] .card-tags .item-tag');
      await cardTag.waitFor({ timeout: 10_000 });
      check(`${t}: the linked card carries its item's tag`, (await cardTag.innerText()) === 'Q-1' && await page.locator('[data-card="card-action"] .item-tag').count() === 0);
      await sized(page, `${t}: card tag`, cardTag);
      await page.screenshot({ path: join(out, `board-${size.name}.png`) });
      await cardTag.click();
      await opened(page, t, 'card tag');
      // Notes: the bullet has the same tag, which opens the same item.
      await tab('notes').click();
      const noteTag = page.locator('#notes-body .note-tags .item-tag', { hasText: 'Q-1' });
      await noteTag.waitFor({ timeout: 10_000 });
      await page.locator('#notes-body .note-tags .item-tag', { hasText: 'Q-2' }).waitFor({ timeout: 10_000 });
      // Each tag's 44 px target stays inside its own bullet, so a click near its edge never opens the next bullet's item; and where it
      // reaches up over the line above in its own bullet (Q-1 wraps), a click on a word there is the word's.
      // (Waits up to 3 s for the tab to settle; an overlap stays, so a real one still fails.)
      const measure = () => [...document.querySelectorAll('#notes-body .note-tags .item-tag')].map(tag => {
        const r = tag.getBoundingClientRect(), item = tag.closest('li')!, li = item.getBoundingClientRect(), x = r.left + r.width / 2;
        const at = (px: number, y: number) => document.elementFromPoint(px, y);
        const words = [...item.querySelectorAll('.note-sentence')].flatMap(s => [...s.getClientRects()].map(w => ({ s, w })))
          .filter(({ w }) => w.right > r.left + 2 && w.left < r.right - 2 && w.bottom > r.top + 2 && w.top < r.bottom - 2);
        const wordsWin = words.every(({ s, w }) => at((Math.max(w.left, r.left) + Math.min(w.right, r.right)) / 2, (Math.max(w.top, r.top) + Math.min(w.bottom, r.bottom)) / 2)?.closest('.note-sentence') === s);
        return { tag: tag.textContent, w: r.width, h: r.height, inside: r.top >= li.top - 0.5 && r.bottom <= li.bottom + 0.5,
          edges: at(x, r.top + r.height / 2)?.closest('.item-tag') === tag && at(x, r.bottom - 1)?.closest('.item-tag') === tag, overWords: words.length, wordsWin };
      });
      const fine = (list: ReturnType<typeof measure>) => list.length === 2 && list.every(x => x.w >= 43.5 && x.h >= 43.5 && x.inside && x.edges && x.wordsWin)
        && list.some(x => x.tag === 'Q-1' && x.overWords > 0); // Q-1's bullet wraps at both sizes, so its target reaches over words
      const settled = await page.waitForFunction(`(${fine.toString()})((${measure.toString()})())`, undefined, { timeout: 3000 }).then(() => true, () => false);
      check(`${t}: Notes tags are 44 px targets inside their own bullets`, settled, JSON.stringify(await page.evaluate(measure)));
      await page.screenshot({ path: join(out, `notes-${size.name}.png`) });
      await noteTag.click();
      await opened(page, t, 'notes tag');
      // Project: the waiting suggestion names its Board card; that time opens the Board at the card.
      await page.locator('#sugg-toggle').click();
      const row = page.locator('#ok-rows [data-row^="proposal:"]').first();
      await row.waitFor();
      const evidence = await row.locator('.ok-evidence').innerText();
      check(`${t}: the suggestion shows its Board card, in this meeting's group`, /also the Board card 02:00/.test(evidence)
        && await row.locator('xpath=ancestor::section[contains(@class, "ok-group")]').getAttribute('data-group') !== 'files', evidence);
      const time = row.locator('.ok-evidence button.card-time', { hasText: '02:00' }).last();
      await sized(page, `${t}: card time in a suggestion`, time);
      await page.screenshot({ path: join(out, `suggestion-${size.name}.png`) });
      await time.click();
      await page.locator('[data-card="card-action"]').waitFor({ state: 'visible' });
      check(`${t}: the card time opens the Board at the card`, await page.locator(compact ? '#ctab-board[aria-selected="true"]' : '#tab-board[aria-selected="true"]').count() === 1
        && await page.evaluate(() => { const r = document.querySelector('[data-card="card-action"]')!.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })
        && await page.evaluate(() => document.activeElement?.getAttribute('data-card')) === 'card-action');
      // The plan's answer: "Mark Q-1 answered?", the answer itself, and "from the plan · sources ›", which opens Plans.
      await tab('project').click();
      const answerRow = page.locator('#ok-rows [data-row^="proposal:"]', { hasText: 'Mark Q-1 answered?' });
      await answerRow.waitFor({ timeout: 10_000 });
      const answerText = await answerRow.innerText();
      check(`${t}: a plan's answer asks to mark the question answered, with the answer and its plan`, /bench four reads 9 points high/.test(answerText)
        && /from the plan · sources ›/.test(answerText.replace(/\s+/g, ' ')) && !/Proposed:/.test(answerText), answerText);
      const sources = answerRow.locator('button.plan-sources');
      await sized(page, `${t}: sources ›`, sources);
      await page.screenshot({ path: join(out, `plan-answer-${size.name}.png`) });
      await sources.click();
      check(`${t}: sources › opens Plans`, await page.locator(compact ? '#ctab-plans[aria-selected="true"]' : '#tab-plans[aria-selected="true"]').waitFor({ timeout: 5000 }).then(() => true, () => false));
      // Yes on the suggestion: the card gets the new to-do's tag without a reload; Undo takes it away again.
      await tab('project').click();
      if (!(await page.locator('#ok-rows').isVisible())) await page.locator('#sugg-toggle').click();
      await page.locator('#ok-rows [data-row^="proposal:"] [data-focus^="accept:"]').first().click();
      const actionTag = page.locator('[data-card="card-action"] .card-tags .item-tag');
      await tab('board').click();
      check(`${t}: after Yes the card carries the new to-do's tag`, await actionTag.waitFor({ timeout: 10_000 }).then(async () => /^T-\d+$/.test(await actionTag.innerText()), () => false));
      await tab('project').click();
      await page.locator('#ok-rows [data-focus^="undo:"]').first().click();
      await page.locator('#ok-rows [data-row^="proposal:"] [data-focus^="accept:"]').first().waitFor({ timeout: 10_000 });
      await tab('board').click();
      check(`${t}: after Undo the tag is gone`, await actionTag.waitFor({ state: 'detached', timeout: 10_000 }).then(() => true, () => false));
      // Small cards (§7): no quote; the text is a 44 px button that jumps to its line in the transcript.
      await tab('board').click();
      const jump = page.locator('[data-card="card-action"] .card-jump');
      await sized(page, `${t}: card text`, jump);
      check(`${t}: Board cards show no quote and no stage label`, await page.locator('#board-cards .board-card .note-quote, #board-cards .board-card .action-state').count() === 0);
      await page.screenshot({ path: join(out, `cards-${size.name}.png`) });
      await jump.click();
      check(`${t}: the card text jumps to its line`, await page.locator('#transcript span.cited', { hasText: 'order two spare sensors' }).waitFor({ timeout: 5000 }).then(() => true, () => false)
        && (!compact || await page.locator('#ctab-live[aria-selected="true"]').count() === 1));
      // The checklist (§7): above the tabs, or at the top of the Board tab when compact; Notes done, Project counting what waits.
      await tab('board').click();
      const list = page.locator('#after-meeting');
      await list.waitFor({ timeout: 10_000 });
      const placed = await page.evaluate(narrow => {
        const box = document.getElementById('after-meeting')!;
        return narrow ? box.parentElement?.id === 'board-panel' && box.parentElement.firstElementChild === box
          : box.parentElement?.id === 'board-pane' && box.nextElementSibling?.classList.contains('pane-head') === true;
      }, compact);
      const rows = await list.locator('.checklist-row').evaluateAll(nodes => nodes.map(n => `${(n as HTMLElement).dataset.step}:${n.querySelector('.checklist-note, .button')?.textContent}`));
      check(`${t}: the checklist sits ${compact ? 'at the top of the Board tab' : 'above the tabs'} with Notes done and Project to review`, placed
        && JSON.stringify(rows) === JSON.stringify(['notes:done', 'project:1 to review']), JSON.stringify([placed, rows]));
      check(`${t}: the Project tab shows no count`, await page.locator('#project-badge:not([hidden]), #cproject-badge:not([hidden])').count() === 0);
      const edges = await page.evaluate(() => {
        const box = document.getElementById('after-meeting')!.getBoundingClientRect(), card = document.querySelector('#board-cards .board-card')!.getBoundingClientRect();
        return [Math.round(box.left - card.left), Math.round(box.right - card.right)];
      });
      check(`${t}: the checklist lines up with the cards`, edges.every(d => Math.abs(d) <= 1), JSON.stringify(edges));
      await page.screenshot({ path: join(out, `checklist-${size.name}.png`) });
      await sized(page, `${t}: checklist label`, list.locator('.checklist-label').first());
      await list.locator('[data-step="project"] .button').click();
      check(`${t}: "to review" opens the suggestions in Project`, await page.locator(compact ? '#ctab-project[aria-selected="true"]' : '#tab-project[aria-selected="true"]').count() === 1
        && await page.locator('#ok-rows').isVisible());
      if (!compact) {
        await page.locator('#after-meeting [data-step="notes"] .checklist-label').click();
        check(`${t}: a checklist label opens its tab`, await page.locator('#tab-notes[aria-selected="true"]').count() === 1);
      }
      check(`${t}: no console errors`, errors.length === 0, errors.join(' | '));
    } catch (error) {
      check(`${t}: ran to the end`, false, (error as Error).message.split('\n')[0]);
      await page.screenshot({ path: join(out, `error-${size.name}.png`) }).catch(() => {});
    } finally { await context.close(); }
  }
  // A recording with no transcribed speech has nothing to write notes from: no list.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(id => { localStorage.setItem('meeting-id', id); localStorage.setItem('right-tab', 'board'); }, silentId);
    const page = await context.newPage();
    try {
      await page.goto(app.url);
      // Its transcript says so (not "Waiting for transcribed speech…": nothing more is coming). This server has no speech
      // recognizer, so Continue is disabled and the line names no button.
      await page.locator('#transcript .empty', { hasText: /^This recording was silent\.$/ }).waitFor({ timeout: 10_000 });
      await page.waitForTimeout(3500); // past one poll
      check('silent recording: no after-meeting list', await page.locator('#after-meeting').isHidden());
    } catch (error) {
      check('silent recording: ran to the end', false, (error as Error).message.split('\n')[0]);
    } finally { await context.close(); }
  }
  // The checklist keeps the focus when the window crosses 900 px (it moves between the Board pane's head and the Board tab).
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(id => { localStorage.setItem('meeting-id', id); localStorage.setItem('right-tab', 'board'); localStorage.setItem('compact-tab', 'board'); }, meetingId);
    const page = await context.newPage();
    try {
      await page.goto(app.url);
      const button = page.locator('#after-meeting [data-step="project"] .button');
      await button.waitFor({ timeout: 10_000 });
      await button.focus();
      const focused = () => page.evaluate(() => document.activeElement?.closest('#after-meeting [data-step="project"]') !== null && document.activeElement?.classList.contains('button') === true);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForFunction(() => document.getElementById('after-meeting')?.parentElement?.id === 'board-panel');
      const narrow = await focused();
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.waitForFunction(() => document.getElementById('after-meeting')?.parentElement?.id === 'board-pane');
      check('resize across 900 px: the checklist button keeps the focus both ways', narrow && await focused(), JSON.stringify([narrow, await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))]));
    } catch (error) {
      check('resize across 900 px: ran to the end', false, (error as Error).message.split('\n')[0]);
    } finally { await context.close(); }
  }
  // A plan answer from an earlier meeting of the project: "sources ›" opens that meeting on its Plans tab.
  for (const size of checkSizes([{ name: '1280', width: 1280, height: 900 }, { name: '390', width: 390, height: 844 }], size => size.name)) {
    const t = `earlier meeting @${size.name}`, compact = size.width < 900;
    const context = await browser.newContext({ viewport: { width: size.width, height: size.height } });
    await context.addInitScript(id => { localStorage.setItem('meeting-id', id); localStorage.setItem('right-tab', 'project'); localStorage.setItem('compact-tab', 'project'); }, laterId);
    seedAnswer(`later-${size.name}`);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    try {
      await page.goto(app.url);
      await page.locator(compact ? '#ctab-project' : '#tab-project').click();
      await page.locator('#sugg-toggle').waitFor({ timeout: 10_000 });
      if (!(await page.locator('#ok-rows').isVisible())) await page.locator('#sugg-toggle').click();
      const answerRow = page.locator('#ok-rows [data-row^="proposal:"]', { hasText: 'Mark Q-1 answered?' });
      await answerRow.waitFor({ timeout: 10_000 });
      const text = (await answerRow.innerText()).replace(/\s+/g, ' ');
      check(`${t}: the answer names its meeting, with sources ›`, /from the plans of Greenhouse check-in · sources ›/.test(text), text);
      const sources = answerRow.locator('button.plan-sources');
      await sources.waitFor({ state: 'visible' });
      await sized(page, `${t}: sources ›`, sources);
      await sources.click();
      const switched = await page.locator('#meeting-title', { hasText: 'Greenhouse check-in' }).waitFor({ timeout: 5000 }).then(() => true, () => false);
      check(`${t}: sources › opens that meeting on its Plans tab`, switched
        && await page.locator(compact ? '#ctab-plans[aria-selected="true"]' : '#tab-plans[aria-selected="true"]').waitFor({ timeout: 5000 }).then(() => true, () => false));
      // This answer's plan is not in that meeting's plans (seeded): the focus stays on the Plans tab, not lost with the button.
      check(`${t}: the focus is on the Plans tab`, await page.waitForFunction(id => document.activeElement?.id === id, compact ? 'ctab-plans' : 'tab-plans', { timeout: 5000 }).then(() => true, () => false),
        String(await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 80))));
      check(`${t}: no console errors`, errors.length === 0, errors.join(' | '));
    } catch (error) {
      check(`${t}: ran to the end`, false, (error as Error).message.split('\n')[0]);
      await page.screenshot({ path: join(out, `error-earlier-${size.name}.png`) }).catch(() => {});
    } finally { await context.close(); }
  }
  // Rewritten notes match the waiting suggestion with another card after its row was drawn: Add is refused, and the row
  // (redrawn with the current card) says why.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(id => { localStorage.setItem('meeting-id', id); localStorage.setItem('right-tab', 'project'); }, meetingId);
    const page = await context.newPage();
    const setCard = (id: string, card: { id: string; startMs: number }) => {
      const row = app.store.db.prepare('SELECT payload FROM memory_proposals WHERE id=?').get(id) as { payload: string };
      const payload = JSON.parse(row.payload);
      payload.source.cards = [card];
      app.store.db.prepare('UPDATE memory_proposals SET payload=? WHERE id=?').run(JSON.stringify(payload), id);
    };
    try {
      const waiting = (await call(`/api/projects/${project.id}/proposals`)).proposals.find((p: any) => p.source.kind === 'meeting' && p.source.cards?.length);
      const original = waiting.source.cards[0];
      setCard(waiting.id, { id: 'card-question', startMs: original.startMs - 60_000 });
      await page.goto(app.url);
      await page.locator('#sugg-toggle').waitFor({ timeout: 10_000 });
      if (!(await page.locator('#ok-rows').isVisible())) await page.locator('#sugg-toggle').click();
      const row = page.locator(`#ok-rows [data-row="proposal:${waiting.id}"]`);
      await row.locator('.ok-evidence', { hasText: 'also the Board card 01:00' }).waitFor({ timeout: 10_000 });
      setCard(waiting.id, original);
      await row.locator('[data-focus^="accept:"]').click();
      const said = await row.locator('.inline-error', { hasText: 'now names other Board cards' }).waitFor({ timeout: 5000 }).then(() => true, () => false);
      check('changed cards: Add is refused and the row says why, showing the current card', said
        && /also the Board card 02:00/.test(await row.locator('.ok-evidence').innerText()), await row.innerText().catch(() => ''));
    } catch (error) {
      check('changed cards: ran to the end', false, (error as Error).message.split('\n')[0]);
    } finally { await context.close(); }
  }
  // The seeded answer goes again (as a sync with no plan would take it): the next steps answer every suggestion left.
  new Proposals(app.store, memory, { clock: Date.now } as never).syncPlanAnswers(project.id, meetingId, []);
  // All done while you watch: the list stays open (nothing moves under the pointer) with its Fold link; Fold folds it.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(id => { localStorage.setItem('meeting-id', id); localStorage.setItem('right-tab', 'board'); }, meetingId);
    const page = await context.newPage();
    try {
      await page.goto(app.url);
      await page.locator('#after-meeting .checklist-row[data-step="project"] .button').waitFor({ timeout: 10_000 });
      const tabsBefore = await page.locator('#tab-board').boundingBox();
      for (const p of (await call(`/api/projects/${project.id}/proposals`)).proposals) await call(`/api/projects/${project.id}/proposals/${p.id}/reject`, 'POST', {});
      const reviewed = await page.locator('#after-meeting .checklist-row[data-step="project"] .checklist-note', { hasText: 'reviewed' }).waitFor({ timeout: 15_000 }).then(() => true, () => false);
      await page.waitForTimeout(3500); // one more poll
      const tabsAfter = await page.locator('#tab-board').boundingBox();
      check('done while watching: the list stays open and the tabs stay put', reviewed && await page.locator('#after-meeting .checklist-folded').count() === 0
        && tabsBefore?.y === tabsAfter?.y, `${reviewed} ${tabsBefore?.y} → ${tabsAfter?.y}`);
      await page.locator('#after-meeting .checklist-head button', { hasText: 'Fold' }).click();
      check('done while watching: Fold folds it', await page.locator('#after-meeting .checklist-folded').waitFor({ timeout: 5_000 }).then(() => true, () => false));
    } catch (error) {
      check('done while watching: ran to the end', false, (error as Error).message.split('\n')[0]);
    } finally { await context.close(); }
  }
  // Opened when all is done: the checklist folds to one grey line, which unfolds.
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(id => { localStorage.setItem('meeting-id', id); localStorage.setItem('right-tab', 'board'); }, meetingId);
    const page = await context.newPage();
    try {
      await page.goto(app.url);
      const folded = page.locator('#after-meeting .checklist-folded');
      const ok = await folded.waitFor({ timeout: 10_000 }).then(() => true, () => false);
      check('all done: the checklist folds to "After the meeting · all done ›"', ok && (await folded.innerText()).trim() === 'After the meeting · all done ›');
      if (ok) {
        await sized(page, 'the folded checklist', folded);
        await page.screenshot({ path: join(out, 'checklist-folded.png') });
        await folded.click();
        const rows = await page.locator('#after-meeting .checklist-row').evaluateAll(nodes => nodes.map(n => `${(n as HTMLElement).dataset.step}:${n.querySelector('.checklist-note, .button')?.textContent}`));
        check('all done: unfolded, every line is done or reviewed', JSON.stringify(rows) === JSON.stringify(['notes:done', 'project:reviewed']), JSON.stringify(rows));
      }
    } finally { await context.close(); }
  }
} finally {
  await browser?.close().catch(() => {});
  await app.close();
  await rm(directory, { recursive: true, force: true });
}

/** A tag or time is a 44×44 px target. A refresh can redraw the row between finding and measuring it (#119): find, check
 * and measure in one step in the page, retried by Playwright until it holds or 10 s pass. */
async function sized(_page: Page, name: string, target: ReturnType<Page['locator']>) {
  let error = '';
  const ok = await target.waitForFunction(element => {
    if (!element.isConnected || getComputedStyle(element).visibility !== 'visible') return false;
    const r = element.getBoundingClientRect();
    return r.width >= 43.5 && r.height >= 43.5;
  }, undefined, { timeout: 10_000 }).then(() => true, (e: unknown) => { error = (e instanceof Error ? e.message : String(e)).split('\n')[0]!; return false; });
  const box = ok ? null : await target.evaluate(element => {
    const r = element.getBoundingClientRect();
    return { width: r.width, height: r.height, connected: element.isConnected, visibility: getComputedStyle(element).visibility };
  }, undefined, { timeout: 500 }).catch(() => null);
  check(`${name} is at least 44×44 px`, ok, ok ? '' : JSON.stringify({ error, box }));
}
/** Project is shown with Q-1 outlined and its text focused. */
async function opened(page: Page, t: string, what: string) {
  const ok = await page.waitForFunction(() => {
    const row = document.querySelector('#memory-lists .mem-row.outlined');
    return Boolean(row && row.querySelector('[data-focus="text:Q-1"]') && document.activeElement?.getAttribute('data-focus') === 'text:Q-1');
  }, undefined, { timeout: 5000 }).then(() => true, () => false);
  check(`${t}: the ${what} opens Project with Q-1 outlined and focused`, ok);
  if (ok) await page.screenshot({ path: join(out, `project-${what.replace(/\s/g, '-')}-${t.slice(1)}.png`) });
}

const failed = results.filter(r => r.startsWith('FAIL'));
console.log(results.join('\n'));
console.log(`${results.length - failed.length}/${results.length} passed · screenshots in ${out}`);
process.exitCode = failed.length ? 1 : 0;
