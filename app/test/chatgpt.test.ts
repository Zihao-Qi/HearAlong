import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import lockfile from 'proper-lockfile';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatGptSignIn, type ChatGptOptions } from '../src/setup/chatgpt.ts';
import { moveToChatGpt } from '../src/setup/ai-settings.ts';
import { piKeysVersion, piLaunch, setPiAgentDir } from '../src/pi-command.ts';
import { AiSetup, modelChoices, type AiSettings } from '../src/setup/ai.ts';
import { fakePi, until } from './helpers/setup-pi.ts';
import type { ModelList } from '../src/setup/pi-models.ts';

/** The sign-in's stage, read for real-event waits in tests only. */
const stage = (chatgpt: ChatGptSignIn) => (chatgpt as unknown as { pending?: { exchanging: boolean; committing: boolean } }).pending;
const fakeIdToken = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
type Call = { url: string; body: URLSearchParams };

/** A sign-in with stand-ins for OpenAI's endpoints and the browser; port 0 keeps tests off 1455. */
async function signIn(t: TestContext, answer: (call: Call) => { status?: number; body: unknown } = () => ({ body: {
  access_token: 'fictional-access', refresh_token: 'fictional-refresh', id_token: fakeIdToken({ email: 'person@example.com' }), expires_in: 3600,
  scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct' } }), extra: Partial<ChatGptOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'chatgpt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls: Call[] = [], opened: string[] = [];
  let changes = 0;
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/.well-known/openid-configuration')) return new Response(JSON.stringify({ revocation_endpoint: 'https://auth.example.test/revoke' }));
    const call = { url, body: new URLSearchParams(String(init?.body ?? '')) };
    calls.push(call);
    const reply = answer(call);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }) as typeof fetch;
  const chatgpt = new ChatGptSignIn({ directory, port: 0, fetch: fetchStub, openUrl: url => opened.push(url), onChange: () => changes++,
    endpoints: { authorize: 'https://auth.example.test/authorize', token: 'https://auth.example.test/token', discovery: 'https://auth.example.test/.well-known/openid-configuration' }, ...extra });
  t.after(() => chatgpt.close());
  await chatgpt.start();
  const url = new URL(opened.at(-1)!);
  const browser = (params: Record<string, string>) => fetch(`${url.searchParams.get('redirect_uri')}?${new URLSearchParams(params)}`);
  return { directory, chatgpt, calls, opened, url, browser, changes: () => changes };
}

test('sign-in registers HearAlong with PKCE on a loopback callback, then stores a Pi credential in its own folder', async t => {
  const f = await signIn(t);
  const p = f.url.searchParams;
  assert.equal(f.url.origin + f.url.pathname, 'https://auth.example.test/authorize');
  assert.equal(p.get('client_id'), 'dynamic_agent_client');
  assert.equal(p.get('agent_name_hint'), 'HearAlong');
  assert.match(p.get('ext_agent_host_id') ?? '', /^urn:uuid:[0-9a-f-]{36}$/);
  assert.match(p.get('redirect_uri') ?? '', /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.equal(p.get('resource'), 'https://api.openai.com/v1');
  assert.ok(p.get('scope')?.split(' ').includes('chatgpt.tokens.use.direct'));
  assert.equal(f.chatgpt.status().state, 'waiting');
  assert.equal(f.chatgpt.switched(), false, 'nothing switches before the sign-in finishes');

  const page = await f.browser({ code: 'fictional-code', state: p.get('state')!, client_id: 'oaiapp_fictional' });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Signed in/);
  assert.deepEqual(f.chatgpt.status(), { state: 'in', email: 'person@example.com' });
  const exchange = f.calls[0];
  assert.equal(exchange.url, 'https://auth.example.test/token');
  assert.equal(exchange.body.get('grant_type'), 'authorization_code');
  assert.equal(exchange.body.get('client_id'), 'oaiapp_fictional', 'the issued id, never dynamic_agent_client');
  assert.equal(exchange.body.get('redirect_uri'), p.get('redirect_uri'));
  assert.ok((exchange.body.get('code_verifier') ?? '').length >= 43);

  const auth = JSON.parse(await readFile(f.chatgpt.authPath, 'utf8'));
  assert.deepEqual(Object.keys(auth), ['openai']);
  assert.equal(auth.openai.type, 'oauth');
  assert.equal(auth.openai.clientId, 'oaiapp_fictional');
  assert.equal(auth.openai.refresh, 'fictional-refresh');
  assert.ok(auth.openai.expires > Date.now() + 50 * 60_000 && auth.openai.expires < Date.now() + 3600_000, 'expiry with a margin');
  assert.equal((await stat(f.chatgpt.authPath)).mode & 0o777, 0o600);
  assert.equal(f.chatgpt.agentDir, join(f.directory, 'pi-agent'));
  assert.ok(f.chatgpt.switched() && f.chatgpt.signedIn());
});

test('an out-of-date state is answered but the sign-in keeps waiting; a refusal ends it with a short reason', async t => {
  const f = await signIn(t);
  const stale = await f.browser({ code: 'x', state: 'not-this-one', client_id: 'oaiapp_x' });
  assert.equal(stale.status, 400);
  assert.equal(f.chatgpt.status().state, 'waiting');
  const denied = await f.browser({ error: 'access_denied', state: f.url.searchParams.get('state')! });
  assert.equal(denied.status, 400);
  assert.deepEqual(f.chatgpt.status(), { state: 'out', error: 'Sign-in was cancelled.' });
  assert.equal(f.calls.length, 0, 'no code exchange after a refusal');
  assert.equal(f.chatgpt.signedIn(), false);
});

test('a grant without plan sharing, or an unexpected answer, signs nobody in', async t => {
  const noScope = await signIn(t, () => ({ body: { access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 'openid email' } }));
  await noScope.browser({ code: 'c', state: noScope.url.searchParams.get('state')!, client_id: 'oaiapp_x' });
  assert.deepEqual(noScope.chatgpt.status(), { state: 'out', error: 'This ChatGPT account can’t be used by apps.' });
  assert.equal(noScope.chatgpt.signedIn(), false);
  const failing = await signIn(t, () => ({ status: 400, body: { error: 'invalid_grant' } }));
  await failing.browser({ code: 'c', state: failing.url.searchParams.get('state')!, client_id: 'oaiapp_x' });
  assert.deepEqual(failing.chatgpt.status(), { state: 'out', error: 'ChatGPT sign-in failed. Try again.' });
  const noClient = await signIn(t);
  await noClient.browser({ code: 'c', state: noClient.url.searchParams.get('state')! });
  assert.equal(noClient.chatgpt.status().error, 'ChatGPT didn’t finish the sign-in.');
  assert.equal(noClient.calls.length, 0);
});

test('sign-out removes the credential at once, keeps HearAlong on its own folder and revokes the refresh token', async t => {
  const f = await signIn(t);
  await f.browser({ code: 'c', state: f.url.searchParams.get('state')!, client_id: 'oaiapp_fictional' });
  await f.chatgpt.signOut();
  assert.equal(f.chatgpt.signedIn(), false);
  assert.ok(f.chatgpt.switched(), 'signed out stays on HearAlong’s own folder: the old route does not come back');
  assert.deepEqual(JSON.parse(await readFile(f.chatgpt.authPath, 'utf8')), {});
  assert.deepEqual(f.chatgpt.status(), { state: 'out' });
  for (let i = 0; i < 50 && f.calls.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const revoke = f.calls[1];
  assert.equal(revoke?.url, 'https://auth.example.test/revoke');
  assert.equal(revoke.body.get('token'), 'fictional-refresh');
  assert.equal(revoke.body.get('token_type_hint'), 'refresh_token');
  assert.equal(revoke.body.get('client_id'), 'oaiapp_fictional');
});

test('a second start while waiting shows the same page again; cancel ends the listener; the host id stays across sign-ins', async t => {
  const f = await signIn(t);
  const first = f.url.searchParams.get('redirect_uri')!, host = f.url.searchParams.get('ext_agent_host_id');
  await Promise.all([f.chatgpt.start(), f.chatgpt.start()]);
  assert.deepEqual(f.opened, [f.url.toString(), f.url.toString(), f.url.toString()], 'one listener, one state, the same page');
  f.chatgpt.cancel();
  assert.deepEqual(f.chatgpt.status(), { state: 'out' });
  await assert.rejects(fetch(`${first}?state=x`), 'the listener is closed');
  await f.chatgpt.start();
  const next = new URL(f.opened.at(-1)!);
  assert.notEqual(next.searchParams.get('state'), f.url.searchParams.get('state'));
  assert.equal(next.searchParams.get('ext_agent_host_id'), host);
});

test('a repeated callback while the code is traded neither spends it twice nor ends the sign-in', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tokens = { access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 'chatgpt.tokens.use.direct' };
  const f = await signIn(t, () => ({ body: tokens }), { fetch: (async (input: string | URL | Request) => { await gate; assert.match(String(input), /\/token$/); return new Response(JSON.stringify(tokens)); }) as typeof fetch });
  const params = { code: 'c', state: f.url.searchParams.get('state')!, client_id: 'oaiapp_x' };
  const first = f.browser(params);
  await until(() => stage(f.chatgpt)?.exchanging === true, 5000, 'the first callback trading its code');
  const again = await f.browser(params);
  assert.equal(again.status, 200);
  assert.match(await again.text(), /Signing in/);
  release();
  assert.equal((await first).status, 200);
  assert.equal(f.chatgpt.status().state, 'in');
});

test('Cancel while the credential is saved (Pi holds the lock) does not undo it; the write waits and keeps other entries', async t => {
  const f = await signIn(t);
  await mkdir(f.chatgpt.agentDir, { recursive: true });
  await writeFile(f.chatgpt.authPath, JSON.stringify({ anthropic: { type: 'api_key', key: 'fictional' } }));
  const releaseLock = await lockfile.lock(f.chatgpt.authPath, { realpath: false });
  const page = f.browser({ code: 'c', state: f.url.searchParams.get('state')!, client_id: 'oaiapp_x' });
  await until(() => stage(f.chatgpt)?.committing === true, 5000, 'the traded code being saved');
  f.chatgpt.cancel();
  assert.equal(f.chatgpt.status().state, 'waiting', 'the traded code is saved, not dropped');
  await releaseLock();
  assert.equal((await page).status, 200);
  assert.equal(f.chatgpt.status().state, 'in');
  const auth = JSON.parse(await readFile(f.chatgpt.authPath, 'utf8'));
  assert.deepEqual(Object.keys(auth).sort(), ['anthropic', 'openai']);
});

test('a failed first write switches nothing', async t => {
  const f = await signIn(t);
  await mkdir(f.chatgpt.authPath, { recursive: true }); // auth.json cannot be written
  const page = await f.browser({ code: 'c', state: f.url.searchParams.get('state')!, client_id: 'oaiapp_x' });
  assert.equal(page.status, 400);
  assert.equal(f.chatgpt.switched(), false, 'the old route stays');
  assert.equal(f.chatgpt.status().state, 'out');
});

test('a busy callback port falls back to another loopback port', async t => {
  const blocker = createServer();
  await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const port = (blocker.address() as { port: number }).port;
  const f = await signIn(t, undefined, { port });
  assert.notEqual(new URL(f.url.searchParams.get('redirect_uri')!).port, String(port));
});

test('the first sign-in moves the old route’s models and consent to the new provider; nothing else changes', () => {
  assert.deepEqual(moveToChatGpt({ mainModel: 'openai-codex/gpt-6.1-sol', quickModel: 'openai-codex/gpt-6-luna', cloudMainModel: 'openai-codex/gpt-6.1-sol',
    cloudQuickModel: 'google/gemini-x', cloudConsent: { providers: ['google', 'openai-codex'], time: 1 } }, 'openai'), {
    mainModel: 'openai/gpt-6.1-sol', quickModel: 'openai/gpt-6-luna', cloudMainModel: 'openai/gpt-6.1-sol', cloudConsent: { providers: ['google', 'openai'], time: 1 },
  });
  assert.deepEqual(moveToChatGpt({ cloudMainModel: 'anthropic/x', cloudConsent: { providers: ['anthropic'], time: 1 } }, 'openai'), {});
  assert.deepEqual(moveToChatGpt({ cloudConsent: { providers: ['openai', 'openai-codex'], time: 1, legacy: true } }, 'openai'),
    { cloudConsent: { providers: ['openai'], time: 1, legacy: true } });
});

test('cloud Pi runs from HearAlong’s own folder once set; local runs keep their own', () => {
  setPiAgentDir('/fictional/data/pi-agent');
  try {
    assert.equal(piLaunch([], { mode: 'cloud', env: { PI_CODING_AGENT_DIR: '/fictional/user-pi' } }).env.PI_CODING_AGENT_DIR, '/fictional/data/pi-agent');
    assert.equal(piLaunch([], { mode: 'local', cwd: '/fictional/scratch', model: 'ollama/x' }).env.PI_CODING_AGENT_DIR, '/fictional/scratch/.pi-local');
  } finally { setPiAgentDir(undefined); }
  assert.equal(piLaunch([], { mode: 'cloud', env: { PI_CODING_AGENT_DIR: '/fictional/user-pi' } }).env.PI_CODING_AGENT_DIR, '/fictional/user-pi');
});

test('defaults come from Sign in with ChatGPT’s provider once preferred, from the old route otherwise', () => {
  const list: ModelList = { state: 'ok', count: 4, providers: ['openai', 'openai-codex'], models: ['openai-codex/gpt-6.1-sol', 'openai-codex/gpt-6-luna', 'openai/gpt-6.1-sol', 'openai/gpt-6-luna']
    .map(id => ({ id, provider: id.split('/')[0], model: id.split('/')[1], context: '272K', maxOut: '128K', thinking: true, images: true })) };
  const none = { mainModel: null, quickModel: null };
  assert.equal(modelChoices(none, list, {}).main.choice?.id, 'openai-codex/gpt-6.1-sol');
  assert.equal(modelChoices(none, list, {}, 'openai').quick.choice?.id, 'openai/gpt-6-luna');
  const onlyNew = { ...list, models: list.models.filter(m => m.provider === 'openai') };
  assert.equal(modelChoices(none, onlyNew, {}).main.choice?.id, 'openai/gpt-6.1-sol', 'either provider beats an unrelated one');
});

test('the AI row tells the page when to show the one-time switch notice and the usage-limit notice', async t => {
  const pi = await fakePi(t);
  let settings: AiSettings = { mainModel: 'openai-codex/gpt-6.1-sol', quickModel: 'openai-codex/gpt-6-luna', aiMode: 'cloud', setupSeen: true,
    cloudMainModel: 'openai-codex/gpt-6.1-sol', cloudQuickModel: 'openai-codex/gpt-6-luna', cloudConsent: { providers: ['openai-codex'], time: 1 } };
  let switched = false, signedIn = false;
  const chatgpt = { agentDir: '/fictional/data/pi-agent', switched: () => switched, signedIn: () => signedIn, close() {}, async signOut() {},
    status: () => ({ state: signedIn ? 'in' : 'out' }) } as unknown as ChatGptSignIn;
  const folderAtSave: (string | undefined)[] = [];
  const ai = new AiSetup(() => settings, async change => { folderAtSave.push(piLaunch([], { mode: 'cloud', env: pi.env }).env.PI_CODING_AGENT_DIR); settings = change; },
    { cwd: pi.cwd, env: pi.env, cloud: true, chatgpt });
  t.after(() => ai.close());
  let status = ai.status();
  assert.equal(status.chatgptNotice, true, 'AI runs through Pi’s own ChatGPT sign-in and HearAlong has none yet');
  assert.equal(status.usageLimit, false);
  settings = { ...settings, chatgptNotice: false };
  assert.equal(ai.status().chatgptNotice, false, 'Later hides it for good');

  // The first sign-in here: Pi moves to HearAlong's folder, and the old route's models and consent move to the new provider.
  switched = signedIn = true;
  ai.chatgptChanged();
  await until(() => settings.cloudMainModel === 'openai/gpt-6.1-sol', 10_000, 'the move to the new provider');
  assert.equal(settings.cloudQuickModel, 'openai/gpt-6-luna');
  assert.deepEqual(settings.cloudConsent?.providers, ['openai']);
  assert.deepEqual(folderAtSave, [pi.env.PI_CODING_AGENT_DIR], 'the models moved before Pi left the old folder');
  assert.equal(piLaunch([], { mode: 'cloud', env: pi.env }).env.PI_CODING_AGENT_DIR, '/fictional/data/pi-agent');
  status = ai.status();
  assert.equal(status.chatgptNotice, false);
  assert.equal(status.usageLimit, false);
  ai.quotaPaused = () => true;
  assert.equal(ai.status().usageLimit, true, 'paused after a limit while the plan runs the models');

  // A sign-out keeps the folder; cached model lists and warm Pi lanes are told the credentials changed.
  let version = piKeysVersion();
  signedIn = false;
  ai.chatgptChanged();
  await until(() => piKeysVersion() !== version, 10_000, 'the credentials change');
  assert.equal(piLaunch([], { mode: 'cloud', env: pi.env }).env.PI_CODING_AGENT_DIR, '/fictional/data/pi-agent');
  // A wait that ended without signing in changes nothing.
  version = piKeysVersion();
  ai.chatgptChanged();
  await ai.signOut();
  assert.equal(piKeysVersion(), version);

  // Consent for another provider does not cover the plan's models: the row says so instead of ready.
  settings = { ...settings, cloudConsent: { providers: ['anthropic'], time: 1 } };
  assert.notEqual(ai.status().state, 'ready');

  await ai.close();
  assert.equal(piLaunch([], { mode: 'cloud', env: pi.env }).env.PI_CODING_AGENT_DIR, '/fictional/data/pi-agent', 'Pi runs still ending at shutdown keep the folder');
  ai.releaseAgentDir();
  assert.equal(piLaunch([], { mode: 'cloud', env: pi.env }).env.PI_CODING_AGENT_DIR, pi.env.PI_CODING_AGENT_DIR, 'the shutdown’s last step leaves no folder behind');
});
