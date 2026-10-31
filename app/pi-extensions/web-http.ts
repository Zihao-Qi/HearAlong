// No global fetch/proxy/credential configuration: connect only to an address validated for this hop.
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { publicWebAddress, safeWebUrl } from './web-url.ts';

export const WEB_LIMITS = { timeoutMs: 20_000, searchBytes: 1024 * 1024, pageBytes: 512 * 1024, redirects: 5 };
type Address = { address: string; family: number };
// Injection is constructor-only for offline tests; the bundled factory never supplies overrides.
export type WebNetwork = {
  resolve?: (host: string) => Promise<Address[]>;
  publicAddress?: (address: string) => boolean;
  timeoutMs?: number;
};
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let abort = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([work, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}
export function webSignal(signal?: AbortSignal, timeoutMs = WEB_LIMITS.timeoutMs) {
  return AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
}
export function createWebHttp(network: WebNetwork = {}) {
  const resolve = network.resolve ?? (host => lookup(host, { all: true, verbatim: true }));
  const publicAddress = network.publicAddress ?? publicWebAddress;
  return async (url: URL, options: { signal: AbortSignal; cap: number; body?: string; page?: boolean; preferIPv4?: boolean; returnErrorStatus?: boolean }) => {
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only public HTTP(S) URLs without credentials are allowed.');
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!safeWebUrl(url.href)) throw new Error('Non-public URL refused.');
    options.signal.throwIfAborted();
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await abortable(resolve(host), options.signal);
    if (!addresses.length || addresses.some(item => !publicAddress(item.address))) throw new Error('Non-public address refused after DNS resolution.');
    // Exa's anonymous endpoint needs direct IPv4 when available. Validation above still covers every answer.
    const pinned = (options.preferIPv4 ? addresses.find(item => item.family === 4) : undefined) ?? addresses[0];
    return new Promise<{ status: number; location?: string; mime: string; text: string; truncated: boolean }>((resolve, reject) => {
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
        method: options.body === undefined ? 'GET' : 'POST', signal: options.signal, agent: false, family: pinned.family,
        // Node performs no second DNS lookup. TLS still verifies the original hostname.
        lookup: (_host, _options, done) => done(null, pinned.address, pinned.family),
        headers: options.body === undefined ? { Accept: 'text/html, application/xhtml+xml, text/plain, text/markdown', 'Accept-Encoding': 'identity' }
          : { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'Accept-Encoding': 'identity' },
      }, response => {
        const fail = (message: string) => { reject(new Error(message)); response.destroy(); };
        const status = response.statusCode ?? 0;
        const mime = (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (status >= 300 && status < 400) {
          resolve({ status, location: response.headers.location, mime, text: '', truncated: false }); response.destroy(); return;
        }
        if (status < 200 || status >= 300) {
          if (options.returnErrorStatus) { resolve({ status, mime, text: '', truncated: false }); response.destroy(); }
          else fail(`HTTP ${status}`);
          return;
        }
        if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') { fail('Encoded responses are not supported.'); return; }
        if (options.page && !['text/html', 'application/xhtml+xml', 'text/plain', 'text/markdown'].includes(mime)) {
          fail(mime === 'application/pdf' ? 'PDF pages are not supported by the web reader.' : `Non-text content refused (${mime || 'missing content type'}).`); return;
        }
        if (!options.page && Number(response.headers['content-length']) > options.cap) { fail('Response exceeds size limit.'); return; }
        const chunks: Buffer[] = []; let bytes = 0, finished = false;
        const complete = (truncated: boolean) => {
          if (finished) return;
          finished = true;
          // Withhold an incomplete UTF-8 code point at the cutoff, but preserve complete final characters.
          const decoder = new StringDecoder('utf8');
          const text = decoder.write(Buffer.concat(chunks, bytes)) + (truncated ? '' : decoder.end());
          resolve({ status, mime, text, truncated });
        };
        response.on('data', (chunk: Buffer) => {
          if (finished) return;
          if (options.page) {
            const kept = chunk.subarray(0, options.cap - bytes);
            chunks.push(kept); bytes += kept.length;
            if (bytes === options.cap) { complete(true); response.destroy(); }
          } else {
            if (bytes + chunk.length > options.cap) { fail('Response exceeds size limit.'); return; }
            chunks.push(chunk); bytes += chunk.length;
          }
        });
        response.once('error', error => { if (!finished) reject(error); });
        response.once('aborted', () => { if (!finished) reject(new Error('Response interrupted.')); });
        response.once('end', () => complete(false));
      });
      request.once('error', reject);
      request.end(options.body);
    });
  };
}

export function readableHtml(html: string): { title: string; content: string } {
  const entities = (text: string) => text.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, entity: string) => {
    if (entity.startsWith('#')) {
      const n = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : whole;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' } as Record<string, string>)[entity.toLowerCase()] ?? whole;
  });
  // A bounded forward-only text scanner, not a DOM/HTML renderer or sanitizer. It executes nothing,
  // loads no subresources, and avoids whole-document regex backtracking on adversarial malformed tags.
  const parts: string[] = [], titles: string[] = [];
  let cursor = 0, inHead = false, inTitle = false;
  const add = (text: string) => { if (inTitle) titles.push(text); else if (!inHead) parts.push(text); };
  while (cursor < html.length) {
    const start = html.indexOf('<', cursor);
    if (start < 0) { add(html.slice(cursor)); break; }
    add(html.slice(cursor, start));
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4); cursor = end < 0 ? html.length : end + 3; continue;
    }
    const end = html.indexOf('>', start + 1);
    if (end < 0) break;
    const tag = html.slice(start + 1, end).trim(), name = tag.match(/^\/?([a-z][a-z0-9:-]*)/i)?.[1]?.toLowerCase();
    const closing = tag.startsWith('/');
    cursor = end + 1;
    if (!closing && name && ['script', 'style', 'template', 'noscript', 'svg', 'iframe', 'object'].includes(name)) {
      // Treat even malformed raw-text elements as hidden through their next closing tag or EOF.
      const closingTag = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
      closingTag.lastIndex = cursor;
      const close = closingTag.exec(html);
      if (!close) break;
      const closeEnd = html.indexOf('>', close.index); cursor = closeEnd < 0 ? html.length : closeEnd + 1;
    } else if (name === 'head') inHead = !closing;
    else if (name === 'title') inTitle = !closing;
    else if (!inHead && name && /^(?:p|div|h[1-6]|li|br|tr|section|article|blockquote)$/.test(name)) parts.push('\n');
  }
  const title = entities(titles.join('')).trim().slice(0, 1000);
  const content = entities(parts.join('')).replace(/[\t\r ]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, content };
}

export function createPageReader(network: WebNetwork = {}) {
  const http = createWebHttp(network);
  return async (value: string, signal?: AbortSignal) => {
    const deadline = webSignal(signal, network.timeoutMs);
    let url = new URL(value);
    for (let hop = 0; ; hop++) {
      const result = await http(url, { signal: deadline, cap: WEB_LIMITS.pageBytes, page: true });
      if (result.status >= 300 && result.status < 400) {
        if (hop >= WEB_LIMITS.redirects) throw new Error('Redirect limit exceeded (5).');
        if (!result.location) throw new Error('Redirect has no Location.');
        url = new URL(result.location, url); continue;
      }
      return { url: value, ...(result.mime === 'text/html' || result.mime === 'application/xhtml+xml' ? readableHtml(result.text) : { title: '', content: result.text }), mimeType: result.mime, status: result.status, truncated: result.truncated, error: null };
    }
  };
}
