// Sign in with ChatGPT (OpenAI's token sharing for open-source apps): HearAlong registers itself by name, keeps the tokens in
// its own Pi folder, and Pi's `openai` provider uses them against api.openai.com and refreshes them under the same file lock.
// https://developers.openai.com/siwc/token-sharing-open-source — PKCE, loopback callback on 127.0.0.1, no client secret.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';

export const CHATGPT_PROVIDER = 'openai';
export const USAGE_URL = 'https://chatgpt.com/settings/usage';
const APP_NAME = 'HearAlong';
const DYNAMIC_CLIENT = 'dynamic_agent_client';
const RESOURCE = 'https://api.openai.com/v1';
const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_SCOPE}`;
const CALLBACK_PATH = '/auth/callback';
const DEFAULT_PORT = 1455;
/** Pi refreshes a token this long before it expires (the same margin Pi's own sign-in stores). */
const EXPIRY_MARGIN_MS = 3 * 60_000;
const WAIT_MS = 10 * 60_000;
const REQUEST_MS = 30_000;
export const CHATGPT_ENDPOINTS = {
  authorize: 'https://auth.openai.com/api/accounts/authorize',
  token: 'https://auth.openai.com/api/accounts/oauth/token',
  discovery: 'https://auth.openai.com/.well-known/openid-configuration',
};

export type ChatGptStatus = { state: 'out' | 'waiting' | 'in'; email?: string; url?: string; error?: string };
export type ChatGptOptions = {
  /** The app's data folder: HearAlong's own Pi folder is `<directory>/pi-agent`. */
  directory: string;
  fetch?: typeof fetch;
  /** Opens the sign-in page in the user's browser (the server passes macOS `open`; the Setup row also links to the page). */
  openUrl?: (url: string) => void;
  port?: number;
  endpoints?: Partial<typeof CHATGPT_ENDPOINTS>;
  clock?: () => number;
  /** Told when the state changes (signed in or out, a wait ended). */
  onChange?: () => void;
};
/** `exchanging`: a callback is trading its code (later ones are told so). `committing`: the code is traded; only saving is left, and Cancel or the timeout no longer end it. */
type Pending = { server: Server; state: string; verifier: string; redirect: string; url: string; timer: NodeJS.Timeout; controller: AbortController; done: boolean; exchanging: boolean; committing: boolean };
type Meta = { hostId?: string; email?: string; switched?: boolean };

const base64url = (bytes: Buffer) => bytes.toString('base64url');
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const page = (title: string, text: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title></head>`
  + `<body style="font:16px system-ui,-apple-system,sans-serif;color:#18212F;background:#F4F6F9;display:flex;justify-content:center;padding:64px 16px">`
  + `<main style="max-width:420px"><h1 style="font-size:22px;font-weight:600;margin:0 0 8px">${title}</h1><p style="margin:0;color:#3B4657">${text}</p></main></body></html>`;
/** Display only: the email claim of the ID token (never used to authorize anything). */
function emailOf(idToken: unknown): string | undefined {
  if (typeof idToken !== 'string') return undefined;
  try {
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8'));
    return typeof claims?.email === 'string' && claims.email.length <= 320 ? claims.email : undefined;
  } catch { return undefined; }
}

