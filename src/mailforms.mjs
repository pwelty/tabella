// SPDX-License-Identifier: AGPL-3.0-or-later
// Forms by email: Tabella emails a form's questions to someone; they reply with their answers typed after each
// question; the reply becomes a record (or changes the record the email was about). For people who can't open
// Tabella itself, such as family outside the private network.
//
// Each email carries its own code (T-XXXXXXXXXX) which names one row of tabella.mail_forms: which form, which fields,
// which record if any, and the PostgreSQL role that may do it. A reply without a live code is ignored; a code can
// only ever fill in the fields that were on its form, as that form's own insert-only role (src/forms.mjs), with the
// change marked as coming from a form and from the sender's address. Messages are remembered by their id, so the same
// reply is never applied twice.
//
// Against someone pretending: the code is long and random, belongs to one email, and stops working after a while (a
// setting, a day unless changed). Answers are taken only from the address the email went to, never from mail the
// receiving server marked as failing its sender checks, and only from a reply to an email Tabella sent for that code:
// every such email has a Message-ID signed with the instance secret, which a mail program repeats in In-Reply-To.
import crypto from 'node:crypto';
import pg from 'pg';
import { q, qt } from './catalog.mjs';
import { param, getRow, UserError, pgMessage } from './data.mjs';
import { shareForm, PUBLIC_KINDS } from './forms.mjs';

const id = pg.escapeIdentifier;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I, so a code survives being retyped
export const CODE = /T-([A-HJ-NP-Z2-9]{10})/;

export const MAILFORMS_SQL = `
CREATE TABLE IF NOT EXISTS tabella.mail_forms (
  code text PRIMARY KEY, view_id bigint NOT NULL, schema_name text NOT NULL, table_name text NOT NULL, row_id text, id_column text NOT NULL DEFAULT 'id', title text NOT NULL,
  fields jsonb NOT NULL, sent jsonb NOT NULL DEFAULT '{}', role name NOT NULL, recipient text NOT NULL, created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL, uses integer NOT NULL DEFAULT 0, last_use timestamptz, last_from text);
ALTER TABLE tabella.mail_forms ADD COLUMN IF NOT EXISTS refused integer NOT NULL DEFAULT 0;
ALTER TABLE tabella.mail_forms ADD COLUMN IF NOT EXISTS last_refused text;
CREATE INDEX IF NOT EXISTS mail_forms_view ON tabella.mail_forms (view_id, created_at DESC);
COMMENT ON TABLE tabella.mail_forms IS 'Forms sent by email: one row per email, named by the code in it. Read only by the administrator connection.';
CREATE TABLE IF NOT EXISTS tabella.mail_seen (message_id text PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), outcome text);`;

const hint = f => f.kind === 'single_select' && f.options?.length ? ` (one of: ${f.options.map(o => o.value).join(', ')})`
  : f.kind === 'multiple_select' && f.options?.length ? ` (any of: ${f.options.map(o => o.value).join(', ')})`
  : f.kind === 'boolean' ? ' (yes or no)' : f.kind === 'date' ? ' (a date, like 2026-11-24)' : f.kind === 'number' || f.kind === 'currency' ? ' (a number)' : '';
const shown = (f, v) => v == null ? '' : Array.isArray(v) ? v.join(', ') : f.kind === 'boolean' ? (v ? 'yes' : 'no') : String(v).replace(/\s*\n\s*/g, ' / ');
const fieldsFor = list => list.filter(f => PUBLIC_KINDS.has(f.kind) && f.kind !== 'file'); // files can't be typed into a reply

// The email's words. One line per field, "Label (hint): value", which is also what the reply is read by.
export function formEmail({ title, intro, note, fields, values = {}, code, update, open }) {
  const lines = fields.map(f => `${f.label}${hint(f)}: ${shown(f, values[f.name])}`);
  return [note, intro, update ? 'Reply to this email and correct or fill in the lines below. Leave a line as it is to keep it.' : 'Reply to this email and type your answer after each colon. Leave a line empty to skip it.',
    '', ...lines, '', `Please keep this line in your reply: T-${code}`, ...(open ? ['', `This form takes answers for ${open}, and only in a reply to this email from the address it was sent to.`] : [])].filter((x, i) => x !== undefined && x !== null && (x !== '' || i > 2)).join('\n');
}

