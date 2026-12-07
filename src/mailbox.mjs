// SPDX-License-Identifier: AGPL-3.0-or-later
// Tabella's own mailbox: one address it sends from and reads replies at (Admin → Settings → Mailbox).
// The settings live in tabella.mailbox, a table only the administrator connection can read; the password is sealed
// with the instance secret, like the tokens of import connections, and is never sent back to a browser.
// Sending is SMTP (nodemailer). Reading is IMAP (imapflow): every minute the unread messages of the inbox are handed
// to `onMessage`, one by one, and marked read. Nothing else in the mailbox is touched. Messages over MAX_MESSAGE are
// marked read and left alone, unread by Tabella.
// A server named on the tailnet (*.ts.net) is reached through the outbound proxy (HTTPS_PROXY, the tailscale
// sidecar's HTTP CONNECT proxy); tls_name is the name its certificate carries when that differs from its address.
// auth_server is the authserv-id of the mail server that received the message: when set, a message counts only if
// that server's own Authentication-Results says SPF or DKIM passed and DMARC didn't fail (see senderCheck).
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { seal, open } from './connections.mjs';

export const MAILBOX_SQL = `
CREATE TABLE IF NOT EXISTS tabella.mailbox (
  id boolean PRIMARY KEY DEFAULT true CHECK (id), address text NOT NULL, name text NOT NULL DEFAULT 'Tabella',
  smtp_host text NOT NULL, smtp_port integer NOT NULL DEFAULT 465, imap_host text NOT NULL, imap_port integer NOT NULL DEFAULT 993,
  username text NOT NULL, password_sealed text NOT NULL, enabled boolean NOT NULL DEFAULT true,
  checked_at timestamptz, last_result text, updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE tabella.mailbox ADD COLUMN IF NOT EXISTS form_hours integer NOT NULL DEFAULT 24;
ALTER TABLE tabella.mailbox ADD COLUMN IF NOT EXISTS tls_name text;
ALTER TABLE tabella.mailbox ADD COLUMN IF NOT EXISTS auth_server text;
COMMENT ON TABLE tabella.mailbox IS 'The one mailbox Tabella sends from and reads replies at. Read only by the administrator connection; the password is encrypted.';`;

const fail = (m, status = 422) => Object.assign(new Error(m), { status });
const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export const MAX_MESSAGE = 2 * 1024 * 1024;
const POLL_LIMIT = 3 * 60 * 1000;
const viaProxy = host => /\.ts\.net$/i.test(host) ? process.env.HTTPS_PROXY || process.env.HTTP_PROXY || undefined : undefined;

