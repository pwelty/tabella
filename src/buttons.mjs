// SPDX-License-Identifier: AGPL-3.0-or-later
// Button fields: a button in every row (grid, record panel, gallery) that does one thing with that record:
// opens a link built from its fields, runs an automation on it, or calls a webhook with it. A button holds no data;
// it lives in tabella.column_meta (kind 'button', column name 'calc:<n>…') with its settings in config.
// Pressing goes through the server, as the person: they must be able to open the record, and a button can be kept
// to people who can edit the table. The webhook's signing secret never leaves the server.
import crypto from 'node:crypto';
import { getRow, UserError } from './data.mjs';
import { checkUrl, safeFetch } from './outbound.mjs';
import { sign } from './automations.mjs';

const STYLES = ['primary', 'plain', 'danger'];
// What an administrator typed, made safe to store. before: the stored settings when editing (keeps the secret).
export function cleanButton(b, { before = null } = {}) {
  const fail = m => Object.assign(new Error(m), { status: 422 });
  const text = String(b?.text || '').trim().slice(0, 40);
  if (!text) throw fail('Say what the button says.');
  const action = ['url', 'automation', 'webhook'].includes(b.action) ? b.action : null;
  if (!action) throw fail('Choose what the button does.');
  const out = { text, action, style: STYLES.includes(b.style) ? b.style : 'plain', confirm: String(b.confirm || '').trim().slice(0, 200) || null, who: b.who === 'editors' ? 'editors' : 'everyone' };
  if (action === 'url') {
    out.url = String(b.url || '').trim().slice(0, 1000);
    if (!/^(https?:\/\/|mailto:|tel:|\{)/i.test(out.url)) throw fail('The link starts with https://, http://, mailto: or tel: (or with a {Field} that holds one).');
  } else if (action === 'automation') {
    out.automation = Number(b.automation);
    if (!Number.isInteger(out.automation) || out.automation < 1) throw fail('Choose the automation to run. Make one with the trigger “someone presses a button on a record” first.');
  } else {
    out.url = String(b.url || '').trim();
    if (!/^https?:\/\/\S+$/i.test(out.url)) throw fail('Enter the webhook address (http:// or https://).');
    out.secret = before?.action === 'webhook' && before.url === out.url && before.secret ? before.secret : crypto.randomBytes(24).toString('base64url');
  }
  return out;
}
// What the browser may know about a button (never the webhook address or its secret).
export const publicButton = b => ({ text: b?.text || 'Button', action: b?.action, style: b?.style || 'plain', confirm: b?.confirm || null, who: b?.who || 'everyone' });

// {Field} placeholders in a link, each value encoded so it can't break out of its place in the address.
function fillUrl(template, t, row) {
  const whole = /^\{([^}]+)\}$/.exec(template.trim()); // a field that holds the entire address
  const value = name => { const c = t.columns.find(x => x.label.toLowerCase() === name.trim().toLowerCase() || x.name === name.trim()); const v = c ? row[c.name] : undefined; return v == null ? '' : Array.isArray(v) ? v.map(x => x?.label ?? x).join(', ') : String(v); };
  return whole ? value(whole[1]).trim() : template.replace(/\{([^}]+)\}/g, (m, name) => encodeURIComponent(value(name)));
}

export function registerButtonRoutes(app, { catalog, adminPool, automations }) {
  app.post('/api/buttons/:schema/:table/:id/:column', async c => {
    const cat = await catalog(c), t = cat.tables[`${c.req.param('schema')}.${c.req.param('table')}`];
    const col = t?.columns.find(x => x.name === c.req.param('column') && x.kind === 'button');
    if (!t || !col) throw new UserError('That button isn’t there any more.', 404);
    const b = col.button || {};
    if (b.who === 'editors' && (t.readOnlyReason || !t.can_update)) throw new UserError('This button is for people who can edit this table.', 403);
    const row = await getRow(c.get('db'), cat, t, c.req.param('id')); // as the person: row rules apply
    if (!row) throw new UserError('This record no longer exists, or you can’t see it.', 404);
    if (b.action === 'url') {
      const url = fillUrl(b.url || '', t, row);
      if (!/^(https?:\/\/|mailto:|tel:)\S+$/i.test(url)) throw new UserError(url ? 'This record’s link isn’t a web, mail or phone address.' : 'This record has nothing to open: the field the link is built from is empty.');
      return c.json({ open: url });
    }
    if (c.get('readOnly')) throw new UserError('This key is read-only.', 403);
    if (b.action === 'automation') {
      const engine = automations();
      const a = adminPool && (await adminPool.query(`SELECT id, name, enabled, schema_name, table_name, trigger FROM tabella.automations WHERE id = $1`, [b.automation])).rows[0];
      if (!engine || !a || a.trigger?.type !== 'button' || a.schema_name !== t.schema || a.table_name !== t.name) throw new UserError('The automation this button runs is gone, or is no longer a button automation for this table.', 409);
      if (!a.enabled) throw new UserError(`The automation “${a.name}” is switched off.`, 409);
      await engine.runOn(a.id, c.req.param('id'), c.get('user').email);
      return c.json({ started: a.name }, 202);
    }
    if (b.action === 'webhook') {
      await checkUrl(b.url);
      const visible = Object.fromEntries(t.columns.filter(x => !x.hidden && x.kind !== 'button' && x.name in row).map(x => [x.name, row[x.name]]));
      const body = JSON.stringify({ button: { field: col.label, text: b.text }, event: { type: 'button', table: t.key, id: String(c.req.param('id')), at: new Date().toISOString(), by: c.get('user').email }, record: visible });
      let res;
      try { res = await safeFetch(b.url, { method: 'POST', body, signal: AbortSignal.timeout(10000), headers: { 'Content-Type': 'application/json', 'User-Agent': 'Tabella-Buttons', 'X-Tabella-Event': 'button', ...(b.secret ? { 'X-Tabella-Signature': sign(b.secret, body) } : {}) } }); }
      catch (e) { throw new UserError(`The address didn’t answer (${String(e.message).slice(0, 120)}).`, 502); }
      if (!res.ok) throw new UserError(`The address answered ${res.status}.`, 502);
      return c.json({ sent: res.status });
    }
    throw new UserError('This button isn’t set up yet.', 409);
  });
  // An administrator reads a button's full settings (to edit it), including its webhook address and secret.
  app.get('/api/buttons/:schema/:table/:column/settings', async c => {
    if (c.get('user').role !== 'admin' || !adminPool) throw new UserError('Only administrators can see a button’s settings.', 403);
    const r = (await adminPool.query(`SELECT label, config FROM tabella.column_meta WHERE schema_name = $1 AND table_name = $2 AND column_name = $3 AND kind = 'button'`, [c.req.param('schema'), c.req.param('table'), c.req.param('column')])).rows[0];
    if (!r) throw new UserError('No such button.', 404);
    return c.json({ label: r.label, ...r.config });
  });
}
