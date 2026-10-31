import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAsyncServer, type AsyncRequestListener } from './helpers/http.ts';
import { createPageReader, readableHtml, WEB_LIMITS, type WebNetwork } from '../pi-extensions/web-http.ts';
import { safeWebUrl } from '../pi-extensions/web-url.ts';
import { createWebTools } from '../pi-extensions/web-search.ts';
import { pathDecision } from '../pi-extensions/read-scope.ts';
import { webEvidence, checkWebSource } from '../src/actions.ts';
import { EvidenceRecorder } from '../src/plans/evidence.ts';
import { toolResultOf } from '../src/pi-task.ts';
import { Cooldowns, COOLDOWN_MS, webRateLimited } from '../src/quota.ts';

const network: WebNetwork = { resolve: async () => [{ address: '127.0.0.1', family: 4 }], publicAddress: address => address === '127.0.0.1', timeoutMs: 2000 };
async function serve(t: TestContext, handler: AsyncRequestListener, host = '127.0.0.1', port = 0) {
  const server = createAsyncServer(t, handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  t.after(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }));
  return { port: (server.address() as { port: number }).port, url: `http://fictional.test:${(server.address() as { port: number }).port}` };
}
function tool(web: ReturnType<typeof createWebTools>, name: string) {
  return web.tools.find(tool => tool.name === `hearalong_${name}`)! as unknown as { execute: (id: string, args: any) => Promise<any> };
}

test('pages stop at the body cap instead of refusing large Content-Length or waiting for EOF; UTF-8 and cut tags are safe', async t => {
  const cap = WEB_LIMITS.pageBytes, quote = 'Fictional lanterns stay on shelf seven.';
  const closed = new Map<string, Promise<void>>();
  const { url } = await serve(t, (req, res) => {
    closed.set(req.url!, new Promise<void>(resolve => res.once('close', resolve)));
    res.setHeader('Content-Type', req.url === '/tag' || req.url === '/raw' ? 'text/html' : 'text/plain');
    if (req.url === '/short') { res.end(quote); return; }
    if (req.url === '/length') res.setHeader('Content-Length', cap * 10);
    let body: Buffer;
    if (req.url === '/utf8') body = Buffer.concat([Buffer.alloc(cap - 2, 'a'), Buffer.from('💡more')]);
    else if (req.url === '/utf8-complete') body = Buffer.concat([Buffer.alloc(cap - 4, 'a'), Buffer.from('💡more')]);
    else if (req.url === '/tag') {
      const prefix = `<p>${quote}</p>`;
      body = Buffer.from(prefix + ' '.repeat(cap - Buffer.byteLength(prefix) - 6) + '<scrip' + 't>UNREAD_SCRIPT</script>');
    } else if (req.url === '/raw') body = Buffer.from(`<p>${quote}</p><script>` + 'HIDDEN_SCRIPT'.repeat(cap));
    else body = Buffer.from(quote + '\n' + 'a'.repeat(cap));
    // Intentionally never end: the client must destroy the response immediately at its own byte cap.
    res.write(body);
  });
  const read = createPageReader(network);
  for (const path of ['/length', '/chunked', '/utf8', '/utf8-complete', '/tag', '/raw']) {
    const page = await read(url + path);
    assert.equal((page as { truncated?: boolean }).truncated, true, path);
    assert.equal(page.error, null); assert.ok(Buffer.byteLength(page.content) <= cap);
    assert.ok(!page.content.includes('\ufffd'), 'a split UTF-8 code point is withheld, not replaced');
    if (path === '/utf8') assert.equal(page.content, 'a'.repeat(cap - 2));
    else if (path === '/utf8-complete') assert.equal(page.content, 'a'.repeat(cap - 4) + '💡');
    else assert.match(page.content, /Fictional lanterns stay on shelf seven\./);
    if (path === '/tag' || path === '/raw') assert.equal(page.content, quote);
    await closed.get(path);
  }
  const short = await read(url + '/short');
  assert.equal((short as { truncated?: boolean }).truncated, false); assert.equal(short.content, quote);
});

test('truncated fetched pages remain normal action/plan evidence, carry a model-facing note, and can be read from cache', async t => {
  const quote = 'Fictional lanterns stay on shelf seven.';
  const { url } = await serve(t, (_req, res) => { res.setHeader('Content-Type', 'text/plain'); res.end(quote + '\n' + 'a'.repeat(WEB_LIMITS.pageBytes)); });
  const web = createWebTools({ network }), args = { url };
  const fetched = await tool(web, 'fetch_content').execute('f', args);
  assert.equal(fetched.isError, false);
  assert.equal(fetched.structuredContent.urls[0].truncated, true);
  assert.match(fetched.content[0].text, /truncated.*512 KiB/i);
  const result = toolResultOf({ toolName: 'hearalong_fetch_content', toolCallId: 'f', isError: fetched.isError, result: fetched }, args);
  const evidence = webEvidence([result]);
  assert.equal(checkWebSource({ id: 1, url, quote }, evidence).status, 'quote found');
  assert.notEqual(evidence.pages[url].failed, true);
  const folder = await mkdtemp(join(tmpdir(), 'fictional-truncated-evidence-')); t.after(() => rm(folder, { recursive: true, force: true }));
  const recorder = new EvidenceRecorder(folder, { cwd: folder, locate: async () => null });
  await recorder.record(result);
  const saved = await recorder.read();
  assert.equal(saved.items.length, 1);
  assert.ok(saved.items[0].tool === 'fetch' && saved.items[0].text.startsWith(quote));
  const cached = await tool(web, 'get_search_content').execute('g', { responseId: fetched.details.responseId, urlIndex: 0, limit: 100 });
  assert.match(cached.content[0].text, /Fictional lanterns/); assert.equal(cached.details.url, url);
});

