// SPDX-License-Identifier: AGPL-3.0-or-later
// Email keys: narrow access to Tabella for someone who only has email. An administrator gives an address a key to a
// few tables, each with one right: see it, add to it, or see, add and correct. Tabella emails the key; the person
// replies to that email with a line such as "list Devices", "add Devices" or "change Devices 12", and Tabella answers
// with the list, or with a form to fill in (src/mailforms.mjs), whose reply is then saved.
//
// The narrowing is PostgreSQL's, not this file's: every key is a role of its own holding exactly those rights on
// exactly those columns, and everything a key does runs as that role. A key can never delete, never reach a table
// or a hidden field it wasn't given, stops on its date, and is taken back in one click (the role is dropped, so
// forms already sent for it stop too). If the person's mail is taken over, this is all the intruder gets; what they
// changed is in the history under "email: <address>", where each change can be undone.
//
// A message is acted on only if it comes from the key's address, is a reply to an email Tabella sent for that key
// (a signed Message-ID, as for forms), and the receiving server said its sender checks passed.
import crypto from 'node:crypto';
import pg from 'pg';
import { q, qt } from './catalog.mjs';
import { UserError } from './data.mjs';
import { ensureRole, syncRowPolicies } from './access.mjs';
import { PUBLIC_KINDS } from './forms.mjs';

const id = pg.escapeIdentifier;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const KEY = /K-([A-HJ-NP-Z2-9]{10})/;
export const RIGHTS = { view: 'see it', add: 'add to it', edit: 'see it, add to it and correct it' };
const LIST_MAX = 200;

export const MAILKEYS_SQL = `
CREATE TABLE IF NOT EXISTS tabella.mail_keys (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code text NOT NULL UNIQUE, recipient text NOT NULL, role name NOT NULL,
  tables jsonb NOT NULL, created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  ended_at timestamptz, uses integer NOT NULL DEFAULT 0, last_use timestamptz, refused integer NOT NULL DEFAULT 0, last_refused text);
COMMENT ON TABLE tabella.mail_keys IS 'Email keys: one row per key given to an address, with the tables and rights its own role holds. Read only by the administrator connection.';`;

const bare = a => { const m = /<([^<>\s]+@[^<>\s]+)>/.exec(String(a || '')); return (m ? m[1] : String(a || '')).trim().toLowerCase(); };
const day = d => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
const shown = (f, v) => v == null || v === '' ? '' : Array.isArray(v) ? v.join(', ') : v instanceof Date ? v.toISOString().slice(0, 10) : f.kind === 'boolean' ? (v ? 'yes' : 'no') : String(v).replace(/\s*\n\s*/g, ' / ').slice(0, 200);
// The fields a key can show or take: what can be written as a line of text. Never hidden fields, files or links.
const plain = t => t.columns.filter(c => !c.hidden && PUBLIC_KINDS.has(c.kind) && c.kind !== 'file');
const fillable = t => plain(t).filter(f => f.editable && f.name !== t.idColumn);
const snapshot = f => ({ name: f.name, label: f.label, kind: f.kind, sqlType: f.sqlType, notNull: f.notNull, options: (f.options || []).map(o => ({ value: o.value })) });
// What the person typed: their own lines, above whatever their mail program quoted.
function ownWords(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^\s*>/.test(line) || /^\s*On .+ wrote:\s*$/i.test(line) || /^-{2,}\s*(Original|Forwarded)/i.test(line) || /^--\s*$/.test(line)) break;
    if (line.trim()) out.push(line.trim());
  }
  return out.slice(0, 4).join(' ').slice(0, 300);
}

