// SPDX-License-Identifier: AGPL-3.0-or-later
'use strict';
// The automation editor (Admin → Automations → New / Edit). The page carries the automation, the tables and the
// groups as JSON; this draws the form from a plain object, and sends that object back when saved.
// $, esc, send and toast come from account.js, loaded before this.
(() => {
  const root = document.getElementById('auto-editor'); if (!root) return;
  const data = JSON.parse(document.getElementById('auto-data').textContent);
  const WHEN = { created: 'a record is created', updated: 'a record is updated', field_changed: 'chosen fields change', matches: 'a record starts to match conditions', deleted: 'a record is deleted', button: 'someone presses a button on a record', schedule: 'on a schedule', webhook: 'a webhook is received' };
  const OPS = { is: 'is', is_not: 'is not', contains: 'contains', not_contains: 'doesn’t contain', gt: 'is more than', lt: 'is less than', not_empty: 'is not empty', empty: 'is empty' };
  const DO = { update_record: 'Update the record', create_record: 'Add a record', webhook: 'Call a webhook', email: 'Send an email' };
  const HAS_RECORD = ['created', 'updated', 'field_changed', 'matches', 'button'];
  const pairs = o => Object.entries(o || {}).map(([field, value]) => ({ field, value }));
  const a = data.automation;
  const firstTable = Object.keys(data.tables)[0] || '';
  // The working copy.
  const m = {
    name: a?.name || '', table: a?.schema_name ? `${a.schema_name}.${a.table_name}` : firstTable,
    trigger: { type: 'created', every: 'daily', time: '09:00', cron: '', label: '', ...(a?.trigger || {}), fields: a?.trigger?.fields || (a?.trigger?.field ? [a.trigger.field] : []) },
    match: a?.condition?.match === 'or' ? 'or' : 'and',
    rules: (a?.condition?.rules || (a?.condition?.field ? [a.condition] : [])).map(r => ({ ...r })),
    actions: (a?.actions || [{ type: 'update_record', values: {} }]).map(x => ({ ...x, set: pairs(x.values), heads: Object.entries(x.headers || {}).map(([name, value]) => ({ name, value })) })),
    groups: new Set(data.chosen),
  };
  const table = key => data.tables[key] || { label: key, fields: [] };
  const needsTable = () => !['schedule', 'webhook'].includes(m.trigger.type);
  const opt = (value, label, chosen) => `<option value="${esc(value)}"${value === chosen ? ' selected' : ''}>${esc(label)}</option>`;
  const fieldOptions = (key, chosen, editableOnly) => table(key).fields.filter(f => !editableOnly || f.editable || f.name === chosen).map(f => opt(f.name, f.label, chosen)).join('');
  const tableOptions = chosen => Object.entries(data.tables).map(([k, t]) => opt(k, `${t.workspace} › ${t.label}`, chosen)).join('');

  function actionHtml(x, i) {
    const body = x.type === 'update_record' ? `<div class="auto-pairs">${x.set.map((p, j) => `<div class="auto-pair"><select data-m="actions.${i}.set.${j}.field" aria-label="Field to set">${fieldOptions(m.table, p.field, true)}</select><input data-m="actions.${i}.set.${j}.value" value="${esc(p.value)}" placeholder="value, or {Field} from the record" aria-label="Value"><button type="button" class="filter-remove" data-del="actions.${i}.set.${j}" aria-label="Remove">×</button></div>`).join('')}<button type="button" class="subtle" data-add="actions.${i}.set">＋ Set another field</button></div>`
      : x.type === 'create_record' ? `<label>In table<select data-m="actions.${i}.table" data-redraw>${tableOptions(x.table)}</select></label><div class="auto-pairs">${x.set.map((p, j) => `<div class="auto-pair"><select data-m="actions.${i}.set.${j}.field" aria-label="Field">${fieldOptions(x.table, p.field, true)}</select><input data-m="actions.${i}.set.${j}.value" value="${esc(p.value)}" placeholder="value, or {Field} from the record" aria-label="Value"><button type="button" class="filter-remove" data-del="actions.${i}.set.${j}" aria-label="Remove">×</button></div>`).join('')}<button type="button" class="subtle" data-add="actions.${i}.set">＋ Set a field</button></div>`
      : x.type === 'webhook' ? `<label>Address<input data-m="actions.${i}.url" value="${esc(x.url || '')}" placeholder="https://n8n.example.com/webhook/…" inputmode="url"></label>
        ${x.secret ? `<label>Signing secret<input readonly value="${esc(x.secret)}" data-copy aria-label="Signing secret"><small>Each call carries <code class="raw">X-Tabella-Signature: sha256=…</code>, the HMAC of the body with this secret.</small></label>` : '<p class="panel-note">A signing secret is made when you save, so the receiver can check a call really came from here.</p>'}
        <div class="auto-pairs"><span class="field-label">Extra headers (optional, for example a key the receiver expects)</span>${x.heads.map((h, j) => `<div class="auto-pair"><input data-m="actions.${i}.heads.${j}.name" value="${esc(h.name)}" placeholder="Header name" aria-label="Header name"><input data-m="actions.${i}.heads.${j}.value" value="${esc(h.value)}" placeholder="Value" aria-label="Header value"><button type="button" class="filter-remove" data-del="actions.${i}.heads.${j}" aria-label="Remove">×</button></div>`).join('')}<button type="button" class="subtle" data-add="actions.${i}.heads">＋ Add a header</button></div>`
      : `<label>To<input data-m="actions.${i}.to" value="${esc(x.to || '')}" placeholder="name@example.com or {Email}"></label><label>Subject<input data-m="actions.${i}.subject" value="${esc(x.subject || '')}"></label><label>Message<textarea data-m="actions.${i}.body" rows="3" placeholder="{Name} changed.">${esc(x.body || '')}</textarea></label>${data.mailer ? '' : '<p class="panel-note">Email isn’t set up on this Tabella (SMTP_URL), so this step will fail until it is.</p>'}`;
    return `<div class="auto-step" data-step="${i}"><div class="auto-step-head"><span class="auto-step-n">${i + 1}</span><select data-m="actions.${i}.type" data-redraw aria-label="What it does">${Object.entries(DO).map(([k, v]) => `<option value="${k}"${k === x.type ? ' selected' : ''}${k === 'update_record' && !HAS_RECORD.includes(m.trigger.type) ? ' disabled' : ''}>${v}</option>`).join('')}</select>${m.actions.length > 1 ? `<button type="button" class="filter-remove" data-del="actions.${i}" aria-label="Remove this step">×</button>` : ''}</div>${body}</div>`;
  }

  function draw() {
    const t = m.trigger, hook = t.type === 'webhook';
    root.innerHTML = `<section class="panel wide auto-panel"><label>Name<input data-m="name" value="${esc(m.name)}" maxlength="80" placeholder="e.g. Tell n8n when a painting sells" id="auto-name"></label></section>
<section class="panel wide auto-panel"><h2>When</h2><div class="auto-row"><label>This happens<select data-m="trigger.type" data-redraw id="auto-when">${Object.entries(WHEN).map(([k, v]) => opt(k, v, t.type)).join('')}</select></label>
${needsTable() ? `<label>In table<select data-m="table" data-redraw id="auto-table">${tableOptions(m.table)}</select></label>` : ''}
${t.type === 'schedule' ? `<label>Every<select data-m="trigger.every" data-redraw>${[['hourly', 'hour'], ['daily', 'day'], ['weekly', 'Monday'], ['custom', 'custom (cron)']].map(([k, v]) => opt(k, v, t.every)).join('')}</select></label>${t.every === 'custom' ? `<label>Cron<input data-m="trigger.cron" value="${esc(t.cron || '')}" placeholder="0 9 * * 1-5"></label>` : t.every !== 'hourly' ? `<label>At<input type="time" data-m="trigger.time" value="${esc(t.time || '09:00')}"></label>` : ''}` : ''}
${t.type === 'button' ? `<label>Button says<input data-m="trigger.label" value="${esc(t.label || '')}" maxlength="40" placeholder="e.g. Send to framer"></label>` : ''}</div>
${t.type === 'field_changed' ? `<fieldset class="group-picks"><legend>Watch these fields</legend>${table(m.table).fields.map(f => `<label class="check"><input type="checkbox" data-watch="${esc(f.name)}"${t.fields.includes(f.name) ? ' checked' : ''}>${esc(f.label)}</label>`).join('')}</fieldset>` : ''}
${t.type === 'button' ? '<p class="panel-note">The button appears in the record panel for everyone who can open the record. Pressing it runs this automation on that record, with the automation’s own access.</p>' : ''}
${hook ? (t.token ? `<label>Send a POST request to<input readonly data-copy value="${esc(data.publicURL + '/hooks/' + t.token)}" id="auto-hook-url"><small>The JSON body is available to the steps as {payload.name}. Anyone with this address can start the automation, so treat it like a password.</small></label>` : '<p class="panel-note">Save the automation to get its address. Whatever JSON is sent there is available to the steps as {payload.name}.</p>') : ''}</section>
${needsTable() ? `<section class="panel wide auto-panel"><h2>${t.type === 'matches' ? 'The conditions' : 'Only if'}</h2>${m.rules.length ? '' : `<p class="panel-empty">${t.type === 'matches' ? 'Add the conditions a record must start to match.' : 'No conditions: it runs every time.'}</p>`}
${m.rules.map((r, i) => `<div class="filter-row auto-rule">${i === 0 ? '<span class="filter-where">Where</span>' : i === 1 ? `<select data-m="match" data-redraw aria-label="and or or">${opt('and', 'and', m.match)}${opt('or', 'or', m.match)}</select>` : `<span class="filter-where">${m.match}</span>`}
<select data-m="rules.${i}.field" aria-label="Field">${fieldOptions(m.table, r.field)}</select><select data-m="rules.${i}.op" data-redraw aria-label="Comparison">${Object.entries(OPS).map(([k, v]) => opt(k, v, r.op)).join('')}</select>
${['empty', 'not_empty'].includes(r.op) ? '<span class="filter-novalue"></span>' : `<input data-m="rules.${i}.value" value="${esc(r.value ?? '')}" placeholder="Value" aria-label="Value">`}<button type="button" class="filter-remove" data-del="rules.${i}" aria-label="Remove condition">×</button></div>`).join('')}
<button type="button" class="subtle" data-add="rules" id="auto-add-rule">＋ Add a condition</button>${t.type === 'matches' ? '<p class="panel-note">It runs once, at the moment a record goes from not matching to matching (or is created matching), not on every later edit.</p>' : ''}</section>` : ''}
<section class="panel wide auto-panel"><h2>Then</h2>${m.actions.map(actionHtml).join('')}<button type="button" class="subtle" data-add="actions" id="auto-add-step">＋ Add a step</button>
<p class="panel-note">Steps run in order, in one transaction. Use {Field name} for a value from the record${HAS_RECORD.includes(t.type) && t.type !== 'button' && t.type !== 'created' ? ' and {Field name (before)} for what it was before the change' : ''}.</p></section>
<section class="panel wide auto-panel"><fieldset class="group-picks"><legend>Runs with the access of</legend>${data.groups.map(g => `<label class="check"><input type="checkbox" data-group="${esc(g.role)}"${m.groups.has(g.role) ? ' checked' : ''}>${esc(g.label)}</label>`).join('') || '<p class="panel-empty">Make a group first (Groups &amp; access).</p>'}</fieldset>
<p class="panel-note">Each automation has its own PostgreSQL role in these groups, so it can read and change only what they allow. Its own changes never start other automations.</p>
<div class="form-notice error" id="auto-error" role="alert" hidden></div><div class="form-actions"><a class="tool-button" href="/admin/automations">Cancel</a><button type="button" class="primary" id="auto-save">${a ? 'Save changes' : 'Create automation'}</button></div></section>`;
  }

  // Paths like "actions.0.set.1.value" address the working copy.
  const walk = path => { const keys = path.split('.'); let o = m; for (const k of keys.slice(0, -1)) o = o[k]; return [o, keys.at(-1)]; };
  const fresh = { rules: () => ({ field: table(m.table).fields[0]?.name || '', op: 'is', value: '' }), actions: () => ({ type: HAS_RECORD.includes(m.trigger.type) ? 'update_record' : 'webhook', set: [], heads: [], table: firstTable }), set: (i) => ({ field: (m.actions[i].type === 'create_record' ? table(m.actions[i].table || firstTable) : table(m.table)).fields.find(f => f.editable)?.name || '', value: '' }), heads: () => ({ name: '', value: '' }) };
  root.addEventListener('input', e => { const el = e.target.closest('[data-m]'); if (!el) return; const [o, k] = walk(el.dataset.m); o[k] = el.value; });
  root.addEventListener('change', e => {
    const w = e.target.closest('[data-watch]'); if (w) { const s = new Set(m.trigger.fields); w.checked ? s.add(w.dataset.watch) : s.delete(w.dataset.watch); m.trigger.fields = [...s]; return; }
    const g = e.target.closest('[data-group]'); if (g) { g.checked ? m.groups.add(g.dataset.group) : m.groups.delete(g.dataset.group); return; }
    const el = e.target.closest('[data-m]'); if (!el) return;
    const [o, k] = walk(el.dataset.m); o[k] = el.value;
    if (el.dataset.m === 'table') { m.rules = []; m.trigger.fields = []; for (const x of m.actions) if (x.type === 'update_record') x.set = []; }
    if (/^actions\.\d+\.(type|table)$/.test(el.dataset.m)) { const x = o; x.set = []; if (x.type === 'create_record' && !x.table) x.table = firstTable; }
    if (el.dataset.m === 'trigger.type' && !HAS_RECORD.includes(m.trigger.type)) for (const x of m.actions) if (x.type === 'update_record') { x.type = 'webhook'; x.set = []; }
    if (el.hasAttribute('data-redraw')) draw();
  });
  root.addEventListener('click', async e => {
    const add = e.target.closest('[data-add]');
    if (add) { const [o, k] = walk(add.dataset.add); const step = /^actions\.(\d+)\.set$/.exec(add.dataset.add); (o[k] ||= []).push(step ? fresh.set(Number(step[1])) : fresh[k]()); return draw(); }
    const del = e.target.closest('[data-del]');
    if (del) { const [o, k] = walk(del.dataset.del); o.splice(Number(k), 1); return draw(); }
    const copy = e.target.closest('[data-copy]');
    if (copy) { copy.select(); navigator.clipboard?.writeText(copy.value).then(() => toast('Copied'), () => {}); return; }
    if (e.target.closest('#auto-save')) {
      const body = { name: m.name, table: needsTable() ? m.table : null, groups: [...m.groups],
        trigger: { type: m.trigger.type, fields: m.trigger.fields, every: m.trigger.every, time: m.trigger.time, cron: m.trigger.cron, label: m.trigger.label, tz: Intl.DateTimeFormat().resolvedOptions().timeZone },
        condition: needsTable() && m.rules.length ? { match: m.match, rules: m.rules } : null,
        actions: m.actions.map(x => x.type === 'update_record' ? { type: x.type, values: Object.fromEntries(x.set.filter(p => p.field).map(p => [p.field, p.value])) }
          : x.type === 'create_record' ? { type: x.type, table: x.table || firstTable, values: Object.fromEntries(x.set.filter(p => p.field).map(p => [p.field, p.value])) }
          : x.type === 'webhook' ? { type: x.type, url: (x.url || '').trim(), headers: Object.fromEntries(x.heads.filter(h => h.name.trim()).map(h => [h.name.trim(), h.value])) }
          : { type: 'email', to: x.to, subject: x.subject, body: x.body }) };
      const note = $('#auto-error'); note.hidden = true;
      try { const r = await send(a ? `/api/admin/automations/${a.id}` : '/api/admin/automations', a ? 'PUT' : 'POST', body); location.href = `/admin/automations/${r.id}?saved=1`; }
      catch (err) { note.textContent = err.message; note.hidden = false; note.scrollIntoView({ block: 'nearest' }); }
    }
  });
  draw();
  if (new URLSearchParams(location.search).get('saved')) { toast('Saved'); history.replaceState(null, '', location.pathname); }

  // ---- try it on a record: what it would do, with nothing changed and nothing sent ----
  const testBox = document.getElementById('auto-test'); if (!testBox || !a) return;
  const show = v => typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  testBox.addEventListener('submit', async e => {
    e.preventDefault();
    const out = $('#auto-test-result'); out.innerHTML = '<p class="panel-note">Working it out…</p>';
    let payload; const raw = testBox.elements.payload?.value.trim();
    if (raw) { try { payload = JSON.parse(raw); } catch { out.innerHTML = '<p class="form-notice error">The sample body isn’t valid JSON.</p>'; return; } }
    try {
      const r = await send(`/api/admin/automations/${a.id}/test`, 'POST', { record: testBox.elements.record?.value.trim() || undefined, payload });
      const on = r.record ? ` on record ${esc(r.record.id)}` : '';
      out.innerHTML = r.error ? `<p class="form-notice error">It would fail${on}: ${esc(r.error)}</p>`
        : r.skipped ? `<p class="form-notice">It would not run${on}. ${esc(r.skipped)}</p>`
        : `<p class="form-notice success">It would run${on}. Nothing was changed or sent.</p><ol class="auto-test-steps">${r.actions.map(x => `<li><b>${esc(DO[x.type] || x.type)}</b>${x.type === 'update_record' ? `: ${Object.entries(x.values).map(([k, v]) => `${esc(table(m.table).fields.find(f => f.name === k)?.label || k)} → “${esc(v)}”`).join(', ')}`
          : x.type === 'create_record' ? ` in ${esc(table(x.table).label)}: ${Object.entries(x.values || {}).map(([k, v]) => `${esc(table(x.table).fields.find(f => f.name === k)?.label || k)} = “${esc(v)}”`).join(', ')}`
          : x.type === 'webhook' ? ` at ${esc(x.url)} with<pre class="auto-pre">${esc(show(x.would_send))}</pre>` : ` to ${esc(x.would_send?.to)}: “${esc(x.would_send?.subject)}”<pre class="auto-pre">${esc(x.would_send?.text)}</pre>`}</li>`).join('')}</ol>`;
    } catch (err) { out.innerHTML = `<p class="form-notice error">${esc(err.message)}</p>`; }
  });
})();
