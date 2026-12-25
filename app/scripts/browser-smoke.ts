import { piPackages } from './check-env.ts';
import { testBrowser } from './test-browser.ts';
import { checkAudio } from './check-audio.ts';
import { chromium, type Route } from 'playwright-core';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { startServer } from '../src/server.ts';
import { dashboardSetup } from '../test/helpers/dashboard-setup.ts';
import type { ActionRunner } from '../src/actions.ts';
import { LiveDrafts } from '../src/drafts.ts';

// Fictional lantern-workshop check; a generated WAV drives replay/capture with scripted speech and models.
piPackages(true);
const directory = await mkdtemp(join(tmpdir(), 'meeting-browser-'));
const materials = await mkdtemp(join(tmpdir(), 'meeting-browser-materials-'));
const outDir = resolve(process.argv[2] ?? 'artifacts/browser-smoke');
await mkdir(outDir, { recursive: true });
const audio = join(directory, 'synthetic-meeting.wav');
await checkAudio(audio);
const screenshot = join(outDir, 'dashboard.png');
// A scripted notes model: each item cites its own complete supporting sentence (no cloud call).
const notes = async ({ inputPath }: { inputPath: string }) => {
  const lines = (await readFile(inputPath, 'utf8')).split('\n').filter(line => /^S\d+ /.test(line));
  const evidence = (quote: string) => {
    const line = lines.find(line => line.includes(quote));
    assert.ok(line, `fictional transcript must contain: ${quote}`);
    return { cites: [line.split(' ')[0]], quote };
  };
  return { text: JSON.stringify({ summary: [{ text: 'Thirty-six lanterns are ready for the evening parade.',
    ...evidence('The workshop has thirty-six lanterns ready for the evening parade.') }], decisions: [], actions: [], openQuestions: [],
  otherMatters: [{ text: 'Check the repair cafe intake limit for Saturday.', kind: 'todo', label: 'admin',
    ...evidence('Please check the repair cafe intake limit for Saturday.') }], otherTalk: [] }), model: 'scripted' };
};
// A scripted action model (no cloud call): streams a status and a draft, then answers with one checkable citation.
const actions: ActionRunner = async ({ action, inputPath, onEvent, signal }) => {
  const input = await readFile(inputPath, 'utf8');
  const rootId = /^- ([0-9a-f-]{36}): .*inventory\.md \(file\)$/m.exec(input)?.[1];
  const web = action === 'lookUp';
  onEvent({ type: 'tool_execution_start', toolName: web ? 'web_search' : 'read', args: { path: '/m/inventory.md', query: 'repair cafe intake limit' } });
  onEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Working on it…' } });
  await new Promise(r => setTimeout(r, 1500));
  if (signal.aborted) throw new Error('Pi task was cancelled.');
  const meta = (sources: unknown[]) => `\n<<<META\n${JSON.stringify({ sources, assumptions: web ? [] : ['Inventory reflects the latest battery check'], openPoints: [] })}\nMETA>>>`;
  const text = web ? 'The repair cafe accepts at most **7** items per visitor [1].' + meta([{ id: 1, type: 'web', url: 'https://example.org/repair-cafe', title: 'Repair cafe intake', quote: 'The repair cafe accepts at most 7 items per visitor.' }])
    : '**36** lanterns passed the battery check [1].' + meta([{ id: 1, type: 'file', rootId, path: 'inventory.md', lines: '3', quote: 'Ready lantern count after the battery check: 36.' }]);
  return { text, ms: 1500, tools: [], aborted: false, stopReason: 'stop', exitCode: 0, exitSignal: null, settled: true, toolEvents: 1, provider: 'scripted', model: 'scripted',
    toolResults: web ? [{ id: '1', name: 'fetch_content', args: { url: 'https://example.org/repair-cafe' }, isError: false, text: 'The repair cafe accepts at most 7 items per visitor.' }] : [] };
};
// A scripted quick model for the board: a question citing the complete relevant sentence.
const board = async (message: string) => {
  const line = message.split('\n').find(l => /^S\d+ \[[^\]]+\] NEW /.test(l))!;
  const ref = line.split(' ')[0];
  const quote = line.replace(/^S\d+ \[[^\]]+\] NEW /, '').split(/(?<=[.!?])\s+/u)[0];
  return { text: JSON.stringify({ items: [{ type: 'question', text: 'How many lanterns are ready for the evening parade?', cites: [ref], quote, confidence: 'medium', materials: true, nonProject: false }] }),
    ms: 1, attempts: 1, stopReason: 'stop', aborted: false, usages: [] };
};
const noModels = process.env.MEETING_TEST_NO_MODELS === '1';
const setup = await dashboardSetup(directory, noModels);
const saved = JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'));
await writeFile(join(directory, 'settings.json'), JSON.stringify({ ...saved, aiMode: 'cloud', cloudConsent: { providers: ['scripted'], time: 1 } }));
// A seven-second fixture replay at 16× lasts only 437.5 ms. Hold its server clock while asserting the active chip;
// otherwise a delayed first transcript poll can legitimately see only the completed replay.
let replayNow: number | null = null;
const serve = () => startServer({ directory, port: 0, clock: () => replayNow ?? Date.now(), quick: null, heavy: null, notes, actions, board,
  ...(noModels ? { setup, recognizer: { async transcribe() { return { text: 'The workshop has thirty-six lanterns ready for the evening parade. Please check the repair cafe intake limit for Saturday.',
    backend: 'scripted', computeMs: 1, decodeMs: 1, audioSeconds: 1, processRssBytes: 0, words: [], timestampKind: 'none' as const }; }, close() {} },
  drafts: new LiveDrafts({ modelPath: 'unused', workerScript: new URL('../test/fixtures/fake-stream-worker.ts', import.meta.url) }) } : {}) });