test('Exa prefers IPv4 after validating every DNS answer; page requests still pin the original first answer', async t => {
  const seen: string[] = [];
  const ipv4 = await serve(t, (_req, res) => {
    seen.push('IPv4'); res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'Title: Fictional\nURL: https://example.test/page\nText: Fictional public summary.' }] } }));
  });
  await serve(t, (_req, res) => { seen.push('IPv6'); res.setHeader('Content-Type', 'text/plain'); res.end('Fictional IPv6 page.'); }, '::1', ipv4.port);
  const dual: WebNetwork = { ...network, resolve: async () => [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }], publicAddress: address => ['::1', '127.0.0.1'].includes(address) };
  const web = createWebTools({ endpoint: ipv4.url, network: dual });
  const result = await tool(web, 'web_search').execute('s', { query: 'fictional' });
  assert.equal(result.structuredContent.queries[0].results.length, 1);
  assert.deepEqual(seen, ['IPv4']);
  assert.equal((await createPageReader(dual)(ipv4.url)).content, 'Fictional IPv6 page.');
  assert.deepEqual(seen, ['IPv4', 'IPv6']);
  const mixed = { ...dual, resolve: async () => [{ address: '10.0.0.1', family: 4 }, { address: '127.0.0.1', family: 4 }] };
  await assert.rejects(tool(createWebTools({ endpoint: ipv4.url, network: mixed }), 'web_search').execute('s', { query: 'fictional' }), /after DNS/);
  assert.equal(seen.length, 2, 'an approved IPv4 answer must not hide any disallowed answer');
});

for (const [path, expected, limited] of [
  ['/429', /rate limited.*429/i, true],
  ['/403', /access refused from this network.*403/i, false],
  ['/500', /search failed.*500/i, false],
  ['/rpc-error', /Exa search failed\./, false],
  ['/tool-error', /Exa search failed\./, false],
  ['/meta', /rate limited/i, true],
  ['/meta-false', /Exa search failed\./, false],
] as const) test(`Exa ${path} starts a web cooldown only for an actual rate-limit signal`, async t => {
  let requests = 0;
  const { url } = await serve(t, (_req, res) => {
    requests++;
    res.setHeader('Content-Type', 'application/json');
    if (/^\/\d+$/.test(path)) { res.writeHead(Number(path.slice(1))); res.end('Untrusted response says rate limited 429.'); return; }
    const result = path === '/rpc-error' ? { error: { code: 429, message: 'rate limited' } }
      : { result: { isError: true, _meta: { 'ai.exa/rateLimited': path === '/meta' }, content: [{ type: 'text', text: 'rate limited 429' }] } };
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...result }));
  });
  let message = '';
  await assert.rejects(tool(createWebTools({ endpoint: url, network }), 'web_search').execute('s', { query: 'fictional' }), error => {
    assert.ok(error instanceof Error); message = error.message; assert.match(message, expected); return true;
  });
  const result = toolResultOf({ toolName: 'hearalong_web_search', toolCallId: 's', isError: true, result: { content: [{ type: 'text', text: message }] } }, { query: 'fictional' });
  assert.equal(webRateLimited(result), limited);
  const cooldowns = new Cooldowns(() => 1);
  if (webRateLimited(result)) cooldowns.hit('web', 'fictional-search');
  assert.equal(cooldowns.pausedUntil('web'), limited ? 1 + COOLDOWN_MS : null);
  assert.equal(cooldowns.pausedUntil('model'), null); assert.equal(requests, 1);
});

test('empty DNS labels and double trailing dots are rejected before DNS, while one trailing dot remains valid', async () => {
  let resolutions = 0;
  const read = createPageReader({ ...network, resolve: async () => { resolutions++; throw new Error('Unexpected DNS query'); } });
  for (const host of ['127.1..', '0177.0.0.1..', '0x7f000001..', 'example.test..', 'example..test', '.example.test']) {
    const url = `http://${host}/`;
    assert.equal(safeWebUrl(url), false, host);
    assert.ok(pathDecision('hearalong_fetch_content', { url }, '/fictional/scratch', []), host);
    await assert.rejects(read(url), /Non-public/, host);
  }
  assert.equal(resolutions, 0);
  assert.equal(safeWebUrl('https://example.test./'), true);
  assert.equal(safeWebUrl('https://127.1./'), false);
  assert.equal(safeWebUrl('https://[2001:4860:4860::8888]/'), true);
});

test('Unicode case expansion before tags never shifts raw-element/title/head offsets', () => {
  const parsed = readableHtml('İ<HEAD><TITLE>Fictional İ guide</TITLE><STYLE>HIDDEN_HEAD</STYLE></HEAD><p>Visible İ text.</p><ScRiPt>HIDDEN_SCRIPT_İ</sCrIpT><STYLE>HIDDEN_STYLE</STYLE><p>Final İ line.</p>');
  assert.equal(parsed.title, 'Fictional İ guide');
  assert.ok(parsed.content.includes('Visible İ text.')); assert.ok(parsed.content.includes('Final İ line.'));
  assert.ok(!parsed.content.includes('HIDDEN')); assert.ok(!parsed.content.includes('Fictional İ guide'));
  assert.equal(readableHtml('İ'.repeat(1000) + '<script>HIDDEN_SCRIPT</script><p>End.</p>').content, 'İ'.repeat(1000) + '\nEnd.');
});