export function makeMailKeys({ adminPool, db, mailbox, mailForms, prefix, authenticator, catalog, log = console }) {
  const newCode = () => Array.from(crypto.randomBytes(10), b => ALPHABET[b % 32]).join('');
  const replies = new Map();
  const mayReply = to => { const now = Date.now(), list = (replies.get(to) || []).filter(t => now - t < 3600000); if (list.length >= 20) return false; list.push(now); replies.set(to, list); return true; };
  const inTx = async fn => { const c = await adminPool.connect(); try { await c.query('BEGIN'); await c.query(`SET LOCAL lock_timeout = '5s'`); const r = await fn(c); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); } };
  // Run a read as the key's own role, so PostgreSQL decides what it may see.
  const asKey = async (role, fn) => { const c = await db.connect(); try { await c.query('BEGIN READ ONLY'); await c.query("SELECT set_config('role', $1, true)", [role]); return await fn(c); } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); } };
  const tableOf = (cat, e) => cat.tables[`${e.schema}.${e.table}`];
  const menu = (key, cat) => key.tables.map(e => `- ${tableOf(cat, e)?.label || e.table}: ${RIGHTS[e.right]}`).join('\n');
  const howTo = (key, cat) => {
    const name = e => tableOf(cat, e)?.label || e.table;
    const lines = [];
    const see = key.tables.find(e => e.right !== 'add'), add = key.tables.find(e => e.right !== 'view'), edit = key.tables.find(e => e.right === 'edit');
    if (see) lines.push(`  list ${name(see)}`);
    if (add) lines.push(`  add ${name(add)}`);
    if (edit) lines.push(`  change ${name(edit)} 12      (the number is shown in the list)`);
    lines.push('  help');
    return `Reply to this email with one line saying what you want:\n\n${lines.join('\n')}`;
  };
  const footer = key => `This key works until ${day(key.expires_at)}, only in replies to these emails, and only from ${key.recipient}.\nPlease keep this line in your reply: K-${key.code}`;
  const subjectOf = (key, cat) => `Your key to ${key.tables.map(e => tableOf(cat, e)?.label || e.table).slice(0, 3).join(', ')}${key.tables.length > 3 ? '…' : ''} [K-${key.code}]`;
  const end = async key => inTx(async c => {
    if (!(await c.query('UPDATE tabella.mail_keys SET ended_at = now() WHERE id = $1 AND ended_at IS NULL', [key.id])).rowCount) return false;
    await c.query('DELETE FROM tabella.mail_forms WHERE role = $1', [key.role]);
    if ((await c.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [key.role])).rowCount) { await c.query(`DROP OWNED BY ${id(key.role)}`); await c.query(`DROP ROLE ${id(key.role)}`); }
    for (const e of key.tables) if ((await c.query('SELECT to_regclass($1) AS r', [`${id(e.schema)}.${id(e.table)}`])).rows[0].r) await syncRowPolicies(c, { schema: e.schema, table: e.table });
    return true;
  });

  const keys = {
    // Give an address a key. tables: [{ schema, table, right: 'view' | 'add' | 'edit' }].
    async give({ to, tables, days = 30, note, actor }) {
      const recipient = String(to || '').trim().toLowerCase();
      if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(recipient)) throw new UserError('Enter one email address.');
      days = Number(days); if (!Number.isInteger(days) || days < 1 || days > 366) throw new UserError('A key lasts between 1 day and a year.');
      const wanted = (Array.isArray(tables) ? tables : []).filter(e => e && RIGHTS[e.right]);
      if (!wanted.length) throw new UserError('Choose at least one table and what the key may do with it.');
      if (wanted.length > 12) throw new UserError('12 tables at most for one key. Fewer is safer.');
      if (!(await mailbox.ready())) throw new UserError('Set up Tabella’s mailbox first (Admin → Settings → Mailbox).', 409);
      const cat = await catalog(), code = newCode(), list = [];
      for (const e of wanted) {
        const t = cat.tables[`${e.schema}.${e.table}`];
        if (!t || t.isJunction) throw new UserError('One of those tables no longer exists.', 404);
        if (list.some(x => x.t === t)) continue;
        if (e.right !== 'view' && (!t.idColumn || (t.relkind !== 'r' && t.relkind !== 'p'))) throw new UserError(`${t.label} can only be seen, not added to or corrected.`);
        if (!plain(t).length) throw new UserError(`${t.label} has no fields that can be written in an email.`);
        list.push({ t, right: e.right });
      }
      const key = await inTx(async c => {
        const role = await ensureRole(c, `${prefix}key_${crypto.createHash('sha256').update(code).digest('hex').slice(0, 12)}`);
        await c.query(`COMMENT ON ROLE ${id(role)} IS ${pg.escapeLiteral('Email key: ' + recipient.slice(0, 60))}`);
        for (const { t, right } of list) {
          const cols = plain(t), names = cols.map(f => q(f.name)), writable = fillable(t).map(f => q(f.name));
          await c.query(`GRANT USAGE ON SCHEMA ${q(t.schema)} TO ${id(role)}`);
          if (right !== 'add') await c.query(`GRANT SELECT (${[...new Set([t.idColumn && q(t.idColumn), ...names].filter(Boolean))].join(', ')}) ON ${qt(t)} TO ${id(role)}`);
          if (right !== 'view' && writable.length) {
            await c.query(`GRANT INSERT (${writable.join(', ')}) ON ${qt(t)} TO ${id(role)}`);
            for (const s of (await c.query(`SELECT s.oid::regclass::text AS seq FROM pg_depend d JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S' WHERE d.refobjid = $1::regclass AND d.deptype IN ('a','i')`, [qt(t)])).rows) await c.query(`GRANT USAGE ON SEQUENCE ${s.seq} TO ${id(role)}`);
          }
          if (right === 'edit' && writable.length) await c.query(`GRANT UPDATE (${writable.join(', ')}) ON ${qt(t)} TO ${id(role)}`);
          await syncRowPolicies(c, { schema: t.schema, table: t.name });
        }
        await c.query(`GRANT ${id(role)} TO ${id(authenticator)} WITH INHERIT FALSE, SET TRUE`);
        return (await c.query(`INSERT INTO tabella.mail_keys (code, recipient, role, tables, created_by, expires_at) VALUES ($1, $2, $3, $4, $5, now() + $6::int * interval '1 day') RETURNING *`,
          [code, recipient, role, JSON.stringify(list.map(({ t, right }) => ({ schema: t.schema, table: t.name, right }))), actor, days])).rows[0];
      });
      try {
        await mailbox.send({ to: recipient, subject: subjectOf(key, cat), messageId: mailForms.stamp(code),
          text: [`${actor} has given you a key to ${key.tables.length === 1 ? 'this list' : 'these lists'} in Tabella:`, '', menu(key, cat), ...(note ? ['', String(note).trim().slice(0, 1000)] : []), '', howTo(key, cat), '', footer(key)].join('\n') });
      } catch (e) { await end(key); throw new UserError(`The email to ${recipient} couldn’t be sent (${String(e.message).slice(0, 120)}), so no key was made.`, 502); }
      return keys.one(key.id);
    },
    async one(keyId) { return (await keys.list()).find(k => String(k.id) === String(keyId)) || null; },
    // Every key, newest first. Keys past their date are ended here, which drops their roles.
    async list() {
      for (const k of (await adminPool.query('SELECT * FROM tabella.mail_keys WHERE ended_at IS NULL AND expires_at < now()')).rows) await end(k).catch(e => log.error('mail key', e.message));
      const cat = await catalog();
      return (await adminPool.query('SELECT id, recipient, tables, created_by, created_at, expires_at, ended_at, uses, last_use, refused, last_refused FROM tabella.mail_keys ORDER BY ended_at IS NOT NULL, created_at DESC LIMIT 200')).rows
        .map(k => ({ ...k, live: !k.ended_at, tables: k.tables.map(e => ({ ...e, label: tableOf(cat, e)?.label || e.table, does: RIGHTS[e.right] })) }));
    },
    // Take a key back, now.
    async revoke(keyId) {
      const key = (await adminPool.query('SELECT * FROM tabella.mail_keys WHERE id = $1', [keyId])).rows[0];
      if (!key) throw new UserError('No such key.', 404);
      return end(key);
    },
    // The tables a key could be given to.
    async choices() { const cat = await catalog(); return Object.values(cat.tables).filter(t => !t.isJunction && plain(t).length).map(t => ({ schema: t.schema, table: t.name, label: t.label, workspace: cat.workspaces?.find?.(w => w.name === t.schema)?.label || t.schema, writable: !!t.idColumn && (t.relkind === 'r' || t.relkind === 'p') })); },

    // One incoming message that names a key.
    async handle({ from, subject, text, messageId, auto = false, refs = '', auth = 'none' }) {
      const m = KEY.exec(`${subject}\n${text}`);
      if (!m) return { status: 'ignored', why: 'no key' };
      const mid = String(messageId || '').slice(0, 300) || null;
      if (!(await mailForms.firstSight(mid))) return { status: 'ignored', why: 'seen before' };
      const key = (await adminPool.query('SELECT * FROM tabella.mail_keys WHERE code = $1', [m[1]])).rows[0];
      const sender = bare(from), threaded = mid && /^<[^<>\s]+>$/.test(mid) ? mid : undefined;
      const say = async (status, reply, extra = {}) => {
        await mailForms.outcome(mid, status);
        const machine = auto || /^(mailer-daemon|postmaster|no-?reply|donotreply)@/i.test(sender) || !sender;
        if (reply && !machine && mayReply(sender)) await mailbox.send({ to: sender, subject: /^re:/i.test(subject || '') ? subject : `Re: ${subject || 'your key'}`, text: reply, headers: { 'Auto-Submitted': 'auto-replied' }, messageId: mailForms.stamp(m[1]), inReplyTo: threaded }).catch(e => log.error('mail key reply', e.message));
        return { status, reply, ...extra };
      };
      const turnAway = async (why, reply) => { if (key) await adminPool.query('UPDATE tabella.mail_keys SET refused = refused + 1, last_refused = $2 WHERE id = $1', [key.id, `${sender.slice(0, 120)}: ${why}`]); return say('refused', reply, { why }); };
      // A key can add and change records, so it needs the receiving mail server's word that the sender is genuine:
      // a pass, not merely no failure (name that server in Settings → Mailbox → "Trust sender checks only from").
      if (auth !== 'pass') { await mailForms.outcome(mid, 'refused'); if (key) await adminPool.query('UPDATE tabella.mail_keys SET refused = refused + 1, last_refused = $2 WHERE id = $1', [key.id, `${sender.slice(0, 120)}: ${auth === 'fail' ? 'failed the mail server’s sender check' : 'no sender check from the mail server'}`]); return { status: 'refused', why: auth === 'fail' ? 'sender check failed' : 'no sender check' }; }
      if (!key || key.ended_at) return say('refused', 'Sorry, this key no longer works. Ask whoever gave it to you for a new one.');
      if (sender !== key.recipient) return turnAway('not the address it was given to', 'Sorry, this key only works from the address it was given to.');
      if (!mailForms.answersOurs(refs, key.code)) return turnAway('not a reply to the email', 'Sorry, I can only act on a reply to an email I sent you for this key. Please open one of those, press Reply, and type your line there.');
      if (new Date(key.expires_at) < new Date()) { await end(key).catch(() => {}); return turnAway('too late', `Sorry, this key stopped working on ${day(key.expires_at)}. Ask ${key.created_by} for a new one.`); }

      const cat = await catalog(), words = ownWords(text), low = ` ${words.toLowerCase()} `;
      const help = lead => say('help', [lead, '', 'Your key:', '', menu(key, cat), '', howTo(key, cat), '', footer(key)].join('\n'));
      const known = key.tables.map(e => ({ e, t: tableOf(cat, e) })).filter(x => x.t);
      const named = known.filter(x => { const l = x.t.label.toLowerCase(); return low.includes(l) || (l.endsWith('s') && low.includes(` ${l.slice(0, -1)} `)); }).sort((a, b) => b.t.label.length - a.t.label.length)[0] || (known.length === 1 ? known[0] : null);
      const verb = /\b(add|new|create)\b/.test(low) ? 'add' : /\b(change|edit|correct|update|fix)\b/.test(low) ? 'change' : /\b(list|show|send|see|get|all|what)\b/.test(low) ? 'list' : /\bhelp\b/.test(low) || !words ? 'help' : named ? 'list' : 'help';
      if (verb === 'help') return help(words && !/\bhelp\b/.test(low) ? `I didn’t understand “${words.slice(0, 80)}”.` : 'Here is what you can ask for.');
      if (!named) return help(`Which list? I couldn’t find one of yours in “${words.slice(0, 80)}”.`);
      const { e, t } = named, used = () => adminPool.query('UPDATE tabella.mail_keys SET uses = uses + 1, last_use = now() WHERE id = $1', [key.id]);
      const cols = plain(t), writable = fillable(t);
      try {
        if (verb === 'list') {
          if (e.right === 'add') return turnAway('asked to see a list it may only add to', `Sorry, your key lets you add to ${t.label}, not see it. To add, reply: add ${t.label}`);
          const rows = await asKey(key.role, async c => (await c.query(`SELECT ${[...new Set([q(t.idColumn), ...cols.map(f => q(f.name))])].join(', ')} FROM ${qt(t)} ORDER BY ${q(t.idColumn)} LIMIT ${LIST_MAX + 1}`)).rows);
          const title = cols.find(f => f.name === t.displayColumn) || cols[0], rest = cols.filter(f => f !== title && f.name !== t.idColumn);
          const body = rows.slice(0, LIST_MAX).map(r => { const more = rest.map(f => [f.label, shown(f, r[f.name])]).filter(x => x[1]).map(x => `${x[0]}: ${x[1]}`).join(' · '); return `#${r[t.idColumn]}  ${shown(title, r[title.name]) || '(no name)'}${more ? `\n    ${more}` : ''}`; }).join('\n');
          await used();
          return say('listed', [`${t.label}: ${rows.length > LIST_MAX ? `the first ${LIST_MAX} records` : rows.length === 1 ? '1 record' : `${rows.length} records`}`, '', body || '(nothing here yet)', '',
            ...(e.right === 'edit' ? [`To correct one, reply with its number: change ${t.label} 12`, `To add one, reply: add ${t.label}`, ''] : []), footer(key)].join('\n'), { count: Math.min(rows.length, LIST_MAX) });
        }
        if (e.right === 'view') return turnAway('asked to change a list it may only see', `Sorry, your key lets you see ${t.label}, not change it. To see it, reply: list ${t.label}`);
        if (!writable.length) return say('refused', `Sorry, ${t.label} has nothing that can be filled in by email.`);
        if (verb === 'add') {
          const missing = t.columns.filter(c => c.notNull && !c.hasDefault && !c.identity && !c.generated && c.kind !== 'link' && !writable.includes(c));
          if (missing.length) return say('refused', `Sorry, ${t.label} can’t be added to by email: ${missing.map(c => c.label).join(', ')} must be filled in and can’t be written in an email.`);
          await mailForms.issue({ ref: -Number(key.id), t, role: key.role, fields: writable.map(snapshot), title: `Add to ${t.label}`, recipient: key.recipient, actor: key.created_by, inReplyTo: threaded });
          await used(); await mailForms.outcome(mid, 'form sent');
          return { status: 'form sent' };
        }
        if (e.right !== 'edit') return turnAway('asked to correct a list it may only add to', `Sorry, your key lets you add to ${t.label}, not correct it. To add, reply: add ${t.label}`);
        const after = low.slice(low.indexOf(t.label.toLowerCase()) >= 0 ? low.indexOf(t.label.toLowerCase()) + t.label.length : 0), which = /#?\s*([a-z0-9][\w-]{0,60})\s*$/i.exec(after.replace(/\b(number|record|no\.?)\b/g, ' ').trim())?.[1] || /#\s*(\w[\w-]*)/.exec(low)?.[1];
        if (!which) return say('help', `Which one? Reply with its number from the list, like: change ${t.label} 12\n\nTo see the numbers, reply: list ${t.label}\n\n${footer(key)}`);
        const row = await asKey(key.role, async c => (await c.query(`SELECT ${writable.map(f => q(f.name)).join(', ')} FROM ${qt(t)} WHERE ${q(t.idColumn)}::text = $1`, [which])).rows[0]);
        if (!row) return say('refused', `Sorry, there is no ${t.label} record numbered ${which}. To see the numbers, reply: list ${t.label}\n\n${footer(key)}`);
        const values = Object.fromEntries(writable.map(f => [f.name, row[f.name] instanceof Date ? row[f.name].toISOString().slice(0, 10) : row[f.name]]));
        await mailForms.issue({ ref: -Number(key.id), t, role: key.role, fields: writable.map(snapshot), values, title: `Correct ${t.label} #${which}`, recipient: key.recipient, recordId: which, actor: key.created_by, inReplyTo: threaded });
        await used(); await mailForms.outcome(mid, 'form sent');
        return { status: 'form sent', record: which };
      } catch (err) {
        if (err.code === '42501') return say('refused', 'Sorry, this key can no longer do that. Ask whoever gave it to you for a new one.');
        log.error('mail key', err.message);
        return say('problems', 'Sorry, something went wrong on my side and nothing was changed. Please try again in a little while.');
      }
    },
  };
  return keys;
}