let app = await serve();
const browser = await chromium.launch({
  executablePath: testBrowser(),
  headless: true,
  // Only a generated file is used as a fake microphone. No physical device is accessed.
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${audio}`],
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => {
    // The page cannot proceed until the event handler accepts its dialog; Playwright does not await listeners.
    dialog.accept().catch(error => errors.push(`Dialog acceptance failed: ${String(error)}`));
  });
  // The meeting menu (top bar): a new meeting is named in place; a meeting is picked from the list.
  const newMeeting = async (title: string) => {
    await page.locator('#meeting-button').click();
    await page.locator('#new-meeting').click();
    await page.locator('#meeting-name').waitFor();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(title);
    await page.keyboard.press('Enter');
    await page.locator('#meeting-title', { hasText: title }).waitFor();
  };
  const pickMeeting = async (title: string) => {
    await page.locator('#meeting-button').click();
    await page.locator('#meeting-list button', { hasText: title }).first().click();
    await page.locator('#meeting-title', { hasText: title }).waitFor();
  };
  const recordingButtons = async (kind: 'recorded' | 'empty' | 'none' | 'replay', playing = false) => {
    const showStart = kind === 'recorded' || kind === 'empty';
    // Start stays disabled until the selected meeting's first snapshot arrives (app.js controls()): wait for that too.
    const startDisabled = kind === 'none' || kind === 'replay' || playing;
    await page.waitForFunction(({ showStart, showNew, playing, startDisabled }) => {
      const start = document.getElementById('start') as HTMLButtonElement;
      const fresh = document.getElementById('start-new') as HTMLButtonElement;
      return start.hidden === !showStart && fresh.hidden === !showNew && fresh.disabled === playing && start.disabled === startDisabled;
    }, { showStart, showNew: kind !== 'empty', playing, startDisabled });
    const narrowSlot1 = kind === 'recorded' && (page.viewportSize()?.width ?? 1440) < 480;
    assert.equal(await page.locator('#start').isVisible(), showStart && !narrowSlot1, kind);
    assert.equal(await page.locator('#topbar-more').isVisible(), narrowSlot1, kind);
    assert.equal(await page.locator('#start-new').isVisible(), kind !== 'empty', kind);
    assert.equal(await page.locator('#start-new').textContent(), 'New recording');
    assert.equal(await page.locator('#start-new').getAttribute('class'), 'button primary');
    assert.equal(await page.locator('#start-new').isDisabled(), playing);
    assert.equal(await page.locator('#start').isDisabled(), startDisabled);
    if (showStart) {
      assert.equal(await page.locator('#start').textContent(), kind === 'recorded' ? 'Continue' : 'Start\u00a0recording');
      assert.equal(await page.locator('#start').getAttribute('class'), kind === 'recorded' ? 'button' : 'button primary');
      assert.equal(await page.locator('#start').getAttribute('title'), kind === 'recorded' ? 'Record more in this meeting' : 'Record in this meeting');
    }
  };
  const menuAt = async (anchor: string, label: string) => {
    await page.locator(`#${anchor}`).click();
    assert.equal(await page.locator('#start-menu').getAttribute('aria-label'), label);
    assert.ok(await page.locator(`#${anchor}`).evaluate(n => n.parentElement === document.getElementById('start-menu')!.parentElement));
    assert.equal(await page.locator(`#${anchor}`).getAttribute('aria-expanded'), 'true');
    const button = (await page.locator(`#${anchor}`).boundingBox())!, menu = (await page.locator('#start-menu').boundingBox())!;
    assert.equal(menu.y, button.y + button.height + 6);
    assert.ok(menu.x >= 0 && menu.x + menu.width <= page.viewportSize()!.width, `${anchor}: menu stays within viewport`);
    await page.keyboard.press('Escape');
    assert.ok(await page.locator(`#${anchor}`).evaluate(n => n === document.activeElement));
    assert.equal(await page.locator(`#${anchor}`).getAttribute('aria-expanded'), 'false');
  };
  const longTopbar = async (state: string) => {
    const oldTitle = await page.locator('#meeting-title').textContent();
    const title = 'Quarterly planning review for the northern region team';
    const rename = async (name: string) => {
      await page.locator('#meeting-button').dblclick();
      await page.locator('#meeting-name').fill(name); await page.keyboard.press('Enter');
      await page.locator('#meeting-title', { hasText: name }).waitFor();
    };
    await rename(title);
    await page.setViewportSize({ width: 900, height: 900 });
    await page.waitForFunction(() => !document.body.classList.contains('layout-compact'));
    const geometry = await page.evaluate(() => {
      const left = document.querySelector('.topbar-left')!.getBoundingClientRect(), right = document.querySelector('.topbar-right')!.getBoundingClientRect();
      const title = document.getElementById('meeting-title')!, connection = document.getElementById('connection')!;
      return { leftY: left.y, rightY: right.y, leftRight: left.right, rightLeft: right.left, rightRight: right.right,
        titleWidth: title.clientWidth, titleScroll: title.scrollWidth, connectionEmpty: !connection.textContent, connectionDisplay: getComputedStyle(connection).display };
    });
    assert.equal(geometry.leftY, geometry.rightY, `${state}: one top-bar row`);
    assert.ok(geometry.leftRight < geometry.rightLeft && geometry.rightRight <= 900, `${state}: controls fit`);
    assert.ok(geometry.titleWidth > 0 && geometry.titleWidth < geometry.titleScroll, `${state}: title truncates`);
    assert.equal(geometry.connectionEmpty, true); assert.equal(geometry.connectionDisplay, 'none');
    await page.screenshot({ path: join(outDir, `long-title-${state}-900.png`) });
    await rename(oldTitle!);
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  const recordingScreens = async (kind: 'recorded' | 'empty' | 'none') => {
    // In the empty meeting, transcript polls are held, so only the resize itself can change the line naming the button.
    const held: Route[] = [];
    const hold = (route: Route) => { held.push(route); };
    if (kind === 'empty') {
      await page.locator('#transcript > p.empty', { hasText: 'Ready to record.' }).waitFor();
      await page.route('**/segments*', hold);
    }
    for (const width of [1280, 640, 600, 440]) {
      await page.setViewportSize({ width, height: 900 });
      const compact = width < 900;
      const narrow = width < 620;
      const tiny = width < 480;
      const expectMore = kind === 'recorded' && tiny;
      await page.waitForFunction(({ compact, narrow, tiny, expectMore }) =>
        document.body.classList.contains('layout-compact') === compact
        && document.body.classList.contains('topbar-narrow') === narrow
        && document.body.classList.contains('topbar-tiny') === tiny
        && document.getElementById('topbar-more-wrap')!.hidden === !expectMore,
      { compact, narrow, tiny, expectMore });
      await recordingButtons(kind);
      if (kind !== 'none' && !(kind === 'recorded' && tiny)) {
        assert.equal((await page.locator('#start').innerText()).replace(/\s+/g, ' ').trim(), kind === 'recorded' ? 'Continue' : compact ? 'Start' : 'Start recording');
      }
      if (kind !== 'empty') {
        assert.equal((await page.locator('#start-new').innerText()).replace(/\s+/g, ' ').trim(), compact ? 'New' : 'New recording');
      }
      if (kind === 'empty') {
        // The empty transcript names the button as shown at this width, right after the resize (not on the next poll).
        const hint = `Ready to record. Press ${compact ? 'Start' : 'Start recording'} to begin.`;
        assert.ok(await page.waitForFunction(text => document.querySelector('#transcript > p.empty')?.textContent === text, hint, { timeout: 2000 }).then(() => true, () => false),
          `${width}: ${await page.locator('#transcript > p.empty').textContent()}`);
      }
      const height = await page.locator(kind === 'empty' ? '#start' : '#start-new').evaluate(n => n.getBoundingClientRect().height);
      assert.equal(height, compact ? 44 : 40);
      assert.equal(await page.locator('#meeting-button').evaluate(n => n.getBoundingClientRect().height), height, `${width}: meeting control height`);
      assert.equal(Math.round(await page.locator('.topbar').evaluate(n => n.getBoundingClientRect().height)), 61, `${width}: fixed 61 px top bar`);
      const firstRightSelector = kind === 'empty' ? '#start' : '#start-new'; // New recording comes first
      const meetingBox = (await page.locator('#meeting-button').boundingBox())!, firstRightBox = (await page.locator(firstRightSelector).boundingBox())!;
      assert.ok(meetingBox.x + meetingBox.width < firstRightBox.x, `${width}: meeting button and right-hand controls do not overlap`);
      if (kind === 'recorded') {
        // New recording, then Continue (in ⋯ below 480 px), then Settings as the gear alone.
        const fresh = firstRightBox, second = (await page.locator(tiny ? '#topbar-more' : '#start').boundingBox())!, settings = (await page.locator('#open-system').boundingBox())!;
        assert.equal(Math.round(second.x - fresh.x - fresh.width), compact ? 8 : 10);
        assert.equal(Math.round(settings.x - second.x - second.width), compact ? 8 : 10);
        assert.equal(Math.round(settings.width), compact ? 44 : 40, `${width}: Settings is the gear alone, a square`);
        if (tiny) assert.equal(Math.round(second.height), 44, `${width}: #topbar-more is 44 px tall`);
      }
      if (compact) {
        // One row: the meeting at the left, fixed-slot actions and Settings at the right (Tab order),
        // on the same left and right lines as the tabs below; Add materials moves into the meeting menu.
        const box = async (selector: string) => (await page.locator(selector).boundingBox())!;
        const meeting = meetingBox, settings = await box('#open-system'), action = await box(kind === 'empty' ? '#start' : '#start-new');
        const tabs = await page.locator('.compact-tabs button:visible').evaluateAll(n => n.map(e => e.getBoundingClientRect()).map(r => ({ x: r.x, right: r.right })));
        assert.equal(Math.round(meeting.y), Math.round(action.y), `${width}: meeting and actions share one row`);
        assert.equal(Math.round(settings.y), Math.round(action.y), `${width}: Settings ends the row`);
        assert.equal(Math.round(meeting.x), Math.round(tabs[0].x), `${width}: the bar starts on the tabs' line`);
        assert.equal(Math.round(settings.x + settings.width), Math.round(tabs.at(-1)!.right), `${width}: the bar ends on the tabs' line`);
        assert.equal(await page.locator('#open-meeting').isVisible(), false, `${width}: Add materials moves into the meeting menu`);
        await page.locator('#meeting-button').click();
        assert.equal(await page.locator('#meeting-materials').isVisible(), kind !== 'none', `${width}: #meeting-materials visibility in meeting menu`);
        await page.keyboard.press('Escape');
      }
      await page.screenshot({ path: join(outDir, `recording-${kind}-${width}.png`) });
      if (kind === 'recorded') {
        if (tiny) {
          await page.locator('#topbar-more').click();
          assert.equal((await page.locator('#more-continue').innerText()).trim(), 'Continue recording');
          await page.locator('#more-continue').click();
          assert.equal(await page.locator('#start-menu').getAttribute('aria-label'), 'Continue recording');
          assert.ok(await page.locator('#topbar-more').evaluate(n => n.parentElement === document.getElementById('start-menu')!.parentElement));
          assert.equal(await page.locator('#topbar-more').getAttribute('aria-expanded'), 'true');
          assert.equal(await page.locator('#topbar-more').getAttribute('aria-controls'), 'start-menu');
          const button = (await page.locator('#topbar-more').boundingBox())!, menu = (await page.locator('#start-menu').boundingBox())!;
          assert.equal(Math.round(menu.y), Math.round(button.y + button.height + 6));
          assert.ok(menu.x >= 0 && menu.x + menu.width <= page.viewportSize()!.width, `topbar-more: menu stays within viewport`);
          await page.keyboard.press('Escape');
          assert.ok(await page.locator('#topbar-more').evaluate(n => n === document.activeElement));
          assert.equal(await page.locator('#topbar-more').getAttribute('aria-expanded'), 'false');
          assert.equal(await page.locator('#topbar-more').getAttribute('aria-controls'), 'topbar-more-menu');
        } else {
          await menuAt('start', 'Continue recording');
        }
        await menuAt('start-new', 'New recording');
        await page.locator('#start-new').click();
        await page.screenshot({ path: join(outDir, `recording-new-menu-${width}.png`) });
        await page.keyboard.press('Escape');
      }
    }
    if (kind === 'empty') {
      await page.unroute('**/segments*', hold);
      for (const route of held.splice(0)) await route.continue().catch(() => {});
    }
    await page.setViewportSize({ width: 900, height: 900 });
    // Measure the wide layout at the 900 px threshold: left and right clusters share one row.
    await page.waitForFunction(() => !document.body.classList.contains('layout-compact'));
    const row = await page.locator('.topbar').evaluate(n => {
      const left = n.querySelector('.topbar-left')!.getBoundingClientRect(), right = n.querySelector('.topbar-right')!.getBoundingClientRect();
      return Math.abs(left.y - right.y);
    });
    assert.ok(row < 1, `900 px top bar stays in one row (${row})`);
    await page.setViewportSize({ width: 1440, height: 900 });
  };
  if (process.env.BROWSER_SMOKE_REPLAY_DELAY_MS) await page.route('**/segments*', async route => {
    // Delay the poll itself, not a snapshot already captured while Replay was active.
    if (replayNow !== null) await new Promise(r => setTimeout(r, Number(process.env.BROWSER_SMOKE_REPLAY_DELAY_MS)));
    const response = await route.fetch();
    await route.fulfill({ response });
  });
  await page.goto(app.url);
  await page.locator('#live-chip').waitFor({ state: 'hidden' });
  assert.equal(app.store.meetings().length, 0);
  await recordingScreens('none');
  await menuAt('start-new', 'New recording');

  // Replay a recording at 16x into a fresh meeting.
  await page.locator('#meeting-button').click();
  await page.locator('#open-replay').click();
  await page.locator('#replay-file').setInputFiles(audio);
  await page.locator('#replay-speed').selectOption('16');
  replayNow = Date.now();
  try {
    await page.locator('#replay').click();
    await page.locator('#live-chip .chip-long').getByText(/Replay/).waitFor();
    await recordingButtons('replay', true);
    await longTopbar('replay-playing');
  } finally { replayNow = null; }
  await page.waitForFunction(() => document.getElementById('transcript')?.textContent?.includes('lanterns'), null, { timeout: 60_000 });
  const replayMeeting = app.store.meetings()[0];
  assert.ok(app.store.segments(replayMeeting.id).length >= 1, 'segments were published');
  assert.match(app.store.markdown(replayMeeting.id), /parade/);
  await recordingButtons('replay');

  // A selection survives polling refreshes and opens the action menu.
  await page.evaluate(() => {
    const p = document.querySelector('#transcript .para p')!;
    const range = document.createRange();
    range.selectNodeContents(p);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.locator('#selection-menu').waitFor({ state: 'visible' });
  await page.waitForTimeout(2500); // two or more refresh cycles
  assert.ok((await page.evaluate(() => window.getSelection()!.toString())).includes('lanterns'), 'selection kept across refreshes');
  await page.evaluate(() => window.getSelection()!.removeAllRanges());
  await page.locator('#selection-menu').waitFor({ state: 'hidden' });

  // Material attach and search (read-only).
  // Attached files live outside HearAlong's data folder; files inside it are protected app data.
  const material = join(materials, 'inventory.md');
  await writeFile(material, '# Lantern workshop inventory\nReady: 36\nReady lantern count after the battery check: 36.\n');
  await page.locator('#open-meeting').click();
  await page.locator('#material-path').fill(material);
  await page.locator('#attach').click();
  await page.locator('#materials').getByText('inventory.md (file)').waitFor();
  await page.locator('#query').fill('Ready');
  await page.locator('#search').click();
  await page.locator('#search-results').getByText(/Ready: 36/).waitFor();

  // Live microphone path: worklet → PCM uploads → disk queue → native STT.
  await page.locator('#settings [data-close-panel]').click();
  await newMeeting('Synthetic live meeting');
  await recordingScreens('empty');
  await menuAt('start', 'Start recording');
  await page.locator('#start').click();
  // Count acknowledged microphone frames, not elapsed wall time: startup/worklet scheduling can consume part of 6.2 s.
  const sixFrames = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/pcm') && r.status() === 201
    && Number(r.request().headers()['x-sequence']) >= 5 && r.request().headers()['x-audio-source']?.startsWith('mic:') === true);
  await page.locator('#start-mic').click();
  await page.locator('#live-chip').getByText('Recording').waitFor();
  await sixFrames;
  await longTopbar('recording');
  const during = await page.evaluate(async () => { const id = localStorage.getItem('meeting-id'); return (await fetch(`/api/meetings/${id}/segments`)).json(); });
  assert.equal(during.draftsAvailable, true, 'live drafts run while recording');
  await page.locator('#stop').click();
  await page.locator('#live-chip').waitFor({ state: 'hidden' });
  const liveMeeting = app.store.meetings().find(m => m.title === 'Synthetic live meeting')!;
  const microphone = app.store.chunks(liveMeeting.id).filter(c => c.source.startsWith('mic:'));
  const frames = app.store.db.prepare('SELECT samples, windowChunkId FROM frames WHERE meetingId=?').all(liveMeeting.id) as { samples: number; windowChunkId: string | null }[];
  assert.ok(frames.length >= 6 && frames.some(f => f.samples < 16000), '1 s frames and the flushed partial tail are saved');
  assert.ok(frames.every(f => f.windowChunkId === microphone[0]?.id) && microphone.length === 1, 'stop seals every frame into one window');
  assert.equal(microphone[0].sampleRate, 16000);
  assert.ok(Math.abs(microphone[0].seconds - frames.reduce((n, f) => n + f.samples, 0) / 16000) < 1e-6, 'the window holds exactly its frames');
  await app.jobs!.wait();
  assert.ok(app.store.chunks(liveMeeting.id).every(c => c.status === 'completed'));
  await page.waitForFunction(() => document.querySelectorAll('#transcript .para').length > 0, null, { timeout: 30_000 });

  await recordingButtons('recorded');
  await recordingScreens('recorded');
  await longTopbar('idle');
  let appsReady = false;
  await page.route('**/api/live/apps', route => route.fulfill({ json: { available: true, apps: appsReady ? [
    { id: 'fictional.call.one', name: 'Fictional Call One' }, { id: 'fictional.call.two', name: 'Fictional Call Two' },
  ] : [] } }));
  await page.locator('#start-new').click();
  await page.evaluate(() => { (window as any).hearalong = { desktop: true }; });
  await page.locator('#start-online').click();
  await page.locator('#call-empty').waitFor();
  assert.equal(await page.locator('#call-apps button').count(), 0);
  assert.equal(await page.locator('#call-tab').isHidden(), true);
  await page.locator('#call-back').focus();
  appsReady = true;
  const appOne = page.locator('#call-apps button').first(), appTwo = page.locator('#call-apps button').nth(1);
  await page.waitForFunction(() => document.activeElement === document.querySelector('#call-apps button'));
  await page.keyboard.press('ArrowDown'); assert.ok(await appTwo.evaluate(n => n === document.activeElement));
  await page.keyboard.press('ArrowDown'); assert.ok(await appOne.evaluate(n => n === document.activeElement));
  await page.keyboard.press('ArrowUp'); assert.ok(await appTwo.evaluate(n => n === document.activeElement));
  await page.waitForTimeout(1200); assert.ok(await appTwo.evaluate(n => n === document.activeElement), 'poll keeps the chosen app focused');
  await page.locator('#meeting-button').focus();
  await page.waitForTimeout(1200);
  assert.ok(await page.locator('#meeting-button').evaluate(n => n === document.activeElement), 'late app focus happens only once');
  await page.locator('#call-back').click();
  assert.equal(await page.locator('#start-menu').getAttribute('aria-label'), 'New recording');
  assert.equal(await page.locator('#start-new').getAttribute('aria-expanded'), 'true');
  await page.locator('#start-online').click();
  assert.ok(await appOne.evaluate(n => n === document.activeElement), 'populated desktop chooser focuses its first app, not Back');
  await page.screenshot({ path: join(outDir, 'desktop-call-focus-1280.png') });
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('#start-new').evaluate(n => n === document.activeElement));
  // Narrow (< 480 px): call menu Back keeps host topbar-more, and clicking ⋯ toggles the hosted start menu closed.
  await page.setViewportSize({ width: 440, height: 900 });
  await page.waitForFunction(() => document.body.classList.contains('layout-compact')
    && document.body.classList.contains('topbar-tiny')
    && !document.getElementById('topbar-more-wrap')!.hidden);
  await page.locator('#topbar-more').click();
  await page.locator('#more-continue').click();
  await page.locator('#start-online').click();
  await appOne.waitFor();
  await page.locator('#call-back').click();
  assert.equal(await page.locator('#start-menu').getAttribute('aria-label'), 'Continue recording');
  assert.ok(await page.locator('#topbar-more').evaluate(n => n.parentElement === document.getElementById('start-menu')!.parentElement));
  assert.equal(await page.locator('#topbar-more').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#topbar-more').getAttribute('aria-controls'), 'start-menu');
  assert.ok(await page.locator('#start-online').evaluate(n => n === document.activeElement));
  await page.locator('#topbar-more').click();
  assert.equal(await page.locator('#start-menu').isVisible(), false);
  assert.equal(await page.locator('#topbar-more-menu').isVisible(), false);
  assert.equal(await page.locator('#topbar-more').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#topbar-more').getAttribute('aria-controls'), 'topbar-more-menu');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForFunction(() => !document.body.classList.contains('layout-compact'));
  await page.evaluate(() => { delete (window as any).hearalong; });
  await page.unroute('**/api/live/apps');
  const beforeFresh = app.store.meetings().length;
  await page.locator('#start-new').click();
  await page.locator('#start-mic').evaluate(n => { (n as HTMLButtonElement).click(); (n as HTMLButtonElement).click(); });
  await page.locator('#live-chip').getByText('Recording').waitFor();
  assert.equal(app.store.meetings().length, beforeFresh + 1, 'double-click creates exactly one meeting');
  const freshId = await page.evaluate(() => localStorage.getItem('meeting-id'));
  assert.notEqual(freshId, liveMeeting.id);
  assert.ok(app.store.meetings().some(m => m.id === freshId && m.autoTitle === m.title));
  assert.equal(await page.locator('#meeting-name').isVisible(), false, 'fresh recording never starts rename');
  assert.equal(await page.locator('#start').isVisible(), false);
  assert.equal(await page.locator('#start-new').isVisible(), false);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: join(outDir, 'recording-active-1280.png') });
  // While recording, Stop takes New recording's place and Add online call takes Continue's; the ⋯ menu (Mini view below 620 px)
  // and Settings come after them, so the two recording slots stay side by side at every width.
  const topbarOrder = () => page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.topbar-right > *')]
    .flatMap(n => n.matches('button') ? [n] : [...n.querySelectorAll<HTMLElement>(':scope > button')])
    .filter(n => n.getClientRects().length && getComputedStyle(n).visibility !== 'hidden').sort((x, y) => x.getBoundingClientRect().x - y.getBoundingClientRect().x).map(n => n.id));
  const mini = await page.locator('#mini-view').isVisible();
  assert.deepEqual(await topbarOrder(), [...(mini ? ['mini-view'] : []), 'stop', 'add-tab', 'open-system'], 'recording order at 1280');
  await page.setViewportSize({ width: 600, height: 900 });
  await page.waitForFunction(() => document.body.classList.contains('topbar-narrow') && !document.body.classList.contains('topbar-tiny'));
  await page.waitForFunction(mini => document.getElementById('topbar-more-wrap')!.hidden === !mini, mini);
  assert.deepEqual(await topbarOrder(), ['stop', 'add-tab', ...(mini ? ['topbar-more'] : []), 'open-system'], 'recording order at 600');
  await page.setViewportSize({ width: 1280, height: 900 });
  // Narrow (< 480 px) while recording: visible "Rec" chip with full status for assistive tech, plus Add online call and Mini view in ⋯.
  let miniOpened = false;
  await page.route('**/api/live/apps', route => route.fulfill({ json: { available: true, apps: [{ id: 'fictional.call.one', name: 'Fictional Call One' }] } }));
  await page.route('**/api/live/mini', route => { miniOpened = JSON.parse(route.request().postData() ?? '{}').action === 'open'; return route.fulfill({ json: { ok: true } }); });
  await page.evaluate(() => { (window as any).hearalong = { desktop: true }; });
  await page.setViewportSize({ width: 440, height: 900 });
  await page.waitForFunction(() => document.body.classList.contains('layout-compact')
    && document.body.classList.contains('topbar-narrow')
    && document.body.classList.contains('topbar-tiny')
    && !document.getElementById('topbar-more-wrap')!.hidden
    && !document.getElementById('more-add-call')!.hidden
    && !document.getElementById('more-mini')!.hidden);
  const chipInfo = await page.locator('#live-chip').evaluate(n => {
    const shortEl = n.querySelector('.chip-short') as HTMLElement | null;
    const longEl = n.querySelector('.chip-long') as HTMLElement | null;
    const shortRect = shortEl?.getBoundingClientRect(), longRect = longEl?.getBoundingClientRect();
    const longStyle = longEl ? getComputedStyle(longEl) : null;
    return {
      shortText: shortEl?.textContent, shortAriaHidden: shortEl?.getAttribute('aria-hidden'), shortVisible: Boolean(shortRect && shortRect.width > 1 && shortRect.height > 1),
      longText: longEl?.textContent, longAriaHidden: longEl?.getAttribute('aria-hidden'),
      longDisplay: longStyle?.display, longVisibility: longStyle?.visibility,
      longVisuallyHidden: Boolean(longRect && longStyle
        && longStyle.display !== 'none' && longStyle.visibility !== 'hidden'
        && longRect.width > 0 && longRect.width <= 1 && longRect.height > 0 && longRect.height <= 1),
    };
  });
  assert.equal(chipInfo.shortText, 'Rec');
  assert.equal(chipInfo.shortAriaHidden, 'true');
  assert.equal(chipInfo.shortVisible, true);
  assert.match(chipInfo.longText ?? '', /^Recording/);
  assert.equal(chipInfo.longAriaHidden, null);
  assert.notEqual(chipInfo.longDisplay, 'none');
  assert.notEqual(chipInfo.longVisibility, 'hidden');
  assert.equal(chipInfo.longVisuallyHidden, true);
  await page.locator('#topbar-more').click();
  await page.locator('#more-add-call').waitFor({ state: 'visible' });
  await page.locator('#more-mini').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#topbar-more').getAttribute('aria-expanded'), 'true');
  await page.locator('#more-add-call').click();
  await page.locator('#call-apps button').first().waitFor({ state: 'visible' });
  assert.equal(await page.locator('#start-menu').getAttribute('aria-label'), 'Where is the call?');
  assert.ok(await page.locator('#topbar-more').evaluate(n => n.parentElement === document.getElementById('start-menu')!.parentElement));
  assert.equal(await page.locator('#topbar-more').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('#topbar-more').getAttribute('aria-controls'), 'start-menu');
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('#topbar-more').evaluate(n => n === document.activeElement));
  assert.equal(await page.locator('#topbar-more').getAttribute('aria-expanded'), 'false');
  await page.locator('#topbar-more').click();
  await Promise.all([page.waitForResponse(r => new URL(r.url()).pathname === '/api/live/mini'), page.locator('#more-mini').click()]);
  assert.equal(miniOpened, true, 'Mini view opened from ⋯');
  assert.ok(await page.locator('#topbar-more').evaluate(n => n === document.activeElement));
  await page.evaluate(() => { delete (window as any).hearalong; });
  await page.unroute('**/api/live/apps');
  await page.unroute('**/api/live/mini');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.waitForFunction(() => !document.body.classList.contains('layout-compact'));
  await page.locator('#stop').click();
  await page.locator('#live-chip').waitFor({ state: 'hidden' });
  await recordingButtons('recorded');
  assert.ok(await page.locator('#start-new').evaluate(n => n === document.activeElement), 'stop focuses the visible primary');
  await page.locator('#start').click();
  await page.locator('#start-mic').click();
  await page.locator('#live-chip').getByText('Recording').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('meeting-id')), freshId);
  assert.equal(app.store.meetings().length, beforeFresh + 1, 'Continue does not create a meeting');
  await page.locator('#stop').click();
  await page.locator('#live-chip').waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('#start-new').click();
  await pickMeeting(liveMeeting.title);
  assert.equal(await page.locator('#start-menu').isVisible(), false, 'switching meetings closes the menu');

  // Online meeting: microphone + a meeting tab. Automated Chrome cannot capture a real tab here (macOS screen-recording
  // permission), so getDisplayMedia is replaced by a stand-in: a 330 Hz tone on the RIGHT channel only (a mono pick of the
  // left channel would save silence), plus a video track that reports a browser tab. Everything after the call is the app's code.
  await page.evaluate(() => {
    (window as any).__tabTracks = [];
    navigator.mediaDevices.getDisplayMedia = async () => {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator(); osc.frequency.value = 330;
      const merger = ctx.createChannelMerger(2);
      osc.connect(merger, 0, 1); // right channel only
      const dest = ctx.createMediaStreamDestination(); dest.channelCount = 2; merger.connect(dest); osc.start();
      const canvas = document.createElement('canvas'); canvas.getContext('2d')!.fillRect(0, 0, 1, 1);
      const video = canvas.captureStream(1).getVideoTracks()[0];
      Object.defineProperty(video, 'getSettings', { value: () => ({ displaySurface: 'browser' }) });
      const audioTrack = dest.stream.getAudioTracks()[0];
      (window as any).__tabTracks.push(audioTrack);
      return new MediaStream([video, audioTrack]);
    };
  });
  await newMeeting('Synthetic online meeting');
  await page.locator('#start').click();
  await page.locator('#start-online').click();
  await page.locator('#live-chip').getByText('mic + tab').waitFor({ timeout: 15_000 });
  check: {
    await page.waitForTimeout(4200);
    // The user stops sharing: the tab source ends, the microphone keeps recording.
    await page.evaluate(() => { for (const t of (window as any).__tabTracks) { t.stop(); t.dispatchEvent(new Event('ended')); } });
    await page.locator('#live-chip').getByText(/^Recording(?! · mic)/).waitFor();
    assert.ok(await page.locator('#add-tab').isVisible(), 'Add meeting tab is offered again after the tab ended');
    const online = app.store.meetings().find(m => m.title === 'Synthetic online meeting')!;
    const framesOf = (kind: string) => app.store.db.prepare(`SELECT COUNT(*) AS n FROM frames WHERE meetingId=? AND source LIKE '${kind}:%'`).get(online.id) as { n: number };
    const micBefore = framesOf('mic').n;
    await page.waitForTimeout(2500);
    assert.ok(framesOf('mic').n > micBefore, 'the microphone keeps recording after the tab ended');
    await page.locator('#stop').click();
    await page.locator('#live-chip').waitFor({ state: 'hidden' });
    await app.jobs!.wait();
    const chunks = app.store.chunks(online.id);
    const tab = chunks.filter(c => c.source.startsWith('tab:')), mic = chunks.filter(c => c.source.startsWith('mic:'));
    assert.ok(tab.length >= 1 && mic.length >= 1, 'both sources saved windows');
    // The right-only tone reached the saved mono audio (downmix of both channels).
    const pcm = new Float32Array((await readFile(app.store.resolvePath(tab[0].path))).buffer.slice(0));
    const rms = Math.sqrt(pcm.reduce((n, x) => n + x * x, 0) / pcm.length);
    assert.ok(rms > 0.05, `the tab audio is silent (rms ${rms}): a channel was dropped`);
    // Both sources share one clock: the tab started within a second of the microphone, and its audio lies inside the mic's span.
    const tabStart = Math.min(...tab.map(c => c.startMs)), micStart = Math.min(...mic.map(c => c.startMs));
    assert.ok(tabStart >= micStart && tabStart - micStart < 3000, `tab start ${tabStart} vs mic ${micStart}`);
    assert.equal(app.store.speakers(online.id).labelled, true);
    break check;
  }
  // A cancelled share, slower than nothing: microphone only, a message, no unhandled rejection. Then a tab whose audio
  // ended before it could be wired: no phantom source, Add meeting tab stays offered.
  for (const variant of ['cancelled', 'dead'] as const) {
    await page.evaluate(kind => {
      navigator.mediaDevices.getDisplayMedia = async () => {
        if (kind === 'cancelled') throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
        const ctx = new AudioContext(); const dest = ctx.createMediaStreamDestination(); ctx.createOscillator().connect(dest);
        const canvas = document.createElement('canvas'); canvas.getContext('2d')!.fillRect(0, 0, 1, 1);
        const video = canvas.captureStream(1).getVideoTracks()[0];
        Object.defineProperty(video, 'getSettings', { value: () => ({ displaySurface: 'browser' }) });
        const audio = dest.stream.getAudioTracks()[0]; audio.stop(); // ended before the app can use it
        return new MediaStream([video, audio]);
      };
    }, variant);
    await page.locator('#start').click();
    await page.locator('#start-online').click();
    await page.locator('#live-chip').getByText('Recording').waitFor();
    await page.waitForTimeout(1500);
    assert.doesNotMatch(await page.locator('#live-chip').textContent() ?? '', /tab/, `${variant}: a tab source was added`);
    assert.ok(await page.locator('#add-tab').isVisible(), `${variant}: Add meeting tab is not offered`);
    assert.match(await page.locator('#log').textContent() ?? '', /Recording the microphone only/, `${variant}: no fallback message`);
    await page.locator('#stop').click();
    await page.locator('#live-chip').waitFor({ state: 'hidden' });
  }
  assert.deepEqual(errors, [], 'no page errors (unhandled rejections) in the online scenarios');
  await mkdir(outDir, { recursive: true });
  await pickMeeting(replayMeeting.title);
  await page.waitForFunction(() => document.getElementById('transcript')?.textContent?.includes('parade'));
  // Notes tab: write notes, then the summary sentence scrolls to and highlights its cited line.
  await page.locator('#tab-notes').click();
  await page.locator('#write-notes').click();
  await page.locator('#notes-body .notes-summary > .note-sentence').first().waitFor({ timeout: 30_000 });
  assert.equal(await page.locator('#write-notes').isVisible(), false);
  assert.equal(await page.locator('#notes-warnings').isVisible(), false);
  await page.locator('#notes-options').click();
  await page.locator('#notes-menu').getByText('AI notes: check a quote before relying on it.').waitFor();
  const exportUrl = new URL((await page.locator('#export-notes').getAttribute('href'))!, app.url).href;
  const exported = await (await page.request.get(exportUrl)).text();
  assert.match(exported, /AI draft from the transcript/);
  assert.match(exported, /Thirty-six lanterns are ready for the evening parade/);
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#export-notes').click()]);
  assert.equal(await readFile((await download.path())!, 'utf8'), exported, 'Download keeps the notes Markdown and warnings');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => { (window as any).__copiedNotes = text; },
    } });
  });
  await page.locator('#notes-options').click();
  await page.locator('#copy-notes').click();
  await page.waitForFunction(() => typeof (window as any).__copiedNotes === 'string');
  assert.equal(await page.evaluate(() => (window as any).__copiedNotes), exported, 'Copy uses the same Markdown, including warnings');
  assert.equal(await page.locator('#notes-body .note-time, #notes-body .note-details').count(), 0, 'text replaces times and details');
  assert.equal(await page.locator('#notes-body .notes-summary').count(), 1);
  await page.locator('#notes-body .notes-summary .note-sentence').first().click();
  await page.locator('#transcript span.flash').first().waitFor();

  // M3: select text → Answer → a card streams its status, then shows the answer with a checked citation.
  await page.locator('#tab-board').click();
  await page.evaluate(() => {
    const p = document.querySelector('#transcript .para p')!;
    const range = document.createRange();
    range.selectNodeContents(p);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  await page.locator('#selection-menu').waitFor({ state: 'visible' });
  await page.locator('#selection-menu button[data-action="answer"]').click();
  await page.locator('.action-card .action-status').getByText('Reading inventory.md').waitFor();
  await page.locator('.action-card .check-pill.ok').getByText('1/1 quotes found').waitFor({ timeout: 15_000 });
  await page.locator('.action-card .answer strong').getByText('36', { exact: true }).waitFor();
  await page.locator('.action-card .cite-ref').first().click();
  await page.locator('.action-card details.source[open]').waitFor();
  // A follow-up is threaded inside its parent card.
  await page.locator('.action-card button', { hasText: 'Ask a follow-up' }).click();
  await page.locator('.follow-form input').fill('Do those all have charged batteries?');
  await page.locator('.follow-form button[type="submit"]').click();
  await page.locator('.action-card .thread .action-card .check-pill.ok').waitFor({ timeout: 15_000 });
  // Look into it on an Other matters card: runs as Look up, feedback on the Notes tab, badge on Board.
  await page.locator('#tab-notes').click();
  await page.locator('#notes-body > .notes-fold > summary', { hasText: 'Not about the project' }).click();
  assert.equal(await page.locator('#notes-body .notes-fold .notes-list > li').count(), 1);
  await page.locator('.look-into button', { hasText: 'Look into it' }).click();
  await page.locator('.look-form button', { hasText: 'Look up on the web' }).click();
  await page.locator('.look-into button', { hasText: 'View on Board' }).waitFor();
  await page.locator('#board-badge:not([hidden])').waitFor();
  await page.locator('.look-into button', { hasText: 'View on Board' }).click();
  await page.locator('.action-card', { hasText: 'Look up' }).locator('.check-pill.ok').waitFor({ timeout: 15_000 });
  assert.equal(await page.evaluate(() => scrollY), 0, 'the page never scrolls');

  // M4: the replayed meeting gets a board card from the quick model; Investigate answers inside the card.
  await page.locator('#tab-board').click();
  await page.locator('#scan-board').click();
  const card = page.locator('.board-card').first();
  await card.waitFor({ timeout: 30_000 }).catch(async error => {
    console.log('BOARD DEBUG', JSON.stringify(await page.evaluate(async id => { const r = await fetch(`/api/meetings/${id}/board`); return { status: r.status, body: (await r.text()).slice(0, 1500) }; }, replayMeeting.id)));
    console.log('SEGMENTS', JSON.stringify(app.store.segments(replayMeeting.id).map(x => [x.state, x.text.slice(0, 40)])));
    console.log('SCANS', JSON.stringify(JSON.parse(await readFile(join(directory, 'board', `${replayMeeting.id}.json`), 'utf8')).scans));
    throw error;
  });
  await card.locator('.action-head .tag', { hasText: 'Question' }).waitFor(); // the type says it is a suggestion; no extra chip
  assert.equal(await card.locator('.prov').count(), 0, 'no separate provenance chip');
  await card.locator('button', { hasText: 'Investigate' }).click();
  await card.locator(':scope > .action-head .check-pill.ok').waitFor({ timeout: 15_000 });
  assert.equal(await card.locator('.card-answer .check-pill').count(), 0, 'one check pill per card');
  await card.locator('.card-answer .answer.compact').waitFor();
  assert.equal(await card.locator('.card-answer .selection-quote').count(), 0, 'the embedded answer does not repeat the quote');
  // Dismiss with undo; the transcript mark opens the card.
  await card.locator('button.dismiss').click();
  await page.locator('.undo-bar button', { hasText: 'Undo' }).click();
  await page.locator('.board-card:not(.dismissed)').first().waitFor();
  await page.locator('#tab-notes').click();
  await page.locator('#transcript .para-mark').first().click();
  await page.locator('.board-card.flash').first().waitFor();
  const flashed = await page.locator('.board-card.flash').first().evaluate(n => {
    n.classList.remove('flash'); void (n as HTMLElement).offsetWidth;
    const own = getComputedStyle(n), before = [own.backgroundColor, own.borderRadius];
    n.classList.add('flash');
    const [flash] = n.getAnimations(), look = (ms: number) => { flash.currentTime = ms; const now = getComputedStyle(n); return [now.backgroundColor, now.borderRadius]; };
    return { before, start: look(0), end: look(2399.99) };
  });
  assert.equal(flashed.start[0], 'rgb(255, 243, 196)', 'a revealed card flashes');
  assert.deepEqual(flashed.end, flashed.before, 'the flash settles on the card\'s own colour and keeps its corners');
  await page.locator('#board-sort').click(); // Time → Type
  await page.locator('.board-group > summary', { hasText: 'Questions' }).waitFor();
  assert.equal(await page.evaluate(() => scrollY), 0, 'the page never scrolls');
  await page.screenshot({ path: screenshot });

  // Restart: transcript and replay state persist.
  await page.goto('about:blank');
  await app.close();
  app = await serve();
  await page.goto(app.url);
  await page.waitForFunction(() => document.getElementById('transcript')?.textContent?.includes('parade'));
  assert.deepEqual(errors, []);
  // Room mode (step 4): chosen in Settings & status, used by the next in-person recording, and saved with that take.
  await page.locator('#open-system').click();
  assert.equal(await page.locator('#room-mode').isChecked(), true, 'room mode is the default for in-person recording');
  await page.locator('#room-mode').check();
  await page.locator('#settings [data-close-panel]').click();
  await newMeeting('Room mode take');
  await page.locator('#start').click();
  await page.locator('#start-mic').click();
  await page.locator('#live-chip').getByText('Recording').waitFor();
  await page.waitForTimeout(2500);
  await page.locator('#stop').click();
  await page.locator('#live-chip').waitFor({ state: 'hidden' });
  const roomTake = app.store.meetings().find(m => m.title === 'Room mode take')!;
  const taken = Object.values(app.store.sourceSettings(roomTake.id))[0] as Record<string, unknown> | undefined;
  assert.equal(taken?.roomMode, true, 'the take records room mode');
  assert.equal(taken?.echoCancellation, false, 'room mode turned echo cancellation off');
  await page.locator('#open-system').click();
  await page.locator('#room-mode').uncheck();
  await page.locator('#settings [data-close-panel]').click();
  // New meeting from the top bar opens straight into naming it; the pencil renames; Escape cancels.
  const before = app.store.meetings().length;
  await newMeeting('Lantern workshop handover');
  assert.equal(app.store.meetings().length, before + 1);
  assert.equal(app.store.meetings()[0].title, 'Lantern workshop handover');
  await page.locator('#meeting-button').dblclick();
  await page.keyboard.type('Cancelled workshop title');
  await page.keyboard.press('Escape');
  assert.equal(app.store.meetings()[0].title, 'Lantern workshop handover', 'Escape keeps the old name');
  assert.equal(app.store.meetings()[0].autoTitle, null, 'a typed name is the user\'s');
  // The notes' title arrives while the name field is open: the header and list follow, what the user typed stays.
  await page.locator('#meeting-button').click();
  await page.locator('#new-meeting').click();
  await page.locator('#meeting-name').waitFor();
  const dated = app.store.meetings()[0];
  assert.match(dated.title, /^Meeting /);
  assert.equal(dated.autoTitle, dated.title, 'the page says its dated name is made up');
  await page.keyboard.type('Lantern');
  const renamedByNotes = async (title: string) => {
    assert.equal(app.store.titleFromNotes(dated.id, title), true);
    await page.waitForFunction(t => document.getElementById('meeting-title')?.textContent === t
      && [...document.querySelectorAll('#meeting-list .menu-item')].some(n => n.textContent?.startsWith(t)), title, { timeout: 15_000 });
  };
  await renamedByNotes('Fictional lantern parade route');
  assert.equal(await page.locator('#meeting-name').inputValue(), 'Lantern', 'the open field keeps what the user is typing');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'meeting-name');
  await page.keyboard.press('Escape');
  assert.deepEqual([app.store.meeting(dated.id).title, app.store.meeting(dated.id).autoTitle], ['Fictional lantern parade route', 'Fictional lantern parade route']);
  // Opened and left untouched while the notes rename it again: leaving the field must not restore the older name.
  await page.locator('#meeting-button').dblclick();
  await renamedByNotes('Fictional lantern parade and rack');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  assert.deepEqual([app.store.meeting(dated.id).title, app.store.meeting(dated.id).autoTitle], ['Fictional lantern parade and rack', 'Fictional lantern parade and rack']);
  // Edited back to the very name it opened with, on purpose, after the notes renamed it: that is the user's choice and is saved.
  await page.locator('#meeting-button').dblclick();
  await renamedByNotes('Fictional lantern parade and route');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Fictional lantern parade and rack');
  await page.keyboard.press('Enter');
  await page.locator('#meeting-title', { hasText: 'Fictional lantern parade and rack' }).waitFor();
  assert.deepEqual([app.store.meeting(dated.id).title, app.store.meeting(dated.id).autoTitle], ['Fictional lantern parade and rack', null]);
  assert.equal(app.store.titleFromNotes(dated.id, 'Fictional lantern recap'), false, 'notes never rename a user\'s name');

  const report = { browser: 'Chromium, headless, isolated profile', physicalMicrophoneAccessed: false, cloudRequests: false,
    replayTranscribed: true, segmentsPublished: true, selectionSurvivesRefresh: true, selectionMenu: true, materialSearch: true,
    notesTab: true, citationJump: true, actionCards: true, followUpThread: true, lookIntoIt: true, boardCards: true, boardInvestigate: true, dismissUndo: true, transcriptMarks: true, syntheticMicrophoneCapture: true, onlineMicAndTab: true, newAndRenameMeeting: true, roomModeTake: true, tailFrameSealed: true, liveDrafts: true, persistedAfterRestart: true, browserErrors: errors, screenshot,
    speech: noModels ? 'Scripted recognizer and fake draft worker; no models called' : 'Local STT',
    limitation: 'Synthetic audio only; real room audio and hour-long live recording are not validated here.' };
  await writeFile(join(outDir, 'browser-smoke.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await browser.close(); await app.close(); await rm(directory, { recursive: true, force: true }); await rm(materials, { recursive: true, force: true }); }
