import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAsyncServer } from './helpers/http.ts';
import { createPageReader, createWebHttp, readableHtml, WEB_LIMITS, type WebNetwork } from '../pi-extensions/web-http.ts';
import { publicWebAddress, safeWebUrl } from '../pi-extensions/web-url.ts';
import { createWebTools } from '../pi-extensions/web-search.ts';
import { webEvidence } from '../src/actions.ts';
import { toolResultOf } from '../src/pi-task.ts';
import { EvidenceRecorder } from '../src/plans/evidence.ts';
import { planProgress, updatePlanProgress, ItemScanner } from '../src/progress.ts';

const loopbackNetwork: WebNetwork = {
  resolve: async host => [{ address: host === 'private.test' ? '10.0.0.1' : '127.0.0.1', family: 4 }],
  publicAddress: address => address === '127.0.0.1', timeoutMs: 1000,
};
async function server(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  const instance = createAsyncServer(t, handler);
  await new Promise<void>(resolve => instance.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => { instance.closeAllConnections(); instance.close(error => error ? reject(error) : resolve()); }));
  return `http://fictional.test:${(instance.address() as { port: number }).port}`;
}
const rpc = (text = 'Title: Fictional lantern guide\nURL: https://example.test/lantern\nText: Lanterns belong on shelf seven.') => ({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });
function tool(web: ReturnType<typeof createWebTools>, name: string) {
  // Deliberately exercise the extension's execute methods, not a separate adapter.
  return web.tools.find(tool => tool.name === `hearalong_${name}`)! as unknown as { execute: (id: string, args: any, signal?: AbortSignal) => Promise<any> };
}

test('anonymous Exa sends only query/count inside fixed tools/call, parses SSE, and never follows redirects', async t => {
  let requests = 0;
  const endpoint = await server(t, async (req, res) => {
    requests++;
    let body = ''; for await (const chunk of req) body += chunk;
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/mcp?tools=web_search_exa');
    assert.deepEqual(JSON.parse(body), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_search_exa', arguments: { query: 'fictional lantern', numResults: 2 } } });
    for (const header of ['authorization', 'cookie', 'x-api-key', 'x-exa-source', 'x-exa-integration']) assert.equal(req.headers[header], undefined);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(`event: message\ndata: ${JSON.stringify(rpc())}\n\n`);
  });
  const web = createWebTools({ endpoint: endpoint + '/mcp?tools=web_search_exa', network: loopbackNetwork });
  const result = await tool(web, 'web_search').execute('s', { query: 'fictional lantern', numResults: 2 });
  assert.equal(result.details.provider, 'exa'); assert.equal(result.structuredContent.queries[0].results[0].snippet, 'Lanterns belong on shelf seven.');
  const saved = await tool(web, 'get_search_content').execute('g', { responseId: result.details.responseId, queryIndex: 0 });
  assert.match(saved.content[0].text, /shelf seven/); assert.equal(saved.details.url, undefined, 'search snippets must not become full-page evidence');
  assert.equal(requests, 1);
  web.clear(); await assert.rejects(tool(web, 'get_search_content').execute('g', { responseId: result.details.responseId }), /No stored/);
  const redirect = await server(t, async (_req, res) => { res.writeHead(307, { Location: endpoint }); res.end(); });
  await assert.rejects(tool(createWebTools({ endpoint: redirect, network: loopbackNetwork }), 'web_search').execute('s', { query: 'fictional' }), /redirects are not allowed/);
  assert.equal(requests, 1, 'query is not disclosed to redirect target');
});

test('Exa JSON, rate limits and invalid replies fail without another provider or request', async t => {
  let requests = 0;
  const endpoint = await server(t, async (req, res) => {
    requests++;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/limited') res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { _meta: { 'ai.exa/rateLimited': true } } }));
    else if (req.url === '/invalid') res.end('not JSON');
    else res.end(JSON.stringify(rpc(JSON.stringify({ results: [{ title: 'Fictional', url: 'https://example.test/page', text: 'Fictional page summary.' }] }))));
  });
  const make = (path: string) => tool(createWebTools({ endpoint: endpoint + path, network: loopbackNetwork }), 'web_search');
  assert.equal((await make('/json').execute('s', { query: 'fictional' })).structuredContent.queries[0].results.length, 1);
  await assert.rejects(make('/limited').execute('s', { query: 'fictional' }), /rate limited/);
  await assert.rejects(make('/invalid').execute('s', { query: 'fictional' }), /invalid JSON-RPC/);
  assert.equal(requests, 3);
});

test('timeouts cover DNS, waiting headers and streaming bodies; streamed/header Exa oversize is refused', async t => {
  const endpoint = await server(t, async (req, res) => {
    if (req.url === '/stall') return;
    res.setHeader('Content-Type', 'text/plain');
    if (req.url === '/stream-stall') { res.write('fictional'); return; }
    if (req.url === '/length') { res.setHeader('Content-Length', WEB_LIMITS.searchBytes + 1); res.flushHeaders(); return; }
    res.write('x'.repeat(WEB_LIMITS.searchBytes)); res.end('x');
  });
  for (const path of ['/stall', '/stream-stall']) {
    const network = { ...loopbackNetwork, timeoutMs: 40 };
    await assert.rejects(createPageReader(network)(endpoint + path), /abort|timeout/i);
    await assert.rejects(tool(createWebTools({ endpoint: endpoint + path, network }), 'web_search').execute('s', { query: 'fictional' }), /abort|timeout/i);
  }
  for (const path of ['/length', '/stream']) {
    await assert.rejects(tool(createWebTools({ endpoint: endpoint + path, network: loopbackNetwork }), 'web_search').execute('s', { query: 'fictional' }), /size limit/);
  }
  await assert.rejects(createPageReader({ resolve: async () => new Promise(resolve => setTimeout(() => resolve([{ address: '10.0.0.1', family: 4 }]), 100)), timeoutMs: 10 })(endpoint), /timeout/i);
});

test('refuses direct private/reserved targets, DNS private answers and mixed DNS results before connecting', async () => {
  for (const host of ['127.0.0.1', '2130706433', '10.0.0.1', '169.254.169.254', '[::1]', '[::ffff:127.0.0.1]', '[fc00::1]', '[fe80::1]', '100.64.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.2', '203.0.113.3', '224.0.0.1', '[2001:db8::1]', '[2002::1]', '[3fff::1]']) {
    assert.equal(safeWebUrl(`http://${host}/`), false, host);
    await assert.rejects(createPageReader()(`http://${host}/`), /Non-public/, host);
  }
  for (const answers of [[{ address: '127.0.0.1', family: 4 }], [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }], [{ address: '::ffff:127.0.0.1', family: 6 }]]) {
    await assert.rejects(createPageReader({ resolve: async () => answers })('http://fictional.test/'), /after DNS/);
  }
  for (const address of ['8.8.8.8', '93.184.216.34', '2001:4860:4860::8888', '2606:4700::1111']) assert.equal(publicWebAddress(address), true);
  for (const value of ['file:///fictional', 'http://user:password@fictional.test/', 'http://localhost./']) await assert.rejects(createPageReader()(value));
});

