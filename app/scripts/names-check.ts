// Usage: MEETING_TEST_CHROME=<bundled headless shell> node --experimental-strip-types scripts/names-check.ts [outDir] [--width=1280]
// Speaker names in the transcript of a meeting in a room: the box at a name, "Said by…", Undo, the list under "After the
// meeting", and names arriving while a sentence is selected. Everything said is made up. No cloud calls or user browser/profile.
import './check-env.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { startServer } from '../src/server.ts';
import { VOICES } from '../src/voices.ts';
import { dashboardSetup } from '../test/helpers/dashboard-setup.ts';

const args = process.argv.slice(2), only = Number(args.find(a => a.startsWith('--width='))?.split('=')[1]) || null;
const out = resolve(args.find(a => !a.startsWith('--')) ?? 'artifacts/names-check');
await mkdir(out, { recursive: true });
assert.ok(process.env.MEETING_TEST_CHROME, 'Explicit bundled headless browser required');
type Turn = [voice: number, text: string];
const START: Turn[][] = [
  [[0, 'Good morning. Shall we start with the shop page?'], [1, 'Yes. The page is ready, and it only waits for the new photos.'], [0, 'When do they come?'], [2, 'The photographer said Friday, but I would like to ask again today.']],
  [[2, 'If they are late we can go live with the old ones.'], [0, 'Good. Then we go live with the old photos if we have to.'], [3, 'I can put both sets in the folder this afternoon.'], [1, 'Thank you, that helps.']],
  [[3, 'Sign-ups are at three hundred and forty now.'], [0, 'And the plan says five hundred, so what do we do about that?'], [1, 'We could move the review one week earlier and look at it then.']],
];
const errors: string[] = [], screenshots: string[] = [];
let browser: Browser | undefined;
try {
  browser = await chromium.launch({ executablePath: process.env.MEETING_TEST_CHROME, headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  for (const width of only ? [only] : [1280, 390]) {
    const directory = await mkdtemp(join(tmpdir(), 'names-check-'));
    const app = await startServer({ directory, port: 0, quick: null, heavy: null, drafts: null, notes: null, actions: null, board: null, setup: await dashboardSetup(directory, true),
      voices: { helper: join(directory, 'no-helper') }, recognizer: { async transcribe() { throw new Error('not here'); }, close() {} } });
    const { store, voiceNames } = app;
    const room = (title: string) => {
      const { id } = store.createMeeting(title);
      let n = 0;
      const say = async (turns: Turn[], heard = true) => {
        const base = n * 20_000, words: { text: string; t0Ms: number; t1Ms: number }[] = [], data = new Uint8Array(250 * VOICES);
        let at = 0;
        for (const [voice, text] of turns) for (const word of text.split(' ')) {
          words.push({ text: word, t0Ms: at, t1Ms: at + 380 });
          for (let step = Math.floor(at / 80); step < (at + 380) / 80; step++) data[step * VOICES + voice] = 250;
          at += 400;
        }
        const chunk = await store.addPcm(id, 'mic:00000000-0000-0000-0000-000000000001', n++, base, 16000, Buffer.from(new Float32Array(16000 * 20).fill(.01).buffer));
        store.db.prepare("UPDATE chunks SET status='running' WHERE id=?").run(chunk.id);
        store.completeChunk(chunk.id, { text: words.map(w => w.text).join(' '), words, backend: 'test', computeMs: 1, decodeMs: 1, audioSeconds: 20, processRssBytes: 0, timestampKind: 'word', retries: 0 } as never);
        const hear = () => voiceNames.addSpans(id, [{ startMs: base, run: 0, data }]);
        if (heard) hear();
        return hear;
      };
      return { id, say };
    };
    const old = room('Older meeting'); await old.say(START[0]); voiceNames.setRun(old.id, 'done');
    for (const [who, name] of [['p0', 'Priya'], ['p1', 'Sam'], ['p2', 'Marta']]) voiceNames.name(old.id, who, name);
    const { id, say } = room('Launch planning'); for (const turns of START) await say(turns); voiceNames.setRun(id, 'done');
    const compact = width < 900, context = await browser.newContext({ viewport: { width, height: 760 } }), page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('pageerror', error => errors.push(`${width}: ${error.message}`));
    page.on('response', response => { if (response.status() >= 400) errors.push(`${width}: ${response.status()} ${response.url()}`); });
    const shot = async (name: string) => { const path = join(out, `${width}-${name}.png`); await page.screenshot({ path }); screenshots.push(path); };
    const box = page.locator('.nm-pop'), toast = page.locator('.nm-toast'), names = () => page.locator('.nm:not(.more)').evaluateAll(all => all.map(n => n.textContent));
    const named = (list: string[]) => page.waitForFunction(want => JSON.stringify([...document.querySelectorAll('.nm:not(.more)')].map(n => n.textContent)) === want, JSON.stringify(list))
      .catch(async () => assert.deepEqual(await names(), list));
    const said = (text: string) => page.waitForFunction(want => { const t = document.querySelector('.nm-toast'); return t && !(t as HTMLElement).hidden && t.firstElementChild?.textContent === want; }, text)
      .catch(async () => assert.equal(await toast.textContent(), text));
    const texts = (selector: string) => page.locator(selector).evaluateAll(all => all.map(n => n.textContent));
    /** Everything of the box is inside the transcript's pane. */
    const inside = async () => { const [a, b] = [(await box.boundingBox())!, (await page.locator('#transcript-pane').boundingBox())!]; assert.ok(a.x >= b.x && a.x + a.width <= b.x + b.width && a.y >= b.y && a.y + a.height <= b.y + b.height, JSON.stringify([a, b])); };
    /** Selects from the first of these texts to the end of the second, as a drag does. */
    const select = (from: string, to = from) => page.evaluate(([from, to]) => {
      const find = (text: string, end: boolean): [Node, number] => { for (const line of document.querySelectorAll('#transcript [data-id]')) { const w = document.createTreeWalker(line, NodeFilter.SHOW_TEXT); for (let n; (n = w.nextNode());) { const at = n.textContent!.indexOf(text); if (at >= 0) return [n, at + (end ? text.length : 0)]; } } throw new Error(text); };
      const range = document.createRange(); range.setStart(...find(from, false)); range.setEnd(...find(to, true)); const s = getSelection()!; s.removeAllRanges(); s.addRange(range); }, [from, to] as const);
    try {
      await page.goto(app.url);
      await page.locator('#meeting-button').click(); await page.locator('#meeting-list button', { hasText: 'Launch planning' }).click();
      if (compact) await page.locator('#ctab-live').click();

      // 1. A name above the words wherever someone starts to speak, and never beside a name of the same person.
      await named(['Speaker A', 'Speaker B', 'Speaker A', 'Speaker C', 'Speaker A', 'Speaker D', 'Speaker B', 'Speaker D', 'Speaker A', 'Speaker B']);
      await page.locator('#transcript').evaluate(t => { t.scrollTop = 0; }); await shot('names');
      assert.ok(await page.locator('.para.starts').first().evaluate(p => { const n = p.querySelector('.nm')!.getBoundingClientRect(), t = p.querySelector('p')!.getBoundingClientRect(); return n.bottom <= t.top + 1 && Math.abs(n.left - t.left) < 1; }));

      // 2. Naming someone: everywhere, with names from earlier meetings to pick from.
      await page.locator('.nm', { hasText: 'Speaker B' }).first().click();
      assert.equal(await box.locator('.nm-head').textContent(), 'Who is Speaker B?3 parts'); await inside();
      await page.waitForFunction(() => document.querySelectorAll('.nm-offers .menu-item').length === 3);
      assert.deepEqual((await texts('.nm-offers .menu-item')).sort(), ['Marta', 'Priya', 'Sam']); await shot('who');
      await page.keyboard.type('sa'); assert.deepEqual(await texts('.nm-offers .menu-item'), ['Sam']);
      await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
      await said('Sam, on 3 parts'); assert.equal(await box.count(), 0);
      await named(['Speaker A', 'Sam', 'Speaker A', 'Speaker C', 'Speaker A', 'Speaker D', 'Sam', 'Speaker D', 'Speaker A', 'Sam']);
      await page.keyboard.press('Meta+z'); await said('Undone');
      await named(['Speaker A', 'Speaker B', 'Speaker A', 'Speaker C', 'Speaker A', 'Speaker D', 'Speaker B', 'Speaker D', 'Speaker A', 'Speaker B']);
      // A name typed is kept by a click elsewhere, not by Escape.
      await page.locator('.nm', { hasText: 'Speaker B' }).first().click(); await page.keyboard.type('Wrong'); await page.keyboard.press('Escape');
      assert.equal(await box.count(), 0); assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Speaker B');
      await page.locator('.nm', { hasText: 'Speaker B' }).first().click(); await page.keyboard.type('Sam');
      await page.locator('.nm', { hasText: 'Speaker A' }).first().click(); await said('Sam, on 3 parts').catch(() => {});
      await page.waitForFunction(() => document.querySelector('.nm-head')?.textContent?.startsWith('Who is Speaker A?'));
      await page.keyboard.type('Dana'); await page.keyboard.press('Enter'); await said('Dana, on 4 parts');

      // 3. One part is someone else's: only that part changes. Two with one name are one person.
      await page.locator('.nm', { hasText: 'Sam' }).nth(1).click();
      assert.equal(await box.locator('.nm-head').textContent(), 'Who said this part?'); await inside(); await shot('part');
      assert.deepEqual(await texts('.nm-person'), ['Dana', 'Sam', 'Speaker C', 'Speaker D']);
      assert.equal(await box.locator('[aria-current]').textContent(), 'Sam');
      await box.locator('.nm-person', { hasText: 'Dana' }).click(); await said('This part is now Dana’s');
      await named(['Dana', 'Sam', 'Dana', 'Speaker C', 'Dana', 'Speaker D', 'Dana', 'Speaker D', 'Dana', 'Sam']);
      await toast.locator('button').click(); await said('Undone');
      await page.locator('.nm', { hasText: 'Speaker D' }).first().click(); await page.keyboard.type('dana'); assert.deepEqual(await texts('.nm-offers .menu-item'), ['Danasame person']);
      await page.keyboard.press('Enter'); await named(['Dana', 'Sam', 'Dana', 'Speaker C', 'Dana', 'Sam', 'Dana', 'Sam']);
      await page.keyboard.press('Meta+z'); await named(['Dana', 'Sam', 'Dana', 'Speaker C', 'Dana', 'Speaker D', 'Sam', 'Speaker D', 'Dana', 'Sam']);

      // 4. Selected words, said by someone new: whole words, the box then asks for the name, one Undo for both.
      await select('nly waits for th'); await page.locator('#said-by').click();
      assert.equal(await box.locator('.nm-quote').textContent(), '“only waits for the”'); await inside(); await shot('words');
      assert.equal(await page.evaluate(() => [...(CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get('said')!].map(r => r.toString()).join()), 'only waits for the');
      await box.locator('.nm-new').evaluate(b => { (b as HTMLElement).click(); (b as HTMLElement).click(); }); await page.waitForFunction(() => document.querySelector('.nm-head')?.textContent === 'Who is Speaker E?1 part');
      await page.keyboard.type('Noor'); await page.keyboard.press('Enter'); await said('Noor, on 1 part');
      await named(['Dana', 'Sam', 'Noor', 'Sam', 'Dana', 'Speaker C', 'Dana', 'Speaker D', 'Sam', 'Speaker D', 'Dana', 'Sam']);
      await page.keyboard.press('Meta+z'); await named(['Dana', 'Sam', 'Dana', 'Speaker C', 'Dana', 'Speaker D', 'Sam', 'Speaker D', 'Dana', 'Sam']);

      // 5. The sound of a part, and its end.
      await page.locator('.nm', { hasText: 'Sam' }).first().click();
      await page.evaluate(() => { const w = window as unknown as { played: number[] }; w.played = []; const play = HTMLMediaElement.prototype.play; HTMLMediaElement.prototype.play = function () { w.played.push(this.currentTime); return play.call(this); }; });
      await box.locator('.nm-play').click(); await page.waitForFunction(() => (window as unknown as { played: number[] }).played.length === 1);
      assert.ok(Math.abs(await page.evaluate(() => (window as unknown as { played: number[] }).played[0]) - 3.6) < .1, 'from its first word');
      assert.equal(await box.locator('.nm-play').getAttribute('aria-label'), 'Stop'); await box.locator('.nm-play').click(); assert.equal(await box.locator('.nm-play').getAttribute('aria-label'), 'Listen to this part');
      await page.keyboard.press('Escape');

      // 6. New speech and its voices arrive while words are selected: the selection stays, and nothing is shown twice.
      await select('Thank you, that'); const hear = await say([[2, 'I will ask the photographer now.'], [0, 'And I will write to the team.']], false);
      await page.waitForFunction(() => document.getElementById('transcript')!.textContent!.includes('write to the team'));
      hear(); await page.waitForTimeout(2500);
      assert.equal(await page.evaluate(() => getSelection()!.toString()), 'Thank you, that');
      await page.evaluate(() => getSelection()!.removeAllRanges());
      await named(['Dana', 'Sam', 'Dana', 'Speaker C', 'Dana', 'Speaker D', 'Sam', 'Speaker D', 'Dana', 'Sam', 'Speaker C', 'Dana']);
      for (const text of ['Thank you, that helps.', 'I will ask the photographer now.']) assert.equal(await page.evaluate(t => document.getElementById('transcript')!.textContent!.split(t).length - 1, text), 1);
      // The cursor elsewhere: Escape still closes the box; and one whose words are scrolled away closes by itself.
      await page.locator('.nm', { hasText: 'Dana' }).first().click(); await page.evaluate(() => (document.activeElement as HTMLElement).blur()); await page.keyboard.press('Escape'); assert.equal(await box.count(), 0);
      await page.locator('#transcript').evaluate(t => { t.scrollTop = 0; }); await page.locator('.nm', { hasText: 'Dana' }).first().click(); assert.equal(await box.count(), 1);
      await page.locator('#transcript').evaluate(t => { t.scrollTop = t.scrollHeight; }); await page.waitForFunction(() => !document.querySelector('.nm-pop'));
      // An open box holds the page still, and closing it shows what came meanwhile.
      await page.locator('.nm', { hasText: 'Speaker C' }).first().click(); await (await say([[1, 'The room is booked for the review.']], false))(); await page.waitForTimeout(2500);
      assert.equal(await page.evaluate(() => document.getElementById('transcript')!.textContent!.includes('The room is booked')), false);
      await page.keyboard.press('Escape'); await page.waitForFunction(() => document.getElementById('transcript')!.textContent!.includes('The room is booked'));

      // 7. "Names" under After the meeting: the ones without a name in turn, then done.
      if (compact) await page.locator('#ctab-board').click();
      const row = page.locator('[data-step="names"]'); await row.locator('.small-button').click(); await shot('list');
      assert.deepEqual(await page.locator('.nm-one input').evaluateAll(all => all.map(n => (n as HTMLInputElement).value || (n as HTMLInputElement).placeholder)), ['Dana', 'Sam', 'Speaker C', 'Speaker D']);
      const field = () => page.evaluate(() => (document.activeElement as HTMLInputElement).placeholder);
      assert.equal(await field(), 'Speaker C'); await page.keyboard.type('Marta'); await page.keyboard.press('Enter'); await said('Marta, on 3 parts'); assert.equal(await toast.isVisible(), true);
      await page.waitForFunction(() => (document.activeElement as HTMLInputElement).placeholder === 'Speaker D');
      await page.locator('.nm-done').click(); await page.waitForFunction(() => document.querySelector('[data-step="names"]')?.textContent === 'Namesdone');
      if (compact) await page.locator('#ctab-live').click();
      await named(['Dana', 'Sam', 'Dana', 'Marta', 'Dana', 'Speaker D', 'Sam', 'Speaker D', 'Dana', 'Sam', 'Marta', 'Dana', 'Sam']);
      const plain = await (await context.request.get(`${app.url}/api/meetings/${id}/transcript.txt`)).text();
      assert.match(plain, /Dana: Good morning\. Shall we start with the shop page\?\n\nSam: Yes\./); assert.match(plain, /Speaker D: I can put both sets/);

      // 8. Eight people, a small window, the last line: the whole box is in sight, and every person can be reached.
      const full = room('Harbour festival');
      await full.say([[0, 'Let us go around the table once.'], [1, 'I have the boats and the permits.'], [2, 'Music is booked until ten.'], [3, 'The food stalls want an answer.']]);
      await full.say([[4, 'We are short of helpers on Sunday.'], [5, 'I can ask the rowing club.'], [6, 'We also need lights.'], [7, 'Someone has to call the insurance.']]);
      voiceNames.setRun(full.id, 'done'); voiceNames.name(full.id, 'p7', 'Maximiliana Vandenbergh-Oosterhout');
      await page.setViewportSize({ width: compact ? width : 1000, height: 640 });
      await page.locator('#meeting-button').click(); await page.locator('#meeting-list button', { hasText: 'Harbour festival' }).click();
      const last = page.locator('.nm', { hasText: 'Maximiliana' }); await last.click(); await inside(); await shot('eight');
      assert.ok(await box.locator('[aria-current]').evaluate(n => { const a = n.getBoundingClientRect(), b = n.parentElement!.getBoundingClientRect(); return a.top >= b.top - 1 && a.bottom <= b.bottom + 1; }), 'who it is now is in sight');
      const bottom = page.locator('.nm-person').last(); await bottom.scrollIntoViewIfNeeded(); assert.equal(await bottom.textContent(), 'Maximiliana Vandenbergh-Oosterhout'); await inside();
      await page.locator('.nm-person').first().click(); await said('This part is now Speaker A’s');

      // 9. One line, selected while its second voice is not known yet, or nobody has listened at all: it stays as it is, once, until it is let go.
      const both: Turn[] = [[0, 'Shall we begin with the harbour today'], [1, 'yes the harbour first and then the lights.']]; // one line: no sentence ends inside
      const times = (text: string) => page.evaluate(t => document.getElementById('transcript')!.textContent!.split(t).length - 1, text);
      const heldWhole = async (title: string, asked: boolean) => {
        const late = room(title), more = await (async () => { if (asked) voiceNames.setRun(late.id, 'running'); await late.say([both[0]]); return late.say(both, false); })();
        if (!asked) store.db.prepare("UPDATE chunks SET path='' WHERE meetingId=?").run(late.id); // nothing to listen to: the page is told nothing about voices
        await page.locator('#meeting-button').click(); await page.locator('#meeting-list button', { hasText: title }).click();
        await page.waitForFunction(() => document.getElementById('transcript')!.textContent!.includes('then the lights'));
        assert.deepEqual(await names(), [], 'one voice: no names yet');
        await select('first and then'); voiceNames.setRun(late.id, 'running'); more(); await page.waitForTimeout(2500);
        assert.deepEqual([await times('the harbour first and then the lights.'), await page.evaluate(() => getSelection()!.toString())], [1, 'first and then'], title);
        await page.evaluate(() => getSelection()!.removeAllRanges()); await named(['Speaker A', 'Speaker B']); assert.equal(await times('the harbour first and then the lights.'), 1);
        assert.equal(store.segments(late.id).length, 2); return late;
      };
      await heldWhole('Not asked yet', false); const late = await heldWhole('Late voices', true);

      // The text is corrected while words of it are selected: the older place is not used, and the new text can be chosen from.
      const line = store.segments(late.id).find(s => s.text.includes('lights'))!, at = line.text.indexOf('harbour first');
      await select('lights'); store.db.prepare('UPDATE segments SET text=?, edits=?, revision=revision+1 WHERE id=?')
        .run(line.text.replace('harbour first', 'Harbour Festival first'), JSON.stringify([{ start: at, end: at + 22, from: 'harbour first', to: 'Harbour Festival first' }]), line.id);
      await page.waitForTimeout(1500); await page.locator('#said-by').click(); await said('The text was corrected just now. Choose the words again.');
      assert.match(errors.splice(0).join(), /^\d+: 409 \S+\/names$/, 'that one refusal, and nothing else');
      await page.waitForFunction(() => document.getElementById('transcript')!.textContent!.includes('Harbour Festival first'));
      await select('lights'); await page.locator('#said-by').click(); assert.equal(await box.locator('.nm-quote').textContent(), '“lights.”'); await page.keyboard.press('Escape');
      assert.equal(await page.evaluate(() => document.activeElement?.id), 'transcript', 'the keyboard goes on in the transcript');

      // 10. A sample being played ends when a recording starts.
      if (!compact) {
        await page.locator('.nm').first().click(); await box.locator('.nm-play').click(); assert.equal(await box.locator('.nm-play').getAttribute('aria-label'), 'Stop');
        await page.locator('#start').evaluate(b => (b as HTMLButtonElement).click()); await page.locator('#start-mic').evaluate(b => (b as HTMLButtonElement).click());
        await page.waitForFunction(() => document.querySelector('.nm-play')?.getAttribute('aria-label') !== 'Stop');
      }
      assert.deepEqual(errors, []);
    } catch (error) { await shot('failed').catch(() => {}); throw error; }
    finally { await context.close(); await app.close(); await rm(directory, { recursive: true, force: true }); }
  }
  await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, screenshots }, null, 2));
  console.log('names-check passed');
} finally { await browser?.close(); }