export function makeMailbox({ adminPool, secret, onMessage = async () => {}, log = console }) {
  const row = async () => adminPool ? (await adminPool.query('SELECT * FROM tabella.mailbox').catch(() => ({ rows: [] }))).rows[0] || null : null;
  const settings = async () => { const r = await row(); return r ? { ...r, password: open(secret, r.password_sealed) } : null; };
  const smtp = s => nodemailer.createTransport({ host: s.smtp_host, port: s.smtp_port, secure: s.smtp_port === 465, auth: { user: s.username, pass: s.password }, proxy: viaProxy(s.smtp_host), tls: s.tls_name ? { servername: s.tls_name } : undefined, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 });
  const imap = s => new ImapFlow({ host: s.imap_host, port: s.imap_port, secure: s.imap_port === 993, auth: { user: s.username, pass: s.password }, logger: false, socketTimeout: 60000, servername: s.tls_name || undefined, proxy: viaProxy(s.imap_host) });
  const note = text => adminPool.query('UPDATE tabella.mailbox SET checked_at = now(), last_result = $1', [String(text).slice(0, 300)]).catch(() => {});
  let timer = null, busy = false;

  const box = {
    // What the settings page may show: everything but the password.
    async view() { const r = await row(); return r ? { address: r.address, name: r.name, smtpHost: r.smtp_host, smtpPort: r.smtp_port, imapHost: r.imap_host, imapPort: r.imap_port, username: r.username, enabled: r.enabled, hasPassword: true, tlsName: r.tls_name || '', authServer: r.auth_server || '', formHours: r.form_hours ?? 24, checkedAt: r.checked_at, lastResult: r.last_result } : null; },
    // How long an emailed form takes answers, in hours.
    async formHours() { return (await row())?.form_hours ?? 24; },
    async ready() { const r = await row(); return !!r?.enabled; },
    async save(b) {
      const before = await row();
      const address = String(b.address || '').trim().toLowerCase(), username = String(b.username || address).trim();
      if (!ADDRESS.test(address)) throw fail('Enter the mailbox’s address, like tabella@example.org.');
      const smtpHost = String(b.smtpHost || '').trim(), imapHost = String(b.imapHost || '').trim();
      if (!HOST.test(smtpHost) || !HOST.test(imapHost)) throw fail('Enter the names of the outgoing (SMTP) and incoming (IMAP) mail servers, like smtp.example.org.');
      const port = (v, d) => { const n = Number(v || d); if (!Number.isInteger(n) || n < 1 || n > 65535) throw fail('A port is a number, usually 465 for SMTP and 993 for IMAP.'); return n; };
      const formHours = Number(b.formHours ?? before?.form_hours ?? 24);
      if (!Number.isInteger(formHours) || formHours < 1 || formHours > 2160) throw fail('Emailed forms stay open for between 1 hour and 90 days.');
      const password = String(b.password || '');
      if (!password && !before) throw fail('Enter the mailbox’s password. Use an app password if the provider offers one.');
      const sealed = password ? seal(secret, password) : before.password_sealed;
      const tlsName = String(b.tlsName ?? before?.tls_name ?? '').trim().toLowerCase() || null, authServer = String(b.authServer ?? before?.auth_server ?? '').trim().toLowerCase() || null;
      if (tlsName && !HOST.test(tlsName)) throw fail('The certificate name is a server name, like mail.example.org.');
      if (authServer && !HOST.test(authServer)) throw fail('The mail server’s name for its sender checks is a name like mail.example.org.');
      await adminPool.query(`INSERT INTO tabella.mailbox (id, address, name, smtp_host, smtp_port, imap_host, imap_port, username, password_sealed, enabled, form_hours, tls_name, auth_server) VALUES (true, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        ON CONFLICT (id) DO UPDATE SET address = $1, name = $2, smtp_host = $3, smtp_port = $4, imap_host = $5, imap_port = $6, username = $7, password_sealed = $8, enabled = $9, form_hours = $10, tls_name = $11, auth_server = $12, updated_at = now()`,
        [address, String(b.name || 'Tabella').trim().slice(0, 60) || 'Tabella', smtpHost, port(b.smtpPort, 465), imapHost, port(b.imapPort, 993), username, sealed, b.enabled !== false, formHours, tlsName, authServer]);
      return box.view();
    },
    async remove() { await adminPool.query('DELETE FROM tabella.mailbox'); },
    // Sign in to both servers, without sending or reading anything.
    async test() {
      const s = await settings();
      if (!s) throw fail('Save the mailbox first.');
      const out = { smtp: 'ok', imap: 'ok' };
      try { await smtp(s).verify(); } catch (e) { out.smtp = plain(e); }
      const c = imap(s);
      try { await c.connect(); await c.logout(); } catch (e) { out.imap = plain(e); try { c.close(); } catch {} }
      await note(out.smtp === 'ok' && out.imap === 'ok' ? 'Both servers accepted the sign-in' : `Sending: ${out.smtp}. Reading: ${out.imap}.`);
      return out;
    },
    async send({ to, subject, text, replyTo, headers = {}, messageId, inReplyTo }) {
      const s = await settings();
      if (!s?.enabled) throw fail('The mailbox isn’t set up. An administrator can add it in Settings.', 503);
      await smtp(s).sendMail({ from: { name: s.name, address: s.address }, to, subject, text, replyTo: replyTo || s.address, messageId, inReplyTo, references: inReplyTo, headers: { 'X-Auto-Response-Suppress': 'All', ...headers } });
      return s.address;
    },
    // Read the unread messages once. Returns how many were handled.
    async poll() {
      if (busy) return 0;
      const s = await settings();
      if (!s?.enabled) return 0;
      busy = true;
      let done = 0, big = 0;
      const c = imap(s);
      // A read that hangs (a server that stops answering mid-way) must not stop every later one: after
      // POLL_LIMIT the connection is closed, which makes the read below fail, and the next minute tries again.
      const limit = setTimeout(() => { log.error('mailbox', `reading took over ${POLL_LIMIT / 60000} minutes; closed the connection`); try { c.close(); } catch {} busy = false; }, POLL_LIMIT);
      limit.unref?.();
      try {
        await c.connect();
        const lock = await c.getMailboxLock('INBOX');
        try {
          const uids = (await c.search({ seen: false }, { uid: true })) || [];
          for (const uid of uids.slice(0, 40)) {
            try {
              const m = await c.fetchOne(String(uid), { size: true, envelope: true, bodyStructure: true, headers: ['auto-submitted', 'precedence', 'authentication-results', 'in-reply-to', 'references'] }, { uid: true });
              if (m && m.size > MAX_MESSAGE) { big++; log.error('mailbox', `left a ${Math.round(m.size / 1024)} KB message unread by Tabella (over ${MAX_MESSAGE / 1048576} MB)`); }
              else if (m) {
                const text = await bodyText(c, uid, m.bodyStructure);
                const head = (m.headers ? m.headers.toString() : '').replace(/\r?\n[ \t]+/g, ' ').toLowerCase();
                await onMessage({ from: m.envelope?.from?.[0]?.address || '', subject: m.envelope?.subject || '', text, messageId: m.envelope?.messageId || `uid-${uid}`, refs: head.split(/\r?\n/).filter(l => /^(in-reply-to|references):/.test(l)).join(' '), auth: senderCheck(head, s.auth_server),
                  auto: /auto-submitted:\s*auto-(replied|generated)/.test(head) || /precedence:\s*(bulk|junk|list)/.test(head) });
                done++;
              }
            } catch (e) { log.error('mailbox message', e.message); }
            await c.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true }).catch(() => {}); // read once, whatever came of it
          }
        } finally { lock.release(); }
        await c.logout();
        await note(`Read the inbox${done ? `: ${done} new message${done === 1 ? '' : 's'}` : ''}${big ? `; left ${big} over ${MAX_MESSAGE / 1048576} MB alone` : ''}`);
      } catch (e) { try { c.close(); } catch {} await note('Reading failed: ' + plain(e)); log.error('mailbox', e.message); }
      finally { clearTimeout(limit); busy = false; }
      return done;
    },
    start() { if (!adminPool || timer) return; timer = setInterval(() => box.poll().catch(() => {}), 60000); timer.unref?.(); setTimeout(() => box.poll().catch(() => {}), 5000).unref?.(); },
    stop() { clearInterval(timer); timer = null; },
  };
  return box;
}