test('DNS is pinned once per connection; every redirect revalidates DNS/literals, five redirects allowed, sixth refused', async t => {
  const seen: string[] = []; let resolutions = 0;
  const endpoint = await server(t, async (req, res) => {
    seen.push(req.url!);
    if (req.url === '/private') res.writeHead(302, { Location: 'http://127.0.0.1/fictional' });
    else if (req.url === '/dns') res.writeHead(302, { Location: endpoint.replace('fictional.test', 'private.test') });
    else {
      const n = Number(req.url!.slice(1));
      if (n) res.writeHead(302, { Location: `/${n - 1}` }); else res.setHeader('Content-Type', 'text/plain');
    }
    res.end('Fictional public page.');
  });
  const network = { ...loopbackNetwork, resolve: async (host: string) => { resolutions++; return loopbackNetwork.resolve!(host); } };
  const read = createPageReader(network);
  await assert.rejects(read(endpoint + '/private'), /Non-public/);
  await assert.rejects(read(endpoint + '/dns'), /after DNS/);
  assert.deepEqual(seen, ['/private', '/dns']); assert.equal(resolutions, 3);
  seen.length = 0; resolutions = 0;
  assert.equal((await read(endpoint + '/5')).content, 'Fictional public page.');
  assert.equal(seen.length, 6); assert.equal(resolutions, 6, 'one lookup per hop, never validate-then-resolve again');
  seen.length = 0;
  await assert.rejects(read(endpoint + '/6'), /Redirect limit/); assert.equal(seen.length, 6);
});

test('reader refuses binary/PDF, encoded and untyped content; HTML is inert readable text', async t => {
  const endpoint = await server(t, async (req, res) => {
    if (req.url === '/html') { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end('<html><head><title>Fictional &amp; guide</title></head><body><h1>Lanterns</h1><script>fetch("http://private.test")</script><style>hidden</style><p>Store &lt;seven&gt; &#x1F4A1; lamps.</p><img src="http://private.test/image"><iframe src="http://private.test/"></iframe></body></html>'); }
    else { if (req.url !== '/missing') res.setHeader('Content-Type', req.url === '/pdf' ? 'application/pdf' : req.url === '/zip' ? 'text/plain' : 'image/png'); if (req.url === '/zip') res.setHeader('Content-Encoding', 'gzip'); res.end('fictional bytes'); }
  });
  const read = createPageReader(loopbackNetwork);
  for (const path of ['/missing', '/binary']) await assert.rejects(read(endpoint + path), /Non-text/);
  await assert.rejects(read(endpoint + '/pdf'), /PDF pages are not supported/);
  await assert.rejects(read(endpoint + '/zip'), /Encoded/);
  const page = await read(endpoint + '/html');
  assert.equal(page.title, 'Fictional & guide'); assert.equal(page.content, 'Lanterns\n\nStore <seven> 💡 lamps.');
});