// Reads "Label: answer" lines out of a reply, wherever they are (typed fresh, or edited inside the quoted original).
export function parseAnswers(fields, text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.replace(/^[\s>|]+/, '').trimEnd());
  const out = {};
  for (const f of fields) {
    const re = new RegExp('^' + f.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+') + '\\s*(?:\\([^)]*\\))?\\s*:\\s*(.*)$', 'i');
    const found = lines.map(l => re.exec(l)).filter(Boolean).map(m => m[1].trim());
    if (found.length) out[f.name] = found.find(v => v !== '') ?? '';
  }
  return out;
}
// One typed answer as the value its field takes; throws UserError naming what was wrong.
export function answerValue(f, raw) {
  const s = String(raw).trim();
  if (s === '') return null;
  const option = v => { const want = v.trim().toLowerCase(); const o = (f.options || []).find(o => o.value.toLowerCase() === want) || (f.options || []).filter(o => o.value.toLowerCase().startsWith(want)); return Array.isArray(o) ? (o.length === 1 ? o[0].value : null) : o.value; };
  switch (f.kind) {
    case 'boolean': if (/^(y|yes|true|x|1|on|✓)$/i.test(s)) return true; if (/^(n|no|false|0|off|-)$/i.test(s)) return false; throw new UserError(`${f.label}: answer yes or no (you wrote “${s.slice(0, 40)}”).`);
    case 'number': case 'currency': { const n = s.replace(/[$€£,\s]/g, ''); if (!/^-?(\d+\.?\d*|\.\d+)$/.test(n)) throw new UserError(`${f.label}: “${s.slice(0, 40)}” isn’t a number.`); return n; }
    case 'date': {
      let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s); if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
      m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s); if (m) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
      const t = Date.parse(s + ' UTC'); if (!Number.isNaN(t) && /[a-z]/i.test(s)) return new Date(t).toISOString().slice(0, 10);
      throw new UserError(`${f.label}: “${s.slice(0, 40)}” isn’t a date I can read. Write it like 2026-11-24.`);
    }
    case 'single_select': { if (!f.options?.length) return s; const o = option(s); if (!o) throw new UserError(`${f.label}: “${s.slice(0, 40)}” isn’t one of ${f.options.map(x => x.value).join(', ')}.`); return o; }
    case 'multiple_select': { const picks = s.split(/\s*[,;]\s*/).filter(Boolean).map(v => { const o = f.options?.length ? option(v) : v; if (!o) throw new UserError(`${f.label}: “${v.slice(0, 40)}” isn’t one of ${f.options.map(x => x.value).join(', ')}.`); return o; }); return [...new Set(picks)]; }
    default: return s.replace(/\s+\/\s+/g, '\n');
  }
}

const span = h => h % 24 === 0 && h >= 48 ? `${h / 24} days` : h === 24 ? 'a day' : h === 1 ? 'an hour' : `${h} hours`;
const bare = a => { const m = /<([^<>\s]+@[^<>\s]+)>/.exec(String(a || '')); return (m ? m[1] : String(a || '')).trim().toLowerCase(); };

