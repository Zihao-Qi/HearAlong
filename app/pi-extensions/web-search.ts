import type { ExtensionAPI, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { randomUUID } from 'node:crypto';
import { createPageReader, createWebHttp, webSignal, WEB_LIMITS, type WebNetwork } from './web-http.ts';
import { safeWebUrl } from './web-url.ts';

const EXA_ENDPOINT = 'https://mcp.exa.ai/mcp?tools=web_search_exa';
const integer = (maximum: number) => Type.Integer({ minimum: 0, maximum });
const count = Type.Optional(Type.Integer({ minimum: 1, maximum: 10 }));
const url = Type.String({ maxLength: 8192 });
const query = Type.String({ minLength: 1, maxLength: 4096 });
type Hit = { title: string; url: string; snippet: string };
type Query = { query: string; results: Hit[]; provider: string };
type Page = Awaited<ReturnType<ReturnType<typeof createPageReader>>> | { url: string; title: string; content: string; error: string };
type Stored = { queries?: Query[]; urls?: Page[] };
const content = (text: string) => [{ type: 'text' as const, text }];
const describeQuery = (q: Query) => `${q.query}\n${q.results.map(hit => `${hit.title}\n${hit.url}\n${hit.snippet}`).join('\n\n')}`;

function exaResults(body: string, limit: number): Hit[] {
  const messages = body.trim().startsWith('{') ? [body] : body.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim());
  let rpc: any;
  for (const message of messages) {
    try { const parsed = JSON.parse(message); if (parsed.id === 1 && (parsed.result || parsed.error)) { rpc = parsed; break; } } catch { /* Ignore SSE keepalives. */ }
  }
  if (!rpc) throw new Error('Exa returned an invalid JSON-RPC response.');
  if (rpc.result?._meta?.['ai.exa/rateLimited'] === true) throw new Error('Exa search is rate limited. Try again later.');
  if (rpc.error || rpc.result?.isError) throw new Error('Exa search failed.');
  const text: string = (rpc.result?.content ?? []).filter((item: any) => item.type === 'text' && typeof item.text === 'string').map((item: any) => item.text).join('\n');
  let hits: Hit[];
  try {
    const data = JSON.parse(text);
    if (!Array.isArray(data.results)) throw new Error('Invalid results');
    hits = data.results.map((hit: any) => ({ title: String(hit.title ?? ''), url: String(hit.url ?? ''), snippet: String(hit.text ?? hit.snippet ?? (Array.isArray(hit.highlights) ? hit.highlights.join('\n') : '')) }));
  } catch {
    hits = text.split(/(?=^Title: )/m).map(block => ({
      title: block.match(/^Title: (.*)/m)?.[1]?.trim() ?? '', url: block.match(/^URL: (.*)/m)?.[1]?.trim() ?? '',
      snippet: block.match(/\n(?:Text: ?|Highlights:\s*\n)([\s\S]*)/)?.[1]?.replace(/\n---\s*$/, '').trim() ?? '',
    }));
  }
  const results = hits.filter(hit => safeWebUrl(hit.url)).slice(0, limit).map(hit => ({ ...hit, title: hit.title.slice(0, 1000), snippet: hit.snippet.slice(0, 8000) }));
  if (!results.length) throw new Error('Exa returned no readable public search results.');
  return results;
}