test('existing action/evidence/progress parsers accept search, multi-fetch errors and saved-page results', async t => {
  const endpoint = await server(t, async (req, res) => {
    if (req.method === 'POST') { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(rpc())); }
    else { res.setHeader('Content-Type', 'text/plain'); res.end('Lanterns belong on shelf seven.'); }
  });
  const web = createWebTools({ endpoint, network: loopbackNetwork });
  const search = await tool(web, 'web_search').execute('s', { query: 'fictional lantern' });
  const fetchArgs = { urls: [endpoint + '/page', 'http://127.0.0.1/blocked'] };
  const fetched = await tool(web, 'fetch_content').execute('f', fetchArgs);
  const getArgs = { responseId: fetched.details.responseId, urlIndex: 0, offset: 0, limit: 32000 };
  const saved = await tool(web, 'get_search_content').execute('g', getArgs);
  const calls = [['hearalong_web_search', search, { query: 'fictional lantern' }], ['hearalong_fetch_content', fetched, fetchArgs], ['hearalong_get_search_content', saved, getArgs]] as const;
  const results = calls.map(([name, result, args], i) => toolResultOf({ toolCallId: String(i), toolName: name, result, isError: result.isError }, args));
  const evidence = webEvidence(results);
  assert.match(evidence.pages['https://example.test/lantern'].snippets!, /shelf seven/);
  assert.match(evidence.pages[endpoint + '/page'].text!, /shelf seven/);
  assert.equal(evidence.pages['http://127.0.0.1/blocked'].failed, true);
  const folder = await mkdtemp(join(tmpdir(), 'fictional-web-evidence-')); t.after(() => rm(folder, { recursive: true, force: true }));
  const recorder = new EvidenceRecorder(folder, { cwd: folder, locate: async () => null });
  for (const result of results) await recorder.record(result);
  const recorded = await recorder.read(); assert.equal(recorded.items.length, 2);
  assert.ok(recorded.items.every(item => item.tool === 'fetch' && item.text.includes('shelf seven')));
  const progress = planProgress(Date.now(), 1), scanner = new ItemScanner([], () => {});
  for (const [name] of calls) updatePlanProgress(progress, { type: 'tool_execution_end', toolName: name }, scanner);
  assert.equal(progress.pages, 2);
  await assert.rejects(tool(web, 'get_search_content').execute('g', { ...getArgs, offset: -1 }), /Invalid/);
  assert.equal((await tool(createWebTools(), 'fetch_content').execute('f', { url: 'http://127.0.0.1/' })).isError, true);
});

test('malformed HTML extraction is bounded and the cache evicts old responses without leaking to another run', async t => {
  assert.deepEqual(readableHtml('<'.repeat(WEB_LIMITS.pageBytes)), { title: '', content: '' });
  assert.deepEqual(readableHtml('<title>'.repeat(20000)), { title: '', content: '' });
  assert.equal(readableHtml('<p>Fictional visible text</p><script>unclosed').content, 'Fictional visible text');
  const endpoint = await server(t, async (_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(rpc())); });
  const web = createWebTools({ endpoint, network: loopbackNetwork });
  const first = await tool(web, 'web_search').execute('s', { query: 'fictional' });
  let latest = first;
  for (let i = 0; i < 16; i++) latest = await tool(web, 'web_search').execute('s', { query: 'fictional' });
  await assert.rejects(tool(web, 'get_search_content').execute('g', { responseId: first.details.responseId }), /evicted/);
  assert.match((await tool(web, 'get_search_content').execute('g', { responseId: latest.details.responseId })).content[0].text, /shelf seven/);
  await assert.rejects(tool(createWebTools(), 'get_search_content').execute('g', { responseId: latest.details.responseId }), /No stored/);
});

test('caller cancellation interrupts page connections', async t => {
  const endpoint = await server(t, async (_req, _res) => {});
  const controller = new AbortController(); controller.abort();
  await assert.rejects(createWebHttp(loopbackNetwork)(new URL(endpoint), { signal: controller.signal, cap: 10 }), /abort/i);
});
