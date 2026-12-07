// SPDX-License-Identifier: AGPL-3.0-or-later
// Requests the server makes to addresses that people type or that arrive in imported data: import connections,
// attachment downloads and automation webhooks. Administrators set these up, but the server sits inside a network, so
// it must not be talked into fetching things nobody should reach from outside:
//   - only http and https;
//   - never link-local addresses (169.254.0.0/16, fe80::/10), where cloud providers keep machine credentials, nor 0.0.0.0;
//   - with OUTBOUND_BLOCK_PRIVATE=1 (for a hosted, multi-customer installation), no loopback or private ranges either;
//   - redirects are followed by hand, at most five, and each hop is checked the same way.
// Self-hosted installations import from their own network (a NocoDB on the same tailnet), so private addresses are
// allowed by default.
import dns from 'node:dns';
import net from 'node:net';
import { Agent, fetch as pinnedFetch } from 'undici';

// strict: refuse loopback, private, shared (CGNAT, tailnets), multicast and reserved ranges too. Always the case for
// addresses ordinary members type (their webhooks); for everything with OUTBOUND_BLOCK_PRIVATE=1.
const blockPrivate = () => process.env.OUTBOUND_BLOCK_PRIVATE === '1';
function refused(ip, strict = blockPrivate()) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 0 || (a === 169 && b === 254)) return 'a link-local address';
    if (strict && (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19)) || a >= 224)) return 'a private address';
    return null;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:') && net.isIPv4(v.slice(7))) return refused(v.slice(7), strict);
  if (v === '::' || /^fe[89ab]/.test(v)) return 'a link-local address';
  if (strict && (v === '::1' || /^f[cd]/.test(v) || /^ff/.test(v) || v.startsWith('64:ff9b:'))) return 'a private address';
  return null;
}
// OUTBOUND_ALLOW_HOSTS: exact hosts (name or address, with or without :port) that strict checks let through, such as
// an internal n8n members' webhooks should reach. Link-local addresses stay refused for them too.
const allowList = () => String(process.env.OUTBOUND_ALLOW_HOSTS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const allowedHost = u => { const l = allowList(); return l.includes(u.host.toLowerCase()) || l.includes(u.hostname.toLowerCase().replace(/^\[|\]$/g, '')); };
const lookupAll = host => new Promise(resolve => dns.lookup(host, { all: true }, (e, r) => resolve(e ? [] : r.map(x => x.address))));
export async function checkUrl(raw, { strict = blockPrivate() } = {}) {
  let u;
  try { u = new URL(raw); } catch { throw Object.assign(new Error('That isn’t a web address.'), { status: 422 }); }
  if (!['http:', 'https:'].includes(u.protocol)) throw Object.assign(new Error('Only http and https addresses can be used.'), { status: 422 });
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (strict && allowedHost(u)) strict = false;
  // A name that doesn't resolve here may still resolve through an outbound proxy; then only the literal checks apply.
  // Strictly, a name must resolve here, to addresses that are all allowed.
  const addresses = net.isIP(host) ? [host] : await lookupAll(host);
  if (strict && !addresses.length) throw Object.assign(new Error(`Tabella can’t find ${u.hostname}.`), { status: 422 });
  for (const ip of addresses) { const why = refused(ip, strict); if (why) throw Object.assign(new Error(`Tabella won’t fetch ${u.hostname}: it is ${why}.`), { status: 422 }); }
  return u;
}
// The connection itself is checked: the address a name resolves to when connecting is the one tested, so a name that
// answers differently the second time (DNS rebinding) gets nowhere. Direct, never through the outbound proxy.
const pinned = strict => new Agent({ connect: { lookup: (host, options, cb) => dns.lookup(host, { ...options, all: true }, (e, list) => {
  if (e) return cb(e);
  const exempt = strict && allowList().some(x => x === host.toLowerCase() || x.replace(/:\d+$/, '') === host.toLowerCase());
  const bad = list.map(x => refused(x.address, strict && !exempt)).find(Boolean);
  if (bad) return cb(Object.assign(new Error(`Tabella won’t connect to ${host}: it is ${bad}.`), { code: 'EREFUSED_ADDRESS' }));
  return options.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
}) } });
const agents = { true: pinned(true), false: pinned(false) };
const viaProxy = () => !!(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy);
// fetch() with the checks above on the address and on every redirect. strict, or no outbound proxy: the connection is
// pinned too. Through a proxy (which resolves names itself), the checks on the name are what holds.
export async function safeFetch(raw, options = {}, { strict = blockPrivate() } = {}) {
  let url = String(raw), opts = { ...options };
  const go = strict || !viaProxy() ? (u, o) => pinnedFetch(u, { ...o, dispatcher: agents[strict] }) : fetch;
  for (let hop = 0; hop <= 5; hop++) {
    await checkUrl(url, { strict });
    const res = await go(url, { ...opts, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400 || !res.headers.get('location')) return res;
    url = new URL(res.headers.get('location'), url).href;
    if ([301, 302, 303].includes(res.status) && opts.method && opts.method !== 'GET') opts = { ...opts, method: 'GET', body: undefined };
    if (new URL(url).origin !== new URL(String(raw)).origin && opts.headers) { // never carry a token to another site
      opts = { ...opts, headers: Object.fromEntries(Object.entries(opts.headers).filter(([k]) => !/^(authorization|xc-token|cookie)$/i.test(k))) };
    }
  }
  throw Object.assign(new Error('Too many redirects.'), { status: 502 });
}