export class ChatGptSignIn {
  readonly agentDir: string;
  readonly authPath: string;
  private readonly metaPath: string;
  private readonly options: ChatGptOptions;
  private pending?: Pending;
  private error?: string;
  private closed = false;
  private starting: Promise<unknown> = Promise.resolve();
  constructor(options: ChatGptOptions) {
    this.options = options;
    this.agentDir = join(options.directory, 'pi-agent');
    this.authPath = join(this.agentDir, 'auth.json');
    this.metaPath = join(this.agentDir, 'hearalong.json');
  }
  private get endpoints() { return { ...CHATGPT_ENDPOINTS, ...this.options.endpoints }; }
  private now() { return (this.options.clock ?? Date.now)(); }
  /**
   * HearAlong has its own Pi folder (a sign-in here once saved its credential): Pi runs from it, and the old route through the
   * user's Pi ends, also after signing out. Marked only after a credential was written, so a failed first sign-in switches nothing.
   */
  switched(): boolean { return this.meta().switched === true && existsSync(this.authPath); }
  signedIn(): boolean {
    if (!this.switched()) return false;
    try {
      const credential = JSON.parse(readFileSync(this.authPath, 'utf8'))?.[CHATGPT_PROVIDER];
      return credential?.type === 'oauth' && typeof credential.refresh === 'string' && typeof credential.clientId === 'string';
    } catch { return false; }
  }
  private meta(): Meta {
    try { const value = JSON.parse(readFileSync(this.metaPath, 'utf8')); return isObject(value) ? value as Meta : {}; } catch { return {}; }
  }
  private async saveMeta(change: Meta) {
    await mkdir(this.agentDir, { recursive: true, mode: 0o700 });
    // Whole-file replace: switched() reads this file, and a half-written one must never look like "not switched".
    const temporary = `${this.metaPath}.${randomUUID()}.tmp`;
    try { await writeFile(temporary, JSON.stringify({ ...this.meta(), ...change }), { mode: 0o600, flag: 'wx' }); await rename(temporary, this.metaPath); }
    finally { await rm(temporary, { force: true }).catch(() => {}); }
  }
  status(): ChatGptStatus {
    if (this.pending && !this.pending.done) return { state: 'waiting', url: this.pending.url };
    if (this.signedIn()) return { state: 'in', ...(this.meta().email ? { email: this.meta().email } : {}) };
    return { state: 'out', ...(this.error ? { error: this.error } : {}) };
  }
  /**
   * Changes auth.json under Pi's own lock, so a Pi refreshing a token at the same moment never loses or undoes the change. The new
   * file replaces the old one whole (written beside it, then renamed), so no reader ever sees half of it.
   */
  private async update(change: (current: Record<string, unknown>) => Record<string, unknown>) {
    await mkdir(this.agentDir, { recursive: true, mode: 0o700 });
    let compromised: Error | undefined;
    // A lost lock (the Mac slept past its staleness) must not crash HearAlong: the write is given up instead.
    const release = await lockfile.lock(this.authPath, { realpath: false, stale: 30_000, retries: { retries: 60, minTimeout: 20, maxTimeout: 500 }, onCompromised: error => { compromised = error; } });
    const temporary = `${this.authPath}.${randomUUID()}.tmp`;
    try {
      let current: unknown = {};
      try { current = JSON.parse(await readFile(this.authPath, 'utf8')); } catch { /* A missing or unreadable file is replaced. */ }
      await writeFile(temporary, JSON.stringify(change(isObject(current) ? current : {}), null, 2), { mode: 0o600, flag: 'wx' });
      if (compromised) throw compromised;
      await rename(temporary, this.authPath);
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
      await release().catch(() => {});
    }
  }
  private listen(port: number): Promise<Server> {
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => { this.callback(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); }); });
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(server); });
    });
  }
  /**
   * Starts a sign-in: a loopback listener first, then the browser. Starts run one at a time; while one waits, another start only
   * shows its page again (one listener, one state).
   */
  start(): Promise<ChatGptStatus> {
    const run = this.starting.catch(() => {}).then(() => this.startNow());
    this.starting = run;
    return run;
  }
  private async startNow(): Promise<ChatGptStatus> {
    if (this.closed) throw new Error('HearAlong is closing.');
    if (this.pending && !this.pending.done) { this.options.openUrl?.(this.pending.url); return this.status(); }
    this.error = undefined;
    let hostId = this.meta().hostId;
    if (!hostId || !/^[0-9a-f-]{36}$/.test(hostId)) { hostId = randomUUID(); await this.saveMeta({ hostId }); }
    // OpenAI allows any loopback port ("only the port may vary"); 1455 is the documented one, another if it is busy.
    let server: Server;
    try { server = await this.listen(this.options.port ?? DEFAULT_PORT); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || this.options.port === 0) throw error;
      server = await this.listen(0);
    }
    if (this.closed) { server.close(); throw new Error('HearAlong is closing.'); }
    const port = (server.address() as { port: number }).port;
    const redirect = `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    const verifier = base64url(randomBytes(32));
    const state = base64url(randomBytes(32));
    const url = new URL(this.endpoints.authorize);
    url.search = new URLSearchParams({
      client_id: DYNAMIC_CLIENT, agent_name_hint: APP_NAME, ext_agent_host_id: `urn:uuid:${hostId}`,
      response_type: 'code', redirect_uri: redirect, resource: RESOURCE, scope: SCOPE, state,
      code_challenge: base64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', nonce: base64url(randomBytes(32)),
    }).toString();
    const pending: Pending = { server, state, verifier, redirect, url: url.toString(), controller: new AbortController(), done: false, exchanging: false, committing: false,
      timer: setTimeout(() => this.finish(pending, 'Sign-in timed out. Try again.'), WAIT_MS).unref() };
    this.pending = pending;
    this.options.openUrl?.(pending.url);
    this.options.onChange?.();
    return this.status();
  }
  /** Ends a sign-in. Only `force` (the sign-in's own end, sign-out, shutdown) ends one whose code is already traded. */
  private finish(pending: Pending, error?: string, force = false) {
    if (pending.done || (pending.committing && !force)) return;
    pending.done = true;
    clearTimeout(pending.timer);
    pending.controller.abort();
    this.closeServer(pending.server);
    if (this.pending === pending) { this.pending = undefined; this.error = error; }
    this.options.onChange?.();
  }
  /** Cancel (the user): ends a waiting sign-in, but not one that is already saving its credential. */
  cancel() { if (this.pending) this.finish(this.pending); }
  /** Sign-out and shutdown: ends any sign-in, also one that is saving (it then saves nothing). */
  private abandon() {
    const pending = this.pending;
    if (!pending || pending.done) return;
    pending.done = true; clearTimeout(pending.timer); pending.controller.abort(); this.closeServer(pending.server); this.pending = undefined;
  }
  /** Stops listening; an answer still being sent to the browser tab gets a moment to arrive (its connection closes after it). */
  private closeServer(server: Server) {
    server.close();
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), 1000).unref();
  }
  private async callback(req: IncomingMessage, res: ServerResponse) {
    const pending = this.pending;
    const reply = (status: number, title: string, text: string) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' }); res.end(page(title, text)); };
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!pending || pending.done || url.pathname !== CALLBACK_PATH) { reply(404, 'Not found', 'Start signing in from HearAlong.'); return; }
    // A different state is an old or foreign link: answer it, but keep waiting for the real one.
    if (url.searchParams.get('state') !== pending.state) { reply(400, 'This link is out of date', 'Start signing in again from HearAlong.'); return; }
    // A second callback while the first trades its code (a reload, a resent request) must not spend the code twice or end the sign-in.
    if (pending.exchanging) { reply(200, 'Signing in…', 'Go back to HearAlong.'); return; }
    const failed = (message: string) => { reply(400, 'Not signed in', `${message} You can close this tab.`); this.finish(pending, message, true); };
    const oauthError = url.searchParams.get('error');
    if (oauthError) { failed(oauthError === 'access_denied' ? 'Sign-in was cancelled.' : 'ChatGPT sign-in failed.'); return; }
    const code = url.searchParams.get('code'), clientId = url.searchParams.get('client_id')?.trim();
    if (!code || !clientId || clientId === DYNAMIC_CLIENT) { failed('ChatGPT didn’t finish the sign-in.'); return; }
    pending.exchanging = true;
    try {
      const token = await this.request(this.endpoints.token, { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: pending.verifier, redirect_uri: pending.redirect, resource: RESOURCE }, pending.controller.signal);
      const scopes = typeof token.scope === 'string' ? token.scope.split(/\s+/).filter(Boolean) : [];
      if (!scopes.includes(DIRECT_SCOPE)) throw Object.assign(new Error('This ChatGPT account can’t be used by apps.'), { shown: true });
      if (typeof token.access_token !== 'string' || typeof token.refresh_token !== 'string' || typeof token.expires_in !== 'number' || !(token.expires_in > 0)) throw new Error('Unexpected answer from ChatGPT.');
      if (pending.done) { reply(400, 'Not signed in', 'Start signing in again from HearAlong.'); return; }
      pending.committing = true;
      const credential = { type: 'oauth', access: token.access_token, refresh: token.refresh_token, expires: this.now() + token.expires_in * 1000 - EXPIRY_MARGIN_MS, clientId, scopes };
      await this.update(current => pending.done ? current : { ...current, [CHATGPT_PROVIDER]: credential });
      if (pending.done) { reply(400, 'Not signed in', 'Start signing in again from HearAlong.'); return; } // signed out or shut down meanwhile
      await this.saveMeta({ email: emailOf(token.id_token), switched: true });
      reply(200, 'Signed in', 'You can close this tab and go back to HearAlong.');
      this.finish(pending, undefined, true);
    } catch (error) {
      if (pending.done) { reply(400, 'Not signed in', 'Start signing in again from HearAlong.'); return; }
      failed((error as { shown?: boolean }).shown ? (error as Error).message : 'ChatGPT sign-in failed. Try again.');
    }
  }
  private async request(endpoint: string, form: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const response = await (this.options.fetch ?? fetch)(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, redirect: 'error',
      body: new URLSearchParams(form).toString(), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]) : AbortSignal.timeout(REQUEST_MS),
    });
    if (!response.ok) throw new Error(`ChatGPT answered ${response.status}.`);
    const text = await response.text();
    if (!text.trim()) return {};
    const value = JSON.parse(text);
    if (!isObject(value)) throw new Error('Unexpected answer from ChatGPT.');
    return value;
  }
  /** Removes the tokens here at once, then asks OpenAI to revoke the refresh token (best effort: signing out never waits on it). */
  async signOut(): Promise<void> {
    this.abandon();
    this.error = undefined;
    let removed: Record<string, unknown> | undefined;
    if (this.switched()) await this.update(current => { const { [CHATGPT_PROVIDER]: credential, ...rest } = current; removed = isObject(credential) ? credential : undefined; return rest; });
    await this.saveMeta({ email: undefined });
    this.options.onChange?.();
    const refresh = removed?.refresh, clientId = removed?.clientId;
    if (typeof refresh === 'string' && typeof clientId === 'string') void this.revoke(refresh, clientId).catch(() => {});
  }
  private async revoke(token: string, clientId: string) {
    const response = await (this.options.fetch ?? fetch)(this.endpoints.discovery, { redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS) });
    const endpoint = response.ok ? (await response.json())?.revocation_endpoint : undefined;
    if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) return;
    await this.request(endpoint, { token, token_type_hint: 'refresh_token', client_id: clientId });
  }
  close() { this.closed = true; this.abandon(); }
}
