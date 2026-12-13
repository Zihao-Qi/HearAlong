// Usage: MEETING_TEST_CHROME=<disposable Chromium> node --experimental-strip-types scripts/ai-picks-check.ts [outDir]
// The AI dialog keeps models and consent picked but not saved when it redraws for Sign in with ChatGPT (Continue, Cancel, a
// finished sign-in). A fake Pi, stand-ins for OpenAI's endpoints and the browser; fictional data only, no model calls.
import './check-env.ts';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { startServer } from '../src/server.ts';
import { fakePi, table, until } from '../test/helpers/setup-pi.ts';
import { chooseModel, listedModels, modelValue } from './model-picker.ts';

const out = resolve(process.argv[2] ?? 'artifacts/ai-picks-check'); await mkdir(out, { recursive: true });
const cleanups: (() => unknown)[] = [], errors: string[] = [];
const owner = { after(fn: () => unknown) { cleanups.push(fn); } };
// Before the sign-in only an API key's provider is listed; after it, the plan's models too.
const KEY = ['example main 272K 128K yes yes', 'example quick 272K 128K yes no', 'example mini 272K 128K yes no'];
const PLAN = ['openai gpt-6.1-sol 272K 128K yes yes', 'openai gpt-6-luna 272K 128K yes no'];
const pi = await fakePi(owner, { table: table(KEY) });
const fakeIdToken = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const fetchStub = (async (input: string | URL | Request) => {
  if (String(input).endsWith('/.well-known/openid-configuration')) return new Response(JSON.stringify({ revocation_endpoint: 'https://auth.example.test/revoke' }));
  return new Response(JSON.stringify({ access_token: 'fictional-access', refresh_token: 'fictional-refresh', id_token: fakeIdToken({ email: 'reader@example.com' }),
    expires_in: 3600, scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' }));
}) as typeof fetch;
const browser = await chromium.launch();
const pass = (name: string) => console.log(`PASS ${name}`);
try {
  for (const width of [1280, 390]) {
    const directory = await mkdtemp(join(tmpdir(), 'ai-picks-check-')), opened: string[] = [];
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ setupSeen: true, aiMode: 'cloud',
      cloudMainModel: 'example/main', cloudQuickModel: 'example/quick', cloudConsent: { providers: ['example'], time: 1 } }));
    await pi.configure({ table: table(KEY) });
    const app = await startServer({ directory, port: 0, recognizer: null, drafts: null, quick: null, heavy: null, actions: null, board: null,
      ai: { env: pi.env }, setup: { scan: { home: join(directory, 'home'), envModelPath: null, hfHome: null }, ffmpeg: async () => ({ found: true }) },
      chatgpt: { port: 0, fetch: fetchStub, openUrl: url => opened.push(url),
        endpoints: { authorize: 'https://auth.example.test/authorize', token: 'https://auth.example.test/token', discovery: 'https://auth.example.test/.well-known/openid-configuration' } } });
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page: Page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
    try {
      const dialog = page.locator('dialog.setup-ui'), line = dialog.locator('.su-chatgpt'), consent = dialog.locator('#su-cloud-consent');
      const listedModelsCount = async () => (await listedModels(dialog, 'quick')).length;
      await page.goto(`${app.url}/setup`);
      await page.locator('[data-setup-row="ai"]').getByRole('button', { name: /^(Change|Choose models|Other options)$/ }).first().click();
      await line.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).waitFor();
      assert.equal(await modelValue(dialog, 'quick'), 'example/quick');
      assert.equal(await consent.isChecked(), true);
      // Picked, not saved: another Quick model and no consent.
      await chooseModel(dialog, 'quick', 'example/mini');
      await consent.uncheck();
      await line.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
      await line.getByText('Finish in your browser', { exact: true }).waitFor();
      assert.equal(await modelValue(dialog, 'quick'), 'example/mini', 'Continue with ChatGPT dropped the Quick pick');
      assert.equal(await modelValue(dialog, 'main'), 'example/main');
      assert.equal(await consent.isChecked(), false, 'Continue with ChatGPT dropped the consent change');
      await line.getByRole('button', { name: 'Cancel', exact: true }).click();
      await line.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).waitFor();
      assert.equal(await modelValue(dialog, 'quick'), 'example/mini', 'Cancel dropped the Quick pick');
      assert.equal(await consent.isChecked(), false, 'Cancel dropped the consent change');
      const savedQuick = async () => JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8')).cloudQuickModel;
      assert.equal(await savedQuick(), 'example/quick', 'the pick was saved, not carried');
      pass(`${width}: Continue with ChatGPT and Cancel keep the models and consent picked here`);

      // A finished sign-in adds the plan's models: the unsaved picks stay.
      await line.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
      await line.getByText('Finish in your browser', { exact: true }).waitFor();
      await pi.configure({ table: table([...KEY, ...PLAN]) });
      const url = new URL(opened.at(-1)!);
      const answer = await fetch(`${url.searchParams.get('redirect_uri')}?${new URLSearchParams({ code: 'fictional-code', state: url.searchParams.get('state')!, client_id: 'oaiapp_fictional' })}`);
      assert.equal(answer.status, 200);
      await line.getByText('ChatGPT · reader@example.com', { exact: true }).waitFor();
      await until(async () => (await listedModelsCount()) === KEY.length + PLAN.length, 10_000, 'the plan’s models in the dialog');
      assert.equal(await modelValue(dialog, 'quick'), 'example/mini', 'the sign-in dropped the Quick pick');
      assert.equal(await modelValue(dialog, 'main'), 'example/main');
      assert.equal(await consent.isChecked(), false, 'the sign-in dropped the consent change');
      assert.equal(await savedQuick(), 'example/quick', 'the pick was saved before Save, not carried');
      await consent.check();
      await dialog.getByRole('button', { name: 'Save', exact: true }).click(); await dialog.waitFor({ state: 'detached' });
      const saved = JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'));
      assert.equal(saved.cloudQuickModel, 'example/mini'); assert.equal(saved.cloudMainModel, 'example/main');
      pass(`${width}: a finished sign-in keeps the Quick pick and the consent change, and Save stores them`);
      await page.screenshot({ path: join(out, `${width}-saved.png`) });
    } finally { await context.close(); await app.close(); await rm(directory, { recursive: true, force: true }); }
  }
  assert.deepEqual(errors, []);
  console.log('PASS AI dialog keeps unsaved picks across sign-in redraws at both widths');
} finally { await browser.close(); for (const cleanup of cleanups.reverse()) await cleanup(); }