// What the receiving mail server concluded about the sender, from its Authentication-Results line.
// With authServer (the receiving server's authserv-id) this is strict: only the topmost line with that id counts
// (the receiving server adds its own line on top, and removes or renames incoming ones claiming its id, RFC 8601
// §5), and the message passes only when SPF or DKIM passed and DMARC didn't fail; no such line is a failure, so a
// header written by the sender can never pass. Without authServer: 'fail' when the first line says DMARC failed,
// or SPF failed with no valid DKIM signature; 'pass' when something passed; 'none' when it says nothing. Only a
// failure is acted on then, so a line forged by the sender can gain nothing.
export function senderCheck(head, authServer = null) {
  const lines = String(head || '').replace(/\r?\n[ \t]+/g, ' ').toLowerCase().split(/\r?\n/).filter(l => l.startsWith('authentication-results:'));
  if (authServer) {
    const id = String(authServer).toLowerCase();
    const a = lines.find(l => l.slice('authentication-results:'.length).trim().split(/[\s;]/)[0] === id);
    if (!a || /\bdmarc=fail\b/.test(a)) return 'fail';
    return /\b(spf|dkim)=pass\b/.test(a) ? 'pass' : 'fail';
  }
  if (!lines.length) return 'none';
  const a = lines[0];
  if (/\bdmarc=fail\b/.test(a) || (/\bspf=fail\b/.test(a) && !/\bdkim=pass\b/.test(a))) return 'fail';
  return /\b(dmarc|spf|dkim)=pass\b/.test(a) ? 'pass' : 'none';
}
// A mail server's refusal, in a line a person can act on.
function plain(e) {
  const m = String(e?.responseText || e?.response || e?.message || e);
  if (e?.authenticationFailed || /auth|credential|535|invalid login/i.test(m)) return 'the address or password was refused';
  if (/ENOTFOUND|EAI_AGAIN/.test(m)) return 'no server by that name';
  if (/ECONNREFUSED|ETIMEDOUT|timeout/i.test(m)) return 'the server didn’t answer on that port';
  return m.replace(/\s+/g, ' ').slice(0, 140);
}
// The words of a message: its plain-text part, or its HTML with the tags taken out.
async function bodyText(c, uid, structure) {
  const parts = []; (function walk(n) { if (!n) return; if (n.childNodes?.length) n.childNodes.forEach(walk); else parts.push(n); })(structure);
  const pick = parts.find(p => /^text\/plain/i.test(p.type || '') && !/attachment/i.test(p.disposition || '')) || parts.find(p => /^text\/html/i.test(p.type || ''));
  if (!pick) return '';
  const d = await c.download(String(uid), pick.part || '1', { uid: true });
  if (!d?.content) return '';
  const chunks = []; let size = 0;
  for await (const chunk of d.content) { size += chunk.length; if (size > 300000) break; chunks.push(chunk); }
  const raw = Buffer.concat(chunks).toString('utf8');
  return /^text\/html/i.test(pick.type) ? raw.replace(/<(br|\/p|\/div|\/li|\/tr)[^>]*>/gi, '\n').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&rsquo;/g, '’').replace(/&quot;/g, '"') : raw;
}