export function makeMailForms({ adminPool, db, mailbox, prefix, authenticator, secret, log = console }) {
  // The Message-ID of an email sent for a code: <tf-CODE-random-signature@tabella>. Only this server can make one.
  const sig = s => crypto.createHmac('sha256', String(secret)).update('tabella mail form ' + s).digest('hex').slice(0, 24);
  const stamp = code => { const r = crypto.randomBytes(6).toString('hex'); return `<tf-${code}-${r}-${sig(`${code}-${r}`)}@tabella>`; };
  const answersOurs = (refs, code) => [...String(refs || '').matchAll(/<tf-([a-z0-9]{10})-([0-9a-f]{12})-([0-9a-f]{24})@tabella>/gi)].some(([, c, r, s]) => c.toUpperCase() === code && s.length === 24 && crypto.timingSafeEqual(Buffer.from(s.toLowerCase()), Buffer.from(sig(`${code}-${r.toLowerCase()}`))));
  const newCode = () => Array.from(crypto.randomBytes(10), b => ALPHABET[b % 32]).join('');
  const replies = new Map(); // address -> times, so two mailboxes answering each other soon stop
  const mayReply = to => { const now = Date.now(), list = (replies.get(to) || []).filter(t => now - t < 3600000); if (list.length >= 6) return false; list.push(now); replies.set(to, list); return true; };

  return {
    stamp, answersOurs,
    // Has this message been handled before? Remembers it if not.
    async firstSight(mid) { return !mid || (await adminPool.query('INSERT INTO tabella.mail_seen (message_id) VALUES ($1) ON CONFLICT DO NOTHING', [mid])).rowCount > 0; },
    async outcome(mid, status) { if (mid) await adminPool.query('UPDATE tabella.mail_seen SET outcome = $2 WHERE message_id = $1', [mid, status]).catch(() => {}); },
    // One form email for a role that already holds the rights it needs (an email key, src/mailkeys.mjs).
    async issue({ ref, t, role, fields, values = {}, title, intro, recipient, recordId = null, actor, inReplyTo }) {
      const code = newCode(), hours = await mailbox.formHours();
      await adminPool.query(`INSERT INTO tabella.mail_forms (code, view_id, schema_name, table_name, row_id, id_column, title, fields, sent, role, recipient, created_by, expires_at) VALUES ($1,$2,$3,$4,$5,$13,$6,$7,$8,$9,$10,$11, now() + $12::int * interval '1 hour')`,
        [code, ref, t.schema, t.name, recordId == null ? null : String(recordId), title, JSON.stringify(fields), JSON.stringify(values), role, recipient, actor, hours, t.idColumn]);
      try { await mailbox.send({ to: recipient, subject: `${title} [T-${code}]`, text: formEmail({ title, intro, fields, values, code, update: recordId != null, open: span(hours) }), messageId: stamp(code), inReplyTo }); }
      catch (e) { await adminPool.query('DELETE FROM tabella.mail_forms WHERE code = $1', [code]); throw e; }
      return code;
    },
    // Send a form view's questions to each address. recordId: ask them to complete or correct that record instead.
    async send({ view, t, names, title, intro, to, note, recordId = null, actor }) {
      const recipients = [...new Set([].concat(to || []).flatMap(x => String(x).split(/[\s,;]+/)).map(x => x.trim().toLowerCase()).filter(Boolean))];
      if (!recipients.length) throw new UserError('Enter at least one email address.');
      if (recipients.length > 25) throw new UserError('25 addresses at most at a time.');
      const bad = recipients.find(a => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(a));
      if (bad) throw new UserError(`“${bad}” isn’t an email address.`);
      if (!(await mailbox.ready())) throw new UserError('Set up Tabella’s mailbox first (Admin → Settings → Mailbox).', 409);
      // The form's own role: it may add records with these fields and nothing else (and, for a record sent out to be
      // corrected, change those fields).
      const link = await shareForm(adminPool, { viewId: view.id, t, names, title, intro, prefix, authenticator, actor });
      const role = (await adminPool.query('SELECT role FROM tabella.form_links WHERE view_id = $1', [view.id])).rows[0].role;
      const fields = fieldsFor(link.fields);
      if (!fields.length) throw new UserError('This form has no fields that can be answered in an email (text, numbers, dates, choices, yes or no).');
      let values = {};
      if (recordId != null) {
        const idCol = t.columns.find(c => c.name === t.idColumn);
        const row = (await adminPool.query(`SELECT ${fields.map(f => q(f.name)).join(', ')} FROM ${qt(t)} WHERE ${q(t.idColumn)} = $1::${idCol.sqlType}`, [String(recordId)])).rows[0];
        if (!row) throw new UserError('This record no longer exists.', 404);
        values = Object.fromEntries(fields.map(f => [f.name, row[f.name] instanceof Date ? row[f.name].toISOString().slice(0, 10) : row[f.name]]));
      }
      await this.regrant(view.id, t, recordId != null ? fields : null);
      const sent = [], hours = await mailbox.formHours();
      for (const recipient of recipients) {
        const code = newCode();
        await adminPool.query(`INSERT INTO tabella.mail_forms (code, view_id, schema_name, table_name, row_id, id_column, title, fields, sent, role, recipient, created_by, expires_at) VALUES ($1,$2,$3,$4,$5,$13,$6,$7,$8,$9,$10,$11, now() + $12::int * interval '1 hour')`,
          [code, view.id, t.schema, t.name, recordId == null ? null : String(recordId), title, JSON.stringify(fields), JSON.stringify(values), role, recipient, actor, hours, t.idColumn]);
        try { await mailbox.send({ to: recipient, subject: `${title} [T-${code}]`, text: formEmail({ title, intro, note, fields, values, code, update: recordId != null, open: span(hours) }), messageId: stamp(code) }); sent.push(recipient); }
        catch (e) { await adminPool.query('DELETE FROM tabella.mail_forms WHERE code = $1', [code]); throw new UserError(`The email to ${recipient} couldn’t be sent (${String(e.message).slice(0, 120)}).${sent.length ? ` Already sent to: ${sent.join(', ')}.` : ''}`, 502); }
      }
      return { sent: sent.length, fields: fields.map(f => f.label), hours };
    },
    // Sharing a form again resets its role to "add only". If emails asking to correct a record are still out, give
    // the role back what they need: to find that record by its id and change the form's fields.
    async regrant(viewId, t, fields = null) {
      const live = (await adminPool.query(`SELECT fields FROM tabella.mail_forms WHERE view_id = $1 AND row_id IS NOT NULL AND expires_at > now()`, [viewId])).rows;
      const names = new Set([...(fields || []), ...live.flatMap(r => r.fields)].map(f => f.name).filter(n => t.columns.some(c => c.name === n)));
      if (!names.size) return;
      const role = (await adminPool.query('SELECT role FROM tabella.form_links WHERE view_id = $1', [viewId])).rows[0]?.role;
      if (role) await adminPool.query(`GRANT SELECT (${q(t.idColumn)}), UPDATE (${[...names].map(q).join(', ')}) ON ${qt(t)} TO ${id(role)}`);
    },
    async recent(viewId) {
      return (await adminPool.query(`SELECT recipient, row_id, created_at, uses, last_use, refused, last_refused, expires_at < now() AS expired FROM tabella.mail_forms WHERE view_id = $1 ORDER BY created_at DESC LIMIT 20`, [viewId])).rows;
    },
    // One incoming message. Returns what was done; replies to the sender unless that would be answering a machine.
    async handle({ from, subject, text, messageId, auto = false, refs = '', auth = 'none' }) {
      const m = CODE.exec(`${subject}\n${text}`);
      if (!m) return { status: 'ignored', why: 'no code' };
      const mid = String(messageId || '').slice(0, 300) || null;
      if (mid && (await adminPool.query('INSERT INTO tabella.mail_seen (message_id) VALUES ($1) ON CONFLICT DO NOTHING', [mid])).rowCount === 0) return { status: 'ignored', why: 'seen before' };
      const done = async (status, reply, extra = {}) => {
        if (mid) await adminPool.query('UPDATE tabella.mail_seen SET outcome = $2 WHERE message_id = $1', [mid, status]).catch(() => {});
        const machine = auto || /^(mailer-daemon|postmaster|no-?reply|donotreply)@/i.test(from || '') || !from;
        if (reply && !machine && mayReply(from)) await mailbox.send({ to: from, subject: /^re:/i.test(subject || '') ? subject : `Re: ${subject || 'your reply'}`, text: reply, headers: { 'Auto-Submitted': 'auto-replied' }, messageId: stamp(m[1]), inReplyTo: mid && /^<[^<>\s]+>$/.test(mid) ? mid : undefined }).catch(e => log.error('mail reply', e.message));
        return { status, reply, ...extra };
      };
      const form = (await adminPool.query('SELECT * FROM tabella.mail_forms WHERE code = $1', [m[1]])).rows[0];
      if (auth === 'fail') { // the receiving server says this didn't come from who it claims: no answer, which would go to the person imitated
        if (mid) await adminPool.query(`UPDATE tabella.mail_seen SET outcome = 'refused' WHERE message_id = $1`, [mid]).catch(() => {});
        if (form) await adminPool.query('UPDATE tabella.mail_forms SET refused = refused + 1, last_refused = $2 WHERE code = $1', [form.code, `${bare(from).slice(0, 120)}: failed the mail server’s sender check`]);
        return { status: 'refused', why: 'sender check failed' };
      }
      if (!form) return done('refused', 'Sorry, this form isn’t open any more. Ask whoever sent it to send it again.');
      const turnAway = async (why, reply) => { await adminPool.query('UPDATE tabella.mail_forms SET refused = refused + 1, last_refused = $2 WHERE code = $1', [form.code, `${bare(from).slice(0, 120)}: ${why}`]); return done('refused', reply, { why }); };
      if (bare(from) !== form.recipient) return turnAway('not the address it was sent to', `Sorry, this form can only be answered from the address it was sent to. Ask ${form.created_by} to send one to this address.`);
      if (!answersOurs(refs, form.code)) return turnAway('not a reply to the email', `Sorry, I can only take answers sent with Reply on the email I sent you. Please open that email, press Reply, and type your answers there.`);
      if (new Date(form.expires_at) < new Date()) return turnAway('too late', `Sorry, this form has closed. Ask ${form.created_by} to send it again.`);
      const answers = parseAnswers(form.fields, text), values = {}, problems = [];
      for (const f of form.fields) {
        if (!(f.name in answers)) continue;
        try { const v = answerValue(f, answers[f.name]); if (v !== null || form.row_id != null) values[f.name] = v === null ? null : param(f, v); }
        catch (e) { problems.push(e.message); }
      }
      // For a record sent out to be corrected: only what was changed.
      // For a record sent out to be corrected: only the lines they altered from what was sent (so a line left alone
      // never undoes a newer change made in Tabella), and only where that differs from the record as it is now.
      if (form.row_id != null) {
        const now = (await adminPool.query(`SELECT ${form.fields.map(f => q(f.name)).join(', ')} FROM ${id(form.schema_name)}.${id(form.table_name)} WHERE ${q(form.id_column)}::text = $1`, [form.row_id]).catch(() => ({ rows: [] }))).rows[0] || {};
        const asSent = v => v instanceof Date ? v.toISOString().slice(0, 10) : v;
        const same = (f, a, b) => ['number', 'currency'].includes(f.kind) && a != null && b != null && a !== '' && b !== '' ? Number(a) === Number(b) : shown(f, a) === shown(f, b); // 95 and 95.00 are the same amount
        for (const f of form.fields) if (f.name in values && (same(f, values[f.name], form.sent?.[f.name]) || same(f, values[f.name], asSent(now[f.name])))) delete values[f.name];
      }
      for (const f of form.fields) if (form.row_id == null && f.notNull && (values[f.name] === undefined || values[f.name] === null)) problems.push(`${f.label} is needed.`);
      if (problems.length) return done('problems', `Thank you. I couldn’t save it yet:\n\n${problems.map(p => '- ' + p).join('\n')}\n\nReply again with those lines corrected (keep the line with T-${form.code}).`, { problems });
      const names = Object.keys(values);
      if (!names.length) return done('empty', form.row_id != null ? 'Thank you. Nothing was different from what I sent, so nothing was changed.' : `I couldn’t find any answers. Type each answer after its colon, like “${form.fields[0].label}: your answer”, and keep the line with T-${form.code}.`);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('role', $1, true), set_config('tabella.actor', $2, true), set_config('tabella.source', 'form', true)", [form.role, `email: ${String(from || 'unknown').slice(0, 120)}`]);
        const cast = n => form.fields.find(f => f.name === n).sqlType, tbl = `${id(form.schema_name)}.${id(form.table_name)}`;
        if (form.row_id == null) await client.query(`INSERT INTO ${tbl} (${names.map(q).join(', ')}) VALUES (${names.map((n, i) => `$${i + 1}::${cast(n)}`).join(', ')})`, names.map(n => values[n]));
        else {
          const r = await client.query(`UPDATE ${tbl} SET ${names.map((n, i) => `${q(n)} = $${i + 1}::${cast(n)}`).join(', ')} WHERE ${q(form.id_column)}::text = $${names.length + 1}`, [...names.map(n => values[n]), form.row_id]);
          if (!r.rowCount) { await client.query('ROLLBACK'); return done('refused', 'Sorry, that record isn’t there any more, so nothing was changed.'); }
        }
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (e.code === '42501') return done('refused', 'Sorry, this form can no longer take answers. Ask whoever sent it to send it again.');
        const why = pgMessage(e); if (why) return done('problems', `Thank you. I couldn’t save it:\n\n- ${why.replace(/ ?Nothing was saved\.$/, '')}\n\nReply again with that corrected (keep the line with T-${form.code}).`, { problems: [why] });
        throw e;
      } finally { client.release(); }
      await adminPool.query('UPDATE tabella.mail_forms SET uses = uses + 1, last_use = now(), last_from = $2 WHERE code = $1', [form.code, String(from || '').slice(0, 200)]);
      const said = names.map(n => { const f = form.fields.find(x => x.name === n); return `- ${f.label}: ${shown(f, values[n]) || '(emptied)'}`; }).join('\n');
      return done('saved', `Thank you. ${form.row_id != null ? 'Changed' : 'Saved'}:\n\n${said}\n\n${form.row_id != null ? 'To change it again' : 'To send another'}, reply to the first email again.`, { saved: names, record: form.row_id });
    },
  };
}
