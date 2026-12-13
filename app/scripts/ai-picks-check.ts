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
import { chooseModel, modelValue } from './model-picker.ts';

const out = resolve(process.argv[2] ?? 'artifacts/ai-picks-check'); await mkdir(out, { recursive: true });
const cleanups: (() => unknown)[] = [], errors: string[] = [];
const owner = { after(fn: () => unknown) { cleanups.push(fn); } };
const models = (provider: string) => table([`${provider} gpt-6.1-sol 272K 128K yes yes`, `${provider} gpt-6-luna 272K 128K yes no`, `${provider} gpt-6-mini 272K 128K yes no`]);
const pi = await fakePi(owner, { table: models('openai-codex') });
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
    await writeFile(join(directory, 'settings.json'), JSON.stringify({ setupSeen: true, aiMode: 'cloud', chatgptNotice: false,
      cloudMainModel: 'openai-codex/gpt-6.1-sol', cloudQuickModel: 'openai-codex/gpt-6-luna', cloudConsent: { providers: ['openai-codex'], time: 1 } }));
    await pi.configure({ table: models('openai-codex') });
    const app = await startServer({ directory, port: 0, recognizer: null, drafts: null, quick: null, heavy: null, actions: null, board: null,
      ai: { env: pi.env }, setup: { scan: { home: join(directory, 'home'), envModelPath: null, hfHome: null }, ffmpeg: async () => ({ found: true }) },
      chatgpt: { port: 0, fetch: fetchStub, openUrl: url => opened.push(url),
        endpoints: { authorize: 'https://auth.example.test/authorize', token: 'https://auth.example.test/token', discovery: 'https://auth.example.test/.well-known/openid-configuration' } } });
    const context = await browser.newContext({ viewport: { width, height: 900 } });
    const page: Page = await context.newPage(); page.on('pageerror', e => errors.push(e.message));
    try {
      const dialog = page.locator('dialog.setup-ui'), line = dialog.locator('.su-chatgpt'), consent = dialog.locator('#su-cloud-consent');
      await page.goto(`${app.url}/setup`);
      await page.locator('[data-setup-row="ai"]').getByRole('button', { name: /^(Change|Choose models|Other options)$/ }).first().click();
      await line.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).waitFor();
      assert.equal(await modelValue(dialog, 'quick'), 'openai-codex/gpt-6-luna');
      assert.equal(await consent.isChecked(), true);
      // Picked, not saved: another Quick model and no consent.
      await chooseModel(dialog, 'quick', 'openai-codex/gpt-6-mini');
      await consent.uncheck();
      await line.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
      await line.getByText('Finish in your browser', { exact: true }).waitFor();
      assert.equal(await modelValue(dialog, 'quick'), 'openai-codex/gpt-6-mini', 'Continue with ChatGPT dropped the Quick pick');
      assert.equal(await modelValue(dialog, 'main'), 'openai-codex/gpt-6.1-sol');
      assert.equal(await consent.isChecked(), false, 'Continue with ChatGPT dropped the consent change');
      await line.getByRole('button', { name: 'Cancel', exact: true }).click();
      await line.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).waitFor();
      assert.equal(await modelValue(dialog, 'quick'), 'openai-codex/gpt-6-mini', 'Cancel dropped the Quick pick');
      assert.equal(await consent.isChecked(), false, 'Cancel dropped the consent change');
      const savedQuick = async () => JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8')).cloudQuickModel;
      assert.equal(await savedQuick(), 'openai-codex/gpt-6-luna', 'the pick was saved, not carried');
      pass(`${width}: Continue with ChatGPT and Cancel keep the models and consent picked here`);

      // A finished sign-in moves Pi's own ChatGPT models to the new provider: the unsaved pick moves with them.
      await line.getByRole('button', { name: 'Continue with ChatGPT', exact: true }).click();
      await line.getByText('Finish in your browser', { exact: true }).waitFor();
      await pi.configure({ table: models('openai') });
      const url = new URL(opened.at(-1)!);
      const answer = await fetch(`${url.searchParams.get('redirect_uri')}?${new URLSearchParams({ code: 'fictional-code', state: url.searchParams.get('state')!, client_id: 'oaiapp_fictional' })}`);
      assert.equal(answer.status, 200);
      await line.getByText('ChatGPT · reader@example.com', { exact: true }).waitFor();
      await until(async () => await modelValue(dialog, 'main') === 'openai/gpt-6.1-sol', 10_000, 'the dialog after the sign-in');
      assert.equal(await modelValue(dialog, 'quick'), 'openai/gpt-6-mini', 'the sign-in dropped the Quick pick');
      // The provider changed, so the consent asked for is a new one: it follows what was saved (moved with the models).
      assert.equal(await consent.isChecked(), true);
      assert.equal(await savedQuick(), 'openai/gpt-6-luna', 'the pick was saved before Save, not carried');
      await dialog.getByRole('button', { name: 'Save', exact: true }).click(); await dialog.waitFor({ state: 'detached' });
      const saved = JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'));
      assert.equal(saved.cloudQuickModel, 'openai/gpt-6-mini'); assert.equal(saved.cloudMainModel, 'openai/gpt-6.1-sol');
      pass(`${width}: a finished sign-in keeps the Quick pick, moved to the new provider, and Save stores it`);
      await page.screenshot({ path: join(out, `${width}-saved.png`) });
    } finally { await context.close(); await app.close(); await rm(directory, { recursive: true, force: true }); }
  }
  assert.deepEqual(errors, []);
  console.log('PASS AI dialog keeps unsaved picks across sign-in redraws at both widths');
} finally { await browser.close(); for (const cleanup of cleanups.reverse()) await cleanup(); }
