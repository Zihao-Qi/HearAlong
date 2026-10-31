// Syntactic boundary for read-scope; web-http also validates DNS and pins the approved connection address.
import { isIP } from 'node:net';

/** Conservative global-unicast allowlist: special-use, transition and documentation ranges are not page targets. */
export function publicWebAddress(host: string): boolean {
  const kind = isIP(host);
  if (kind === 4) {
    const [a, b, c] = host.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
      || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
  }
  if (kind === 6) {
    const [a, b] = host.split(':').map(word => parseInt(word || '0', 16));
    // Only 2000::/3, excluding IETF special-use 2001::/23, documentation, 6to4 and 3fff::/20.
    return (a & 0xe000) === 0x2000 && !(a === 0x2001 && (b < 0x200 || b === 0xdb8))
      && a !== 0x2002 && !(a === 0x3fff && b < 0x1000);
  }
  return false;
}

export function safeWebUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!isIP(host) && host.split('.').some(label => !label)) return false;
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.') && !isIP(host)) return false;
  return isIP(host) ? publicWebAddress(host) : true;
}