/** Per-extension-run RAM only. No files, Pi credentials, provider routing, background work or environment overrides. */
export function createWebTools(options: { endpoint?: string; network?: WebNetwork } = {}) {
  const http = createWebHttp(options.network), read = createPageReader(options.network);
  const cache = new Map<string, { data: Stored; bytes: number }>(); let bytes = 0;
  const store = (data: Stored) => {
    const size = Buffer.byteLength(JSON.stringify(data)), responseId = randomUUID();
    if (size > 8 * 1024 * 1024) throw new Error('Stored web content exceeds the run cache limit.');
    while (cache.size && (cache.size >= 16 || bytes + size > 8 * 1024 * 1024)) {
      const first = cache.keys().next().value!; bytes -= cache.get(first)!.bytes; cache.delete(first);
    }
    cache.set(responseId, { data, bytes: size }); bytes += size; return responseId;
  };
  const tools: ToolDefinition[] = [
    {
      name: 'hearalong_web_search', label: 'Web search', description: 'Search the public web with anonymous Exa only. Sends only query text and result count. No page fetching.',
      parameters: Type.Object({ query: Type.Optional(query), queries: Type.Optional(Type.Array(query, { minItems: 1, maxItems: 3 })), numResults: count, maxResults: count }, { additionalProperties: false }),
      async execute(_id: string, params: { query?: string; queries?: string[]; numResults?: number; maxResults?: number }, signal?: AbortSignal) {
        const queries = params.query ? [params.query] : params.queries;
        if (!queries?.length || queries.length > 3 || queries.some(q => !q.trim() || q.length > 4096)) throw new Error('Supply one query or up to three queries.');
        const numResults = params.numResults ?? params.maxResults ?? 5;
        if (!Number.isInteger(numResults) || numResults < 1 || numResults > 10) throw new Error('Result count must be from 1 to 10.');
        const deadline = webSignal(signal, options.network?.timeoutMs), results: Query[] = [];
        for (const query of queries) {
          const response = await http(new URL(options.endpoint ?? EXA_ENDPOINT), { signal: deadline, cap: WEB_LIMITS.searchBytes, preferIPv4: true, returnErrorStatus: true,
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_search_exa', arguments: { query, numResults } } }) });
          if (response.status >= 300 && response.status < 400) throw new Error('Exa redirects are not allowed.');
          if (response.status === 429) throw new Error('Exa search is rate limited (HTTP 429). Try again later.');
          if (response.status === 403) throw new Error('Exa access refused from this network (HTTP 403).');
          if (response.status < 200 || response.status >= 300) throw new Error(`Exa search failed (HTTP ${response.status}).`);
          results.push({ query, results: exaResults(response.text, numResults), provider: 'exa' });
        }
        const responseId = store({ queries: results });
        return { content: content(`${results.map(describeQuery).join('\n\n')}\nresponseId: ${responseId}`),
          structuredContent: { responseId, fetchId: null, queries: results }, details: { responseId, queries, provider: 'exa', resultCount: results.reduce((n, q) => n + q.results.length, 0) } };
      },
    },
    {
      name: 'hearalong_fetch_content', label: 'Read web pages', description: 'Read up to five public HTTP(S) text/HTML pages directly. No files, private addresses, cookies, PDF or hosted fetch service.',
      parameters: Type.Object({ url: Type.Optional(url), urls: Type.Optional(Type.Array(url, { minItems: 1, maxItems: 5 })), maxLength: Type.Optional(Type.Integer({ minimum: 1, maximum: 32000 })) }, { additionalProperties: false }),
      async execute(_id: string, params: { url?: string; urls?: string[]; maxLength?: number }, signal?: AbortSignal) {
        const urls = [...(params.url ? [params.url] : []), ...(params.urls ?? [])];
        if (!urls.length || urls.length > 5) throw new Error('Supply one to five URLs.');
        const deadline = webSignal(signal, options.network?.timeoutMs), pages: Page[] = [];
        for (const url of urls) {
          try { pages.push(await read(url, deadline)); }
          catch (error) { pages.push({ url, title: '', content: '', error: error instanceof Error ? error.message : String(error) }); }
        }
        const responseId = store({ urls: pages }), successful = pages.filter(p => !p.error).length;
        return { content: content(`${pages.map(p => `${p.url}\n${p.error ?? `${p.title}\n${p.content.slice(0, params.maxLength ?? 16000)}${'truncated' in p && p.truncated ? '\nPage truncated at 512 KiB.' : ''}`}`).join('\n\n')}\nresponseId: ${responseId}`),
          isError: successful === 0, structuredContent: { responseId, urls: pages }, details: { responseId, urls, urlCount: urls.length, successful } };
      },
    },
    {
      name: 'hearalong_get_search_content', label: 'Read saved web content', description: 'Read bounded stored results from this run without making any network request. Use a responseId and queryIndex, or url/urlIndex for fetched pages.',
      parameters: Type.Object({ responseId: Type.String(), queryIndex: Type.Optional(integer(2)), resultIndex: Type.Optional(integer(9)), urlIndex: Type.Optional(integer(4)), url: Type.Optional(url), offset: Type.Optional(integer(8 * 1024 * 1024)), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 32000 })) }, { additionalProperties: false }),
      async execute(_id: string, params: { responseId: string; queryIndex?: number; resultIndex?: number; urlIndex?: number; url?: string; offset?: number; limit?: number }) {
        const data = cache.get(params.responseId)?.data;
        if (!data) throw new Error('No stored results for that responseId in this run (it may have been evicted).');
        let text: string, pageUrl: string | undefined;
        if (data.urls) {
          const page = params.url ? data.urls.find(p => p.url === params.url) : data.urls[params.urlIndex ?? params.resultIndex ?? 0];
          if (!page || page.error) throw new Error(page?.error ?? 'Stored page not found.');
          text = page.content; pageUrl = page.url;
        } else {
          const q = data.queries?.[params.queryIndex ?? 0];
          if (!q) throw new Error('Stored query not found.');
          if (params.resultIndex !== undefined && !q.results[params.resultIndex]) throw new Error('Stored result not found.');
          text = describeQuery(params.resultIndex === undefined ? q : { ...q, results: [q.results[params.resultIndex]] });
        }
        const offset = params.offset ?? 0, limit = params.limit ?? 16000;
        if (!Number.isInteger(offset) || offset < 0 || offset > text.length || !Number.isInteger(limit) || limit < 1 || limit > 32000) throw new Error('Invalid stored-content offset or limit.');
        const end = Math.min(text.length, offset + limit);
        return { content: content(text.slice(offset, end)), details: { responseId: params.responseId, ...(pageUrl ? { url: pageUrl } : {}), contentLength: text.length, offset, limit, returnedChars: end - offset, nextOffset: end < text.length ? end : null, truncated: end < text.length } };
      },
    },
  ];
  return { tools, clear: () => { cache.clear(); bytes = 0; } };
}

export default function register(pi: ExtensionAPI) {
  const web = createWebTools();
  for (const tool of web.tools) pi.registerTool(tool);
  pi.on('session_shutdown', async () => { web.clear(); });
}
