// SPDX-License-Identifier: AGPL-3.0-or-later
'use strict';
// Behaviour for the account pages (sign in/up, reset, setup, my account, admin). Forms carry data-action.
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let toastTimer;
function toast(message, error = false) { const el = $('#toast'); if (!el) return; el.textContent = message; el.classList.toggle('is-error', error); el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, 5000); }
async function send(url, method, body) {
  const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || data.message || 'Something went wrong. Please try again.'), { status: res.status, data });
  return data;
}
const values = form => {
  const out = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    if (el.type === 'checkbox' && (el.name === 'groups' || el.name === 'default_groups')) { (out[el.name] ||= []); if (el.checked) out[el.name].push(el.value); }
    else if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; }
    else out[el.name] = el.value.trim ? (el.type === 'password' ? el.value : el.value.trim()) : el.value;
  }
  return out;
};
function showError(form, message) { const n = form.querySelector('.form-notice.error'); if (n) { n.textContent = message; n.hidden = false; } else toast(message, true); }
const MESSAGES = { 401: 'That email and password don’t match an account.', 429: 'Too many attempts. Wait a minute and try again.' };

const actions = {
  async 'sign-in'(v) {
    const q = oauthQuery();
    const r = await send('/api/auth/sign-in/email', 'POST', { email: v.email, password: v.password, ...(q ? { oauth_query: q } : {}) });
    if (r.twoFactorRedirect) { $('#login-form').hidden = true; $('#code-form').hidden = false; $('#code-form [name=code]').focus(); return; }
    location.href = r.url && r.redirect ? r.url : '/';
  },
  async 'two-factor'(v) {
    const code = v.code.replace(/\s/g, '');
    const q = oauthQuery(); // an agent's sign-in (OAuth) continues to its consent page once the code is right
    const r = await send(v.backup ? '/api/auth/two-factor/verify-backup-code' : '/api/auth/two-factor/verify-totp', 'POST', { code, ...(q ? { oauth_query: q } : {}) });
    location.href = r.url && r.redirect ? r.url : '/';
  },
  async 'tfa-enable'(v, form) {
    const r = await send('/api/auth/two-factor/enable', 'POST', { password: v.password });
    form.reset(); form.hidden = true;
    const box = $('#tfa-setup'); box.hidden = false;
    const { renderSVG } = await import('/assets/uqr.mjs');
    const secret = new URL(r.totpURI).searchParams.get('secret');
    box.innerHTML = `<div class="tfa-setup"><div class="tfa-qr" aria-label="QR code for your authenticator app">${renderSVG(r.totpURI)}</div><div>
      <p><b>1.</b> Scan this with your authenticator app, or type in the key <code class="raw tfa-secret">${esc(secret)}</code></p>
      <p><b>2.</b> Save these backup codes. Each works once if you lose your phone.</p><pre class="tfa-codes">${r.backupCodes.map(esc).join('\n')}</pre>
      <form data-action="tfa-verify" class="inline-form"><label>3. The six-digit code it shows<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></label><div class="form-notice error" role="alert" hidden></div><div class="form-actions"><button class="primary" type="submit">Confirm and turn on</button></div></form></div></div>`;
    box.querySelector('[name=code]').focus();
  },
  async 'key-new'(v, form) {
    const r = await send('/api/account/keys', 'POST', { name: v.name, read_only: !!v.read_only, days: v.days ? Number(v.days) : null });
    form.reset();
    const box = $('#key-box'); box.hidden = false;
    box.innerHTML = `<p>Your new key. Copy it now: it won’t be shown again.</p><input readonly id="new-key" value="${esc(r.key)}"><button type="button" class="tool-button" id="copy-key">Copy</button><button type="button" class="subtle" id="done-key">Done</button>`;
    $('#done-key').onclick = () => location.reload();
    $('#copy-key').onclick = async () => { $('#new-key').select(); try { await navigator.clipboard.writeText(r.key); toast('Key copied'); } catch { document.execCommand('copy'); } };
    $('#new-key').select();
  },
  async 'tfa-verify'(v) { await send('/api/auth/two-factor/verify-totp', 'POST', { code: v.code.replace(/\s/g, '') }); toast('Two-step sign-in is on'); setTimeout(() => location.reload(), 900); },
  async 'tfa-disable'(v) { await send('/api/auth/two-factor/disable', 'POST', { password: v.password }); toast('Two-step sign-in is off'); setTimeout(() => location.reload(), 900); },
  async 'sign-up'(v) { await send('/api/auth/sign-up/email', 'POST', { name: v.name, email: v.email, password: v.password }); await send('/api/auth/sign-in/email', 'POST', { email: v.email, password: v.password }); location.href = '/'; },
  async forgot(v, form) { await send('/api/auth/request-password-reset', 'POST', { email: v.email, redirectTo: '/reset' }); form.querySelector('#form-done').hidden = false; },
  async reset(v, form) {
    if (v.password !== v.confirm) throw new Error('The two passwords don’t match.');
    await send('/api/auth/reset-password', 'POST', { newPassword: v.password, token: form.dataset.token });
    location.href = '/login?reset=1';
  },
  async setup(v, form) { await send('/setup', 'POST', { ...v, token: form.dataset.token }); await send('/api/auth/sign-in/email', 'POST', { email: v.email, password: v.password }); location.href = '/'; },
  async profile(v) { await send('/api/auth/update-user', 'POST', { name: v.name }); toast('Saved'); $('#whoami').firstChild.textContent = v.name; },
  async password(v, form) { await send('/api/auth/change-password', 'POST', { currentPassword: v.current, newPassword: v.password, revokeOtherSessions: true }); form.reset(); toast('Password changed. Other devices are signed out.'); },
  async invite(v, form) {
    const r = await send('/api/admin/users', 'POST', v);
    form.reset(); showLink(r, `Invited ${v.name}.`);
  },
  async 'new-group'(v) { const r = await send('/api/admin/groups', 'POST', { label: v.label }); location.href = '/admin/groups/' + r.role; },
  async settings(v) { await send('/api/admin/settings', 'PUT', { signup: v.signup, default_groups: v.default_groups || [], public_forms: !!v.public_forms, google_fonts: !!v.google_fonts }); toast('Settings saved'); },
};
function showLink(r, lead) {
  const box = $('#link-box');
  if (r.emailed) { toast(`${lead} They’ll get an email.`); setTimeout(() => location.reload(), 900); return; }
  box.hidden = false;
  box.innerHTML = '';
  const p = document.createElement('p'); p.textContent = `${lead} Send them this link (it works for 7 days and only once):`;
  const input = document.createElement('input'); input.readOnly = true; input.value = r.link; input.id = 'invite-link';
  const copy = document.createElement('button'); copy.className = 'tool-button'; copy.type = 'button'; copy.textContent = 'Copy';
  copy.onclick = async () => { input.select(); try { await navigator.clipboard.writeText(r.link); toast('Link copied'); } catch { document.execCommand('copy'); } };
  const done = document.createElement('button'); done.className = 'subtle'; done.type = 'button'; done.textContent = 'Done'; done.onclick = () => location.reload();
  box.append(p, input, copy, done); input.select();
}

document.addEventListener('submit', async e => {
  const form = e.target.closest('form[data-action]'); if (!form || form.method === 'dialog') return;
  e.preventDefault();
  const n = form.querySelector('.form-notice.error'); if (n) n.hidden = true;
  const button = form.querySelector('button[type=submit]'); if (button) button.disabled = true;
  try { await actions[form.dataset.action](values(form), form); }
  catch (err) { showError(form, err.data?.code === 'ACCOUNT_PAUSED' ? err.message : MESSAGES[err.status] && form.dataset.action === 'sign-in' ? MESSAGES[err.status] : err.message); }
  finally { if (button) button.disabled = false; }
});

// ---- admin users table ----
let dialogUser = null;
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-click]'); if (!b) return;
  const row = b.closest('[data-user]'), id = row?.dataset.user, name = row?.querySelector('b')?.textContent;
  b.closest('details')?.removeAttribute('open');
  try {
    switch (b.dataset.click) {
      case 'link': showLink(await send(`/api/admin/users/${id}/link`, 'POST', {}), `Link for ${name} is ready.`); window.scrollTo({ top: 0, behavior: 'smooth' }); break;
      case 'role': await send(`/api/admin/users/${id}/role`, 'PUT', { role: b.dataset.role }); location.reload(); break;
      case 'disable': if (!confirm(`Disable ${name}? They are signed out at once and can’t sign in until enabled.`)) return; await send(`/api/admin/users/${id}/disable`, 'POST', {}); location.reload(); break;
      case 'enable': await send(`/api/admin/users/${id}/enable`, 'POST', {}); location.reload(); break;
      case 'remove': if (!confirm(`Delete ${name}’s account? Their sign-in and database role are removed. Records they edited stay as they are.`)) return; await send(`/api/admin/users/${id}`, 'DELETE'); location.reload(); break;
      case 'groups': {
        dialogUser = id; const current = new Set(JSON.parse(b.dataset.groups));
        for (const box of $('#groups-dialog').querySelectorAll('input[name=groups]')) box.checked = current.has(box.value);
        $('#groups-dialog').showModal(); break;
      }
      case 'disconnect-agent': if (!confirm('Disconnect this agent? It stops working at once.')) return; await send(`/api/account/agents/${encodeURIComponent(b.dataset.client)}`, 'DELETE'); location.reload(); break;
      case 'add-demo': b.disabled = true; b.textContent = 'Building…'; { const r = await send('/api/demo', 'POST', {}); location.href = '/#/' + encodeURIComponent(r.schema); } break;
      case 'key-delete': if (!confirm('Delete this key? Anything using it stops working at once.')) return; await send(`/api/account/keys/${encodeURIComponent(b.dataset.key)}`, 'DELETE'); location.reload(); break;
      case 'tfa-reset': if (!confirm(`Turn off two-step sign-in for ${name}? Do this only if they lost their phone and backup codes; they can turn it on again.`)) return; await send(`/api/admin/users/${id}/two-factor/reset`, 'POST', {}); location.reload(); break;
      case 'tfa-codes': {
        const pw = document.querySelector('[data-action=tfa-disable] [name=password]');
        if (!pw.value) { pw.focus(); toast('Enter your password first', true); return; }
        const r = await send('/api/auth/two-factor/generate-backup-codes', 'POST', { password: pw.value }); pw.value = '';
        const box = $('#tfa-setup'); box.hidden = false;
        box.innerHTML = `<p>New backup codes. The old ones no longer work. Each works once.</p><pre class="tfa-codes">${r.backupCodes.map(esc).join('\n')}</pre>`;
        break;
      }
      case 'revoke-others': await send('/api/auth/revoke-other-sessions', 'POST', {}); location.reload(); break;
      case 'delete-group': if (!confirm('Delete this group? Members lose the access it gave them. No data is touched.')) return; await send(`/api/admin/groups/${b.dataset.group}`, 'DELETE'); location.href = '/admin/groups'; break;
    }
  } catch (err) { toast(err.message, true); }
});
// ---- admin workspaces: members, rename, delete ----
let dialogWorkspace = null, dialogKind = 'members';
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-click^="ws-"]'); if (!b) return;
  const row = b.closest('[data-workspace]'), schema = row.dataset.workspace, label = row.dataset.label;
  b.closest('details')?.removeAttribute('open');
  try {
    if (b.dataset.click === 'ws-members' || b.dataset.click === 'ws-builders') {
      const builders = b.dataset.click === 'ws-builders';
      dialogWorkspace = schema; dialogKind = builders ? 'builders' : 'members'; const current = new Set(JSON.parse(builders ? row.dataset.builders : row.dataset.members));
      $('#members-title').textContent = `${builders ? 'Builders' : 'Members'} of ${label}`; $('#members-note').hidden = !builders; $('#members-save').textContent = builders ? 'Save builders' : 'Save members';
      for (const box of $('#members-dialog').querySelectorAll('input[name=users]')) box.checked = current.has(box.value);
      $('#members-dialog').showModal();
    } else if (b.dataset.click === 'ws-rename') {
      const name = prompt('Rename this workspace (its tables and data are not touched):', label); if (!name || name === label) return;
      await send(`/api/admin/workspaces/${encodeURIComponent(schema)}`, 'PATCH', { label: name }); location.reload();
    } else if (b.dataset.click === 'ws-delete') {
      const typed = prompt(`Delete “${label}” with every table and record in it? This cannot be undone.\nType the workspace’s name to confirm:`); if (typed === null) return;
      await send(`/api/workspaces/${encodeURIComponent(schema)}`, 'DELETE', { confirm: typed }); location.reload();
    }
  } catch (err) { toast(err.message, true); }
});
$('#members-dialog')?.addEventListener('close', async () => {
  const d = $('#members-dialog'); if (d.returnValue !== 'save' || !dialogWorkspace) return;
  const users = [...d.querySelectorAll('input[name=users]:checked')].map(x => x.value);
  try { await send(`/api/admin/workspaces/${encodeURIComponent(dialogWorkspace)}/${dialogKind}`, 'PUT', { users }); location.reload(); } catch (err) { toast(err.message, true); }
});
$('#groups-dialog')?.addEventListener('close', async () => {
  const d = $('#groups-dialog'); if (d.returnValue !== 'save' || !dialogUser) return;
  const groups = [...d.querySelectorAll('input[name=groups]:checked')].map(x => x.value);
  try { await send(`/api/admin/users/${dialogUser}/groups`, 'PUT', { groups }); location.reload(); } catch (err) { toast(err.message, true); }
});

// ---- group access matrix: each change is one GRANT/REVOKE, saved at once ----
document.addEventListener('change', async e => {
  const sel = e.target.closest('select[data-table], select[data-schema-level]'); if (!sel) return;
  const group = sel.closest('[data-group]').dataset.group;
  const targets = sel.dataset.schemaLevel ? [...document.querySelectorAll(`select[data-schema="${CSS.escape(sel.dataset.schemaLevel)}"]`)] : [sel];
  if (sel.dataset.schemaLevel && !sel.value) return;
  try {
    for (const t of targets) {
      await send(`/api/admin/groups/${group}/access`, 'PUT', { schema: t.dataset.schema, table: t.dataset.table, level: sel.value }); t.value = sel.value;
      const btn = t.closest('tr')?.querySelector('[data-limits]'); if (btn) btn.hidden = sel.value === 'none';
      if (sel.value === 'none') t.closest('tr')?.nextElementSibling?.matches('.limits-row') && t.closest('tr').nextElementSibling.remove();
    }
    if (sel.dataset.schemaLevel) sel.value = '';
    toast('Access saved');
  } catch (err) { toast(err.message, true); }
});

// ---- field and row limits for one table: opens under its row, saved as one change ----
const RULE_LABELS = { is: 'is', is_not: 'is not', is_me: 'is the person signed in', empty: 'is empty', not_empty: 'is not empty' };
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-limits]'); if (!b) return;
  const tr = b.closest('tr'), open = tr.nextElementSibling?.matches('.limits-row');
  if (open) { tr.nextElementSibling.remove(); return; }
  const group = b.closest('[data-group]').dataset.group, { schema, table } = b.dataset;
  try {
    const d = await (await fetch(`/api/admin/groups/${group}/limits?schema=${encodeURIComponent(schema)}&table=${encodeURIComponent(table)}`)).json();
    if (d.error) throw new Error(d.error);
    const hid = new Set(d.hidden), ro = new Set(d.readonly), r = d.rowRule || {};
    const state = c => hid.has(c.name) ? 'hidden' : ro.has(c.name) ? 'readonly' : 'normal';
    const row = document.createElement('tr'); row.className = 'limits-row';
    row.innerHTML = `<td colspan="3"><form class="limits" data-schema="${esc(schema)}" data-table="${esc(table)}">
      <h3>Fields</h3><p class="panel-note">Hidden fields are not readable at all (PostgreSQL refuses them). Read-only fields can be seen but not changed. Fields added later start hidden for a group with limits.</p>
      <div class="limit-fields">${d.columns.map(c => `<label><span>${esc(c.label)}${c.pk ? ' <small>(key)</small>' : ''}</span><select name="f:${esc(c.name)}"${c.pk ? ' disabled' : ''}>
        <option value="normal"${state(c) === 'normal' ? ' selected' : ''}>As the table level</option><option value="readonly"${state(c) === 'readonly' ? ' selected' : ''}>Read-only</option>${c.pk ? '' : `<option value="hidden"${state(c) === 'hidden' ? ' selected' : ''}>Hidden</option>`}</select></label>`).join('')}</div>
      <h3>Rows</h3><div class="limit-rule"><label class="check"><input type="radio" name="rows" value="all"${r.column ? '' : ' checked'}> All rows</label>
      <label class="check"><input type="radio" name="rows" value="rule"${r.column ? ' checked' : ''}> Only rows where</label>
      <select name="rule_column">${d.columns.map(c => `<option value="${esc(c.name)}"${c.name === r.column ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</select>
      <select name="rule_op">${d.ops.map(o => `<option value="${o}"${o === r.op ? ' selected' : ''}>${RULE_LABELS[o]}</option>`).join('')}</select>
      <input name="rule_value" value="${esc(r.value ?? '')}" placeholder="value" aria-label="Rule value"></div>
      <p class="panel-note">Rows outside the rule are invisible to this group, and its people cannot add or change rows so they fall outside it. Someone in two groups sees what either allows.</p>
      <div class="form-actions"><button type="submit" class="primary">Save limits</button></div></form></td>`;
    tr.after(row);
  } catch (err) { toast(err.message, true); }
});
document.addEventListener('submit', async e => {
  const f = e.target.closest('form.limits'); if (!f) return;
  e.preventDefault(); e.stopImmediatePropagation();
  const group = f.closest('[data-group]').dataset.group, fd = new FormData(f);
  const hidden = [], readonly = [];
  for (const [k, v] of fd) if (k.startsWith('f:')) (v === 'hidden' ? hidden : v === 'readonly' ? readonly : []).push(k.slice(2));
  const rowRule = fd.get('rows') === 'rule' ? { column: fd.get('rule_column'), op: fd.get('rule_op'), value: fd.get('rule_value') } : null;
  const sel = document.querySelector(`select[data-schema="${CSS.escape(f.dataset.schema)}"][data-table="${CSS.escape(f.dataset.table)}"]`);
  try {
    await send(`/api/admin/groups/${group}/access`, 'PUT', { schema: f.dataset.schema, table: f.dataset.table, level: sel.value, limits: { hidden, readonly, rowRule } });
    const btn = f.closest('tr').previousElementSibling.querySelector('[data-limits]');
    btn.textContent = [hidden.length + readonly.length ? `${hidden.length + readonly.length} field limit${hidden.length + readonly.length > 1 ? 's' : ''}` : '', rowRule ? 'some rows' : ''].filter(Boolean).join(' · ') || 'All fields, all rows';
    f.closest('tr').remove();
    toast('Limits saved');
  } catch (err) { toast(err.message, true); }
}, true);

$('#sign-out')?.addEventListener('click', async () => { await fetch('/api/auth/sign-out', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {}); location.href = '/login'; });
if (location.pathname === '/login' && new URLSearchParams(location.search).has('reset')) toast('Password saved. Sign in with it now.');
// Appearance and preferences: every choice is saved at once to the person's own settings, and the server answers
// with the look to draw (attributes and CSS variables for <html>), so the page changes as you choose.
function applyLook(look) {
  if (!look) return;
  const h = document.documentElement;
  look.theme ? h.dataset.theme = look.theme : h.removeAttribute('data-theme');
  h.toggleAttribute('data-dark', !!look.dark);
  look.density ? h.dataset.density = look.density : h.removeAttribute('data-density');
  h.style.cssText = look.style || '';
  // The person's fonts come in one stylesheet from Google Fonts (or none, when the installation has that off).
  let link = document.getElementById('font-css');
  if (look.fontCss) { if (!link) { link = document.createElement('link'); link.rel = 'stylesheet'; link.id = 'font-css'; document.head.append(link); } if (link.getAttribute('href') !== look.fontCss) link.href = look.fontCss; }
  else link?.remove();
}
async function saveSettings(changes, said) {
  try { const r = await send('/api/me/settings', 'PUT', changes); applyLook(r._look); if (said) toast(said); return r; } catch (err) { toast(err.message, true); }
}
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-theme-pick]'); if (!b) return;
  document.querySelectorAll('.theme-option').forEach(x => x.setAttribute('aria-pressed', x === b));
  await saveSettings({ theme: b.dataset.themePick }, `Theme: ${b.querySelector('b').textContent}`);
});
// Your own colours: the three pickers save together and switch the theme to them.
let colourTimer;
document.addEventListener('input', e => {
  if (!e.target.matches('[data-colour]')) return;
  clearTimeout(colourTimer);
  colourTimer = setTimeout(async () => {
    const box = e.target.closest('[data-custom]'), changes = { theme: 'custom' };
    for (const i of box.querySelectorAll('[data-colour]')) changes[i.dataset.colour] = i.value;
    document.querySelectorAll('.theme-option').forEach(x => x.setAttribute('aria-pressed', x === box));
    await saveSettings(changes);
  }, 150);
});
// Surprise me: a random, contrast-checked palette each press; Back returns to the colours before the last press.
const paletteHistory = [];
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-click^="palette-"]'); if (!b) return;
  const box = b.closest('[data-custom]'), inputs = [...box.querySelectorAll('[data-colour]')];
  let next;
  if (b.dataset.click === 'palette-random') {
    paletteHistory.push(Object.fromEntries(inputs.map(i => [i.dataset.colour, i.value])));
    next = await send('/api/me/palette', 'GET').catch(err => { toast(err.message, true); });
  } else next = paletteHistory.pop();
  if (!next) return;
  for (const i of inputs) i.value = next[i.dataset.colour];
  box.querySelector('[data-click=palette-back]').hidden = !paletteHistory.length;
  document.querySelectorAll('.theme-option').forEach(x => x.setAttribute('aria-pressed', x === box));
  await saveSettings({ theme: 'custom', ...next });
});
document.addEventListener('click', async e => {
  const box = e.target.closest('[data-custom]'); if (!box || e.target.matches('[data-colour]') || e.target.closest('[data-click]') || box.getAttribute('aria-pressed') === 'true') return;
  const changes = { theme: 'custom' }; for (const i of box.querySelectorAll('[data-colour]')) changes[i.dataset.colour] = i.value;
  document.querySelectorAll('.theme-option').forEach(x => x.setAttribute('aria-pressed', x === box));
  await saveSettings(changes, 'Theme: your own colours');
});
document.addEventListener('change', async e => {
  const s = e.target.closest('select[data-pref]'); if (!s) return;
  await saveSettings({ [s.dataset.pref]: s.value }, 'Saved');
});
// History switches on Settings: one workspace at a time, saved at once.
document.addEventListener('change', async e => {
  const box = e.target.closest('[data-history]'); if (!box) return;
  box.disabled = true;
  try { await send('/api/admin/history', 'PUT', { schema: box.dataset.history, on: box.checked }); toast(box.checked ? 'History is on for this workspace' : 'History is off for this workspace'); }
  catch (err) { box.checked = !box.checked; toast(err.message, true); }
  finally { box.disabled = false; }
});
// OAuth for agents: sign-in continues an authorization when the page carries a signed oauth query; consent posts it.
document.addEventListener('change', e => { if (e.target.name === 'agent-mode') { const g = document.querySelector('.consent-groups'); if (g) g.hidden = e.target.value !== 'own'; } });
const oauthQuery = () => { const q = location.search.slice(1); return /(^|&)sig=/.test(q) ? q : undefined; };
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-consent]'); if (!b) return;
  try {
    const allow = b.dataset.consent === 'allow';
    const mode = document.querySelector('[name=agent-mode]:checked')?.value || 'me', groups = [...document.querySelectorAll('[name=agent-group]:checked')].map(x => x.value);
    if (allow) await send('/api/agent-access', 'POST', { oauth_query: oauthQuery(), mode, groups }); // what it may do, recorded before it is let in
    const r = await send('/api/auth/oauth2/consent', 'POST', { accept: allow, oauth_query: oauthQuery() }); if (r.url) location.href = r.url;
  }
  catch (err) { showError(document.querySelector('main'), err.message); }
});
// ---- automations list (the editor is public/automations.js) ----
document.addEventListener('change', async e => {
  const box = e.target.closest('[data-auto-toggle]'); if (!box) return;
  try { await send(`/api/admin/automations/${box.closest('[data-auto]').dataset.auto}`, 'PATCH', { enabled: box.checked }); toast(box.checked ? 'Automation on' : 'Automation off'); box.closest('[data-auto]').classList.toggle('is-off', !box.checked); }
  catch (err) { box.checked = !box.checked; toast(err.message, true); }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-click="auto-run"], [data-click="auto-delete"]'); if (!b) return;
  const card = b.closest('[data-auto]'), aid = card.dataset.auto;
  try {
    if (b.dataset.click === 'auto-run') { await send(`/api/admin/automations/${aid}/run`, 'POST', {}); toast('Queued. Reload in a moment to see the run.'); }
    else { if (!confirm('Delete this automation and its run history?')) return; await send(`/api/admin/automations/${aid}`, 'DELETE'); card.remove(); toast('Automation deleted'); }
  } catch (err) { toast(err.message, true); }
});
// ---- CSV import ----
let importUpload = null;
actions['import-upload'] = async (_v, form) => {
  const fd = new FormData(form);
  const res = await fetch('/api/import/csv', { method: 'POST', body: fd });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not read that file.');
  importUpload = data;
  const step = $('#import-step2'), types = JSON.parse(step.dataset.types);
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  $('#import-label').value = data.filename.replace(/\.csv$/i, '').replace(/[_-]+/g, ' ');
  $('#import-table').innerHTML = `<thead><tr><th>Import</th><th>Field name</th><th>Type</th><th>Examples</th></tr></thead><tbody>${data.columns.map(c => `<tr data-index="${c.index}"><td><input type="checkbox" checked data-include></td><td><input value="${esc(c.header)}" data-label></td><td><select data-type>${types.map(t => `<option value="${t.type}"${t.type === c.type ? ' selected' : ''}>${esc(t.label)}</option>`).join('')}</select></td><td class="import-samples">${c.sample.map(s => `<span class="link-chip">${esc(String(s).slice(0, 30))}</span>`).join(' ')}</td></tr>`).join('')}</tbody>`;
  $('#import-summary').textContent = `${data.rows.toLocaleString()} rows, ${data.columns.length} columns from ${data.filename}.`;
  importDraw = () => drawImportTable(data, types, esc); $('#import-mode').value = 'new'; await importModeChanged();
  step.hidden = false; step.scrollIntoView({ behavior: 'smooth' });
};
// "Into a table that exists": the same file, with each column matched to one of the table's fields.
let importDraw = null, importCatalog = null;
function drawImportTable(data, types, esc) {
  const into = $('#import-mode').value === 'into', t = into && importCatalog?.tables[$('#import-into').value];
  if (!into) { $('#import-table').innerHTML = `<thead><tr><th>Import</th><th>Field name</th><th>Type</th><th>Examples</th></tr></thead><tbody>${data.columns.map(c => `<tr data-index="${c.index}"><td><input type="checkbox" checked data-include></td><td><input value="${esc(c.header)}" data-label></td><td><select data-type>${types.map(x => `<option value="${x.type}"${x.type === c.type ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select></td><td class="import-samples">${c.sample.map(x => `<span class="link-chip">${esc(String(x).slice(0, 40))}</span>`).join(' ')}</td></tr>`).join('')}</tbody>`; return; }
  const fields = (t?.columns || []).filter(f => f.editable || f.kind === 'fk'), same = (a, b) => a.trim().toLowerCase().replace(/[\s_-]+/g, ' ') === b.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  $('#import-table').innerHTML = `<thead><tr><th>Column in the file</th><th>Goes to field</th><th>Examples</th></tr></thead><tbody>${data.columns.map(c => { const guess = fields.find(f => same(f.label, c.header) || same(f.name, c.header));
    return `<tr data-index="${c.index}"><td><b>${esc(c.header)}</b></td><td><select data-field><option value="">(leave out)</option>${fields.map(f => `<option value="${esc(f.name)}"${f === guess ? ' selected' : ''}>${esc(f.label)}</option>`).join('')}</select></td><td class="import-samples">${c.sample.map(x => `<span class="link-chip">${esc(String(x).slice(0, 40))}</span>`).join(' ')}</td></tr>`; }).join('')}</tbody>`;
  const keep = $('#import-match').value;
  $('#import-match').innerHTML = '<option value="">(nothing: add every row)</option>' + fields.map(f => `<option value="${esc(f.name)}">${esc(f.label)}</option>`).join('');
  if ([...$('#import-match').options].some(o => o.value === keep)) $('#import-match').value = keep;
}
async function importModeChanged() {
  const into = $('#import-mode').value === 'into';
  for (const el of document.querySelectorAll('[data-import]')) el.hidden = (el.dataset.import === 'into') !== into;
  if (into && !importCatalog) {
    importCatalog = await send('/api/catalog?fresh=1', 'GET');
    $('#import-into').innerHTML = importCatalog.workspaces.flatMap(w => w.tables.map(k => importCatalog.tables[k]).filter(t => t.canInsert).map(t => `<option value="${esc(t.key)}">${esc(w.label)} › ${esc(t.label)}</option>`)).join('') || '<option value="">(no table you can add records to)</option>';
  }
  $('#import-go').textContent = into ? 'Import into this table' : 'Import';
  importDraw?.();
}
document.addEventListener('change', e => { if (e.target.id === 'import-mode') importModeChanged().catch(err => toast(err.message, true)); else if (e.target.id === 'import-into') importDraw?.(); });
document.addEventListener('click', async e => {
  if (!e.target.closest('#import-go') || !importUpload || $('#import-mode').value !== 'into') return;
  e.stopImmediatePropagation();
  const btn = e.target.closest('#import-go'); btn.disabled = true; $('#import-error').hidden = true;
  const map = [...document.querySelectorAll('#import-table tbody tr')].map(tr => ({ index: Number(tr.dataset.index), field: tr.querySelector('[data-field]').value })).filter(m => m.field);
  try {
    const r = await send(`/api/import/csv/${importUpload.token}`, 'POST', { into: $('#import-into').value, map, match: $('#import-match').value });
    toast(`Added ${r.created.toLocaleString()} and updated ${r.updated.toLocaleString()} records`);
    setTimeout(() => { location.href = '/#/' + r.key.replace('.', '/'); }, 700);
  } catch (err) { $('#import-error').textContent = err.message; $('#import-error').hidden = false; btn.disabled = false; }
});
document.addEventListener('click', async e => {
  if (!e.target.closest('#import-go') || !importUpload) return;
  const btn = e.target.closest('#import-go'); btn.disabled = true; $('#import-error').hidden = true;
  const columns = [...document.querySelectorAll('#import-table tbody tr')].map(tr => ({ index: Number(tr.dataset.index), label: tr.querySelector('[data-label]').value, type: tr.querySelector('[data-type]').value, include: tr.querySelector('[data-include]').checked }));
  try {
    const r = await send(`/api/import/csv/${importUpload.token}`, 'POST', { schema: $('#import-schema').value, label: $('#import-label').value, columns });
    toast(`Imported ${r.rows.toLocaleString()} records`);
    location.href = '/#/' + r.key.replace('.', '/');
  } catch (err) { $('#import-error').textContent = err.message; $('#import-error').hidden = false; btn.disabled = false; }
});
// ---- imports from Airtable / Baserow / NocoDB: saved connections, or a one-off with a pasted token ----
async function runImportJob(body, box) {
  const { job } = await send('/api/import/source', 'POST', body);
  box.hidden = false; box.className = 'form-notice'; box.textContent = 'Starting…';
  for (;;) {
    await new Promise(r => setTimeout(r, 1200));
    const s = await send(`/api/import/jobs/${job}`, 'GET');
    if (s.state === 'running') { box.textContent = s.step + '…'; continue; }
    if (s.state === 'failed') { box.className = 'form-notice error'; box.textContent = s.error; return; }
    box.className = 'form-notice success'; box.textContent = `Imported ${s.result.workspaces > 1 ? s.result.workspaces + ' workspaces, ' : ''}${s.result.tables} tables and ${s.result.records.toLocaleString()} records.`;
    setTimeout(() => { location.href = '/#/' + encodeURIComponent(s.result.schema); }, 900); return;
  }
}
const srcForm = document.querySelector('form[data-action="import-source"]');
if (srcForm) {
  const help = { baserow: 'Baserow: Settings → Database tokens → a token with read access. Every table, field, select colour and link comes over; attachments are downloaded.',
    airtable: 'Airtable: Builder hub → Personal access tokens → scopes data.records:read and schema.bases:read, and access to the bases you want (or all of them). Leave the base id empty to choose from a list when you import. Attachments are downloaded (Airtable’s links expire).',
    nocodb: 'NocoDB: Team & settings → Tokens. The token sees every base you can. Leave the base id empty to choose from a list when you import; the base id (it starts with “p”) only sets which one is ticked to begin with.' };
  const sync = () => { const k = srcForm.elements.kind.value; srcForm.querySelectorAll('[data-src]').forEach(x => x.hidden = !x.dataset.src.split(' ').includes(k)); $('#source-help').textContent = help[k]; };
  srcForm.elements.kind.addEventListener('change', sync); sync();
  srcForm.addEventListener('click', e => { const b = e.target.closest('button[name=mode]'); if (b) srcForm.dataset.mode = b.value; });
  actions['import-source'] = async (v, form) => {
    if (form.dataset.mode === 'save') { await send('/api/import/connections', 'POST', v); toast('Connection saved. Test it, or import from it.'); setTimeout(() => location.reload(), 700); return; }
    await runImportJob(v, $('#source-progress'));
  };
}
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-click^="conn-"]'); if (!b) return;
  const row = b.closest('[data-connection]'), id = row.dataset.connection, name = row.querySelector('b').textContent, out = $('#conn-result');
  b.closest('details')?.removeAttribute('open');
  try {
    const tablesOf = x => x.tables ? `${x.tables.length} table${x.tables.length === 1 ? '' : 's'}` : 'tables not readable';
    if (b.dataset.click === 'conn-test') {
      b.disabled = true; out.hidden = false; out.className = 'form-notice'; out.textContent = `Asking ${name} what it can see…`;
      const r = await send(`/api/import/connections/${id}/bases`, 'POST', {}).finally(() => { b.disabled = false; });
      out.className = 'form-notice success';
      out.textContent = r.bases.length ? `${name} works. Its token can see ${r.bases.length} ${r.word}${r.bases.length === 1 ? '' : 's'}: ${r.bases.map(x => `${x.name} (${tablesOf(x)})`).join('; ')}. Nothing was imported.`
        : `${name} answered, but its token can’t see any ${r.word}s. Check what the token was given access to.`;
    } else if (b.dataset.click === 'conn-import') {
      out.hidden = false; out.className = 'form-notice'; out.textContent = `Asking ${name} what it can see…`;
      const r = await send(`/api/import/connections/${id}/bases`, 'POST', {});
      out.hidden = true;
      if (!r.bases.length) throw new Error(`The token for ${name} can’t see any ${r.word}s. Check what it was given access to.`);
      const d = $('#bases-dialog');
      $('#bases-title').textContent = `Import from ${name}`;
      $('#bases-note').textContent = `Tick the ${r.word}s to bring over. Each becomes its own workspace, named after it. Records, links and attachments are copied; nothing changes in ${name}.`;
      $('#bases-list').innerHTML = r.bases.map(x => `<label class="check"><input type="checkbox" name="bases" value="${esc(x.id)}" data-name="${esc(x.name)}"${r.bases.length === 1 || String(x.id) === String(r.saved) ? ' checked' : ''}>${esc(x.name)} <small>${esc(tablesOf(x))}${x.tables?.length ? ': ' + esc(x.tables.slice(0, 6).join(', ')) + (x.tables.length > 6 ? '…' : '') : ''}</small></label>`).join('');
      d.onclose = async () => {
        if (d.returnValue !== 'save') return;
        const bases = [...d.querySelectorAll('input[name=bases]:checked')].map(i => ({ id: i.value, name: i.dataset.name }));
        if (!bases.length) { toast('Nothing was ticked, so nothing was imported.', true); return; }
        out.hidden = false;
        try { await runImportJob({ connection: Number(id), bases }, out); } catch (err) { out.className = 'form-notice error'; out.textContent = err.message; }
      };
      d.showModal();
    } else if (b.dataset.click === 'conn-base') {
      const baserow = row.dataset.kind === 'baserow';
      const v = prompt(baserow ? `Database id for ${name} (a number; leave empty for every database the token can read):` : `Base id for ${name} (you can paste the base’s whole address):`, row.dataset.base);
      if (v === null) return;
      await send(`/api/import/connections/${id}`, 'PATCH', baserow ? { databaseId: v.trim() } : { baseId: v.trim() });
      toast('Connection updated'); setTimeout(() => location.reload(), 600);
    } else if (b.dataset.click === 'conn-token') {
      if (row.nextElementSibling?.matches('.conn-token-row')) return;
      const tr = document.createElement('tr'); tr.className = 'conn-token-row';
      tr.innerHTML = '<td colspan="4"><form class="inline-form" data-conn-token><label class="grow">New token for this connection<input type="password" name="token" autocomplete="off" required></label><div class="form-actions"><button class="primary" type="submit">Save token</button></div></form></td>';
      row.after(tr); tr.querySelector('input').focus();
      tr.querySelector('form').onsubmit = async ev => { ev.preventDefault(); try { await send(`/api/import/connections/${id}`, 'PATCH', { token: ev.target.token.value }); toast('Token replaced'); setTimeout(() => location.reload(), 600); } catch (err) { toast(err.message, true); } };
    } else if (b.dataset.click === 'conn-delete') {
      if (!confirm(`Delete the connection “${name}”? Its saved token is erased. Workspaces already imported stay.`)) return;
      await send(`/api/import/connections/${id}`, 'DELETE'); location.reload();
    }
  } catch (err) { out.hidden = false; out.className = 'form-notice error'; out.textContent = err.message; }
});

// History: bring back a deleted record (as yourself, so you need to be able to add records to that table).
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-click="restore-record"]'); if (!b) return;
  if (!confirm('Bring this record back as it was when it was deleted?')) return;
  try {
    const r = await send(`/api/history/${b.dataset.change}/restore`, 'POST');
    b.replaceWith(Object.assign(document.createElement('a'), { className: 'tool-button', href: `/#/${r.table.replace('.', '/')}?record=${encodeURIComponent(r.id)}`, textContent: 'Restored: open it →' }));
    toast(`Restored to ${r.label}${r.links ? ` with ${r.links} link${r.links === 1 ? '' : 's'}` : ''}.`);
  } catch (err) { toast(err.message, true); }
});

// ---- My account → Webhooks ----
(async () => {
  const panel = document.getElementById('webhooks-panel'); if (!panel) return;
  const list = document.getElementById('webhooks-list'), form = document.getElementById('webhook-new');
  const draw = async () => {
    const { webhooks } = await send('/api/webhooks', 'GET');
    list.innerHTML = webhooks.length ? `<table class="admin-table"><thead><tr><th>Table</th><th>When</th><th>Sends to</th><th>Last delivery</th><th></th></tr></thead><tbody>${webhooks.map(w => `<tr data-webhook="${w.id}"><td><b>${esc(w.table)}</b></td><td>${esc(w.events.join(', '))}</td><td><code class="raw">${esc(w.url)}</code></td>
<td>${w.enabled ? '' : '<span class="opt c-red">Off</span> '}${w.last_delivery ? `${/^2/.test(w.last_delivery.status) ? '<span class="opt c-green">OK</span>' : `<span class="opt c-red">${esc(w.last_delivery.status)}</span>`} <small>${esc(new Date(w.last_delivery.at).toLocaleString())}</small>` : 'Nothing sent yet'}</td>
<td class="row-actions"><button class="tool-button" data-webhook-do="test">Send a test</button><button class="tool-button" data-webhook-do="${w.enabled ? 'off' : 'on'}">${w.enabled ? 'Switch off' : 'Switch on'}</button><button class="tool-button danger-text" data-webhook-do="delete">Delete</button></td></tr>`).join('')}</tbody></table>` : '';
  };
  try {
    const cat = await send('/api/catalog', 'GET');
    form.elements.table.innerHTML = cat.workspaces.flatMap(w => w.tables.map(k => `<option value="${esc(k)}">${esc(w.label)} › ${esc(cat.tables[k].label)}</option>`)).join('');
    await draw();
  } catch (err) { list.innerHTML = `<p class="panel-note">${esc(err.message)}</p>`; }
  form.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const w = await send('/api/webhooks', 'POST', { table: form.elements.table.value, events: form.elements.events.value.split(','), url: form.elements.url.value.trim() });
      const box = document.getElementById('webhook-box'); box.hidden = false;
      box.innerHTML = `<b>Its signing secret, shown this once:</b><input readonly value="${esc(w.secret)}" aria-label="Signing secret" id="webhook-secret"><p class="panel-note">The receiver can check each call: the header X-Tabella-Signature is “sha256=” and the HMAC-SHA256 of the body with this secret.</p>`;
      form.elements.url.value = ''; await draw(); toast('Webhook added');
    } catch (err) { toast(err.message, true); }
  });
  list.addEventListener('click', async e => {
    const b = e.target.closest('[data-webhook-do]'); if (!b) return;
    const id = b.closest('[data-webhook]').dataset.webhook, what = b.dataset.webhookDo;
    try {
      if (what === 'test') { const r = await send(`/api/webhooks/${id}/test`, 'POST', {}); toast(r.ok ? 'Test delivered' : 'The test wasn’t delivered. Check the address, and that it answers with a success.', !r.ok); }
      else if (what === 'delete') { if (!confirm('Delete this webhook?')) return; await send(`/api/webhooks/${id}`, 'DELETE'); toast('Webhook deleted'); }
      else await send(`/api/webhooks/${id}`, 'PATCH', { enabled: what === 'on' });
      await draw();
    } catch (err) { toast(err.message, true); }
  });
})();

// ---- Admin → Settings → Mailbox ----
(async () => {
  const form = document.getElementById('mailbox-form'); if (!form) return;
  const status = document.getElementById('mailbox-status'), f = form.elements;
  const say = (text, kind = '') => { status.hidden = !text; status.className = 'form-notice' + (kind ? ' ' + kind : ''); status.textContent = text; };
  const fill = m => {
    for (const k of ['address', 'name', 'smtpHost', 'smtpPort', 'imapHost', 'imapPort', 'tlsName', 'authServer']) f[k].value = m?.[k] ?? '';
    f.enabled.checked = m ? m.enabled : true; { const h = String(m?.formHours ?? 24); if (![...f.formHours.options].some(o => o.value === h)) f.formHours.add(new Option(`${h} hours`, h)); f.formHours.value = h; } f.password.value = ''; f.password.placeholder = m?.hasPassword ? 'saved (type a new one to change it)' : 'app password'; f.password.required = !m;
    for (const b of form.querySelectorAll('[data-mailbox]')) b.disabled = !m;
    if (m?.lastResult) say(`${m.lastResult}${m.checkedAt ? ' · ' + new Date(m.checkedAt).toLocaleString() : ''}`);
  };
  // Fastmail, Gmail and the like: fill in the server names from the address when they are still empty.
  f.address.addEventListener('change', () => {
    const host = f.address.value.split('@')[1] || '', known = { 'fastmail.com': ['smtp.fastmail.com', 'imap.fastmail.com'], 'gmail.com': ['smtp.gmail.com', 'imap.gmail.com'], 'icloud.com': ['smtp.mail.me.com', 'imap.mail.me.com'], 'outlook.com': ['smtp-mail.outlook.com', 'outlook.office365.com'] }[host.toLowerCase()];
    if (known && !f.smtpHost.value && !f.imapHost.value) { f.smtpHost.value = known[0]; f.imapHost.value = known[1]; }
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    try { const r = await send('/api/admin/mailbox', 'PUT', { address: f.address.value, name: f.name.value, password: f.password.value, smtpHost: f.smtpHost.value, smtpPort: f.smtpPort.value, imapHost: f.imapHost.value, imapPort: f.imapPort.value, tlsName: f.tlsName.value, authServer: f.authServer.value, enabled: f.enabled.checked, formHours: Number(f.formHours.value) }); fill(r.mailbox); say('Saved. Use “Test sign-in” to check the password and server names.', 'success'); toast('Mailbox saved'); }
    catch (err) { say(err.message, 'error'); }
  });
  form.addEventListener('click', async e => {
    const b = e.target.closest('[data-mailbox]'); if (!b) return;
    b.disabled = true;
    try {
      if (b.dataset.mailbox === 'test') { say('Signing in to both servers…'); const r = await send('/api/admin/mailbox/test', 'POST', {}); const ok = r.smtp === 'ok' && r.imap === 'ok'; say(ok ? 'Both servers accepted the sign-in. Tabella can send and read mail.' : `Sending (SMTP): ${r.smtp}. Reading (IMAP): ${r.imap}.`, ok ? 'success' : 'error'); }
      else if (b.dataset.mailbox === 'check') { say('Reading the inbox…'); const r = await send('/api/admin/mailbox/check', 'POST', {}); say(r.read ? `Read ${r.read} new message${r.read === 1 ? '' : 's'}.` : 'No new mail.', 'success'); }
      else if (confirm('Remove the mailbox? Emailed forms stop working until one is set up again.')) { await send('/api/admin/mailbox', 'DELETE'); fill(null); say('Removed.'); }
    } catch (err) { say(err.message, 'error'); } finally { b.disabled = false; }
  });
  // Listeners first, then what is saved: a click can't arrive before the form is ready for it.
  try { const r = await send('/api/admin/mailbox', 'GET'); fill(r.mailbox); document.getElementById('mail-ingest-url').value = r.ingest.url; document.getElementById('mail-ingest-key').value = r.ingest.key; } catch (err) { say(err.message, 'error'); }
})();

// ---- Admin → Settings → AI ----
(async () => {
  const form = document.getElementById('ai-form'); if (!form) return;
  const status = document.getElementById('ai-status'), f = form.elements;
  const say = (text, kind = '') => { status.hidden = !text; status.className = 'form-notice' + (kind ? ' ' + kind : ''); status.textContent = text; };
  let defaults = {};
  const hints = () => { const d = defaults[f.provider.value] || {}; f.baseUrl.placeholder = d.baseUrl || ''; f.model.placeholder = d.model || ''; };
  const fill = r => {
    defaults = r.defaults || {}; const s = r.settings;
    f.provider.value = s?.provider || 'anthropic'; f.baseUrl.value = s?.baseUrl || ''; f.model.value = s?.model || ''; f.dailyLimit.value = s?.dailyLimit ?? ''; f.enabled.checked = s ? s.enabled : true;
    f.key.value = ''; f.key.placeholder = s?.keyHint ? `saved, ends ${s.keyHint} (type a new one to change it)` : 'sk-…'; hints();
    for (const b of form.querySelectorAll('[data-ai]')) b.disabled = !s;
    const u = r.usage || {}; document.getElementById('ai-usage').textContent = u.calls ? `Last 30 days: ${u.calls.toLocaleString()} call${u.calls === 1 ? '' : 's'}${u.failed ? ` (${u.failed} failed)` : ''}, ${(u.input || 0).toLocaleString()} tokens in, ${(u.output || 0).toLocaleString()} out.` : 'No calls in the last 30 days.';
  };
  f.provider.addEventListener('change', () => { f.baseUrl.value = ''; f.model.value = ''; hints(); });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    try { fill(await send('/api/admin/ai', 'PUT', { provider: f.provider.value, baseUrl: f.baseUrl.value, model: f.model.value, key: f.key.value, dailyLimit: f.dailyLimit.value ? Number(f.dailyLimit.value) : undefined, enabled: f.enabled.checked })); say('Saved. Use “Test” to check the key and the model.', 'success'); toast('AI settings saved'); }
    catch (err) { say(err.message, 'error'); }
  });
  form.addEventListener('click', async e => {
    const b = e.target.closest('[data-ai]'); if (!b) return;
    b.disabled = true;
    try {
      if (b.dataset.ai === 'test') { say('Asking the AI…'); const r = await send('/api/admin/ai/test', 'POST', {}); say(`It answered: “${r.answer}”. AI fields are ready.`, 'success'); fill(await send('/api/admin/ai', 'GET')); }
      else if (confirm('Remove the AI settings? AI fields keep their values but can’t generate new ones until it is set up again.')) { await send('/api/admin/ai', 'DELETE'); fill(await send('/api/admin/ai', 'GET')); say('Removed.'); }
    } catch (err) { say(err.message, 'error'); } finally { b.disabled = false; }
  });
  try { fill(await send('/api/admin/ai', 'GET')); } catch (err) { say(err.message, 'error'); }
})();

// ---- Admin → Settings → Email keys ----
(async () => {
  const form = document.getElementById('mailkeys-form'); if (!form) return;
  const list = document.getElementById('mailkeys-list'), tables = document.getElementById('mailkeys-tables'), status = document.getElementById('mailkeys-status');
  const h = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const say = (text, kind = '') => { status.hidden = !text; status.className = 'form-notice' + (kind ? ' ' + kind : ''); status.textContent = text; };
  const date = d => new Date(d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const draw = r => {
    list.innerHTML = r.keys.length ? `<table class="plain-table key-list"><thead><tr><th>Who</th><th>May</th><th>Until</th><th>Used</th><th></th></tr></thead><tbody>${r.keys.map(k => `<tr${k.live ? '' : ' class="muted"'}><td>${h(k.recipient)}</td><td>${k.tables.map(t => `${h(t.label)}: ${h(t.does)}`).join('<br>')}</td><td>${k.live ? date(k.expires_at) : 'ended ' + date(k.ended_at)}</td><td>${k.uses}${k.refused ? ` <span class="danger-text" title="${h(k.last_refused)}">· ${k.refused} turned away</span>` : ''}</td><td><a href="/admin/history?who=${encodeURIComponent(k.recipient)}">What they changed</a>${k.live ? ` <button type="button" class="subtle danger-text" data-key-end="${k.id}">Take back</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="panel-empty">No keys given yet.</p>';
    if (!tables.dataset.drawn) {
      tables.dataset.drawn = '1';
      const by = {}; for (const t of r.tables) (by[t.workspace] ||= []).push(t);
      tables.innerHTML = Object.entries(by).map(([w, ts]) => `<fieldset><legend>${h(w)}</legend>${ts.map(t => `<label class="key-table">${h(t.label)}<select data-key-table="${h(t.schema)}.${h(t.table)}" data-schema="${h(t.schema)}" data-name="${h(t.table)}"><option value="">no access</option><option value="view">see it</option>${t.writable ? '<option value="add">add to it</option><option value="edit">see, add and correct</option>' : ''}</select></label>`).join('')}</fieldset>`).join('');
    }
    form.querySelector('button[type=submit]').disabled = !r.ready;
    if (!r.ready) say('Set up the mailbox above first.');
  };
  const load = async () => draw(await send('/api/admin/mail-keys', 'GET'));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const picked = [...tables.querySelectorAll('select')].filter(s => s.value).map(s => ({ schema: s.dataset.schema, table: s.dataset.name, right: s.value }));
    try { await send('/api/admin/mail-keys', 'POST', { to: form.elements.to.value, days: Number(form.elements.days.value), note: form.elements.note.value, tables: picked }); say(`Key emailed to ${form.elements.to.value}.`, 'success'); toast('Key emailed'); form.elements.to.value = ''; form.elements.note.value = ''; for (const s of tables.querySelectorAll('select')) s.value = ''; await load(); }
    catch (err) { say(err.message, 'error'); }
  });
  list.addEventListener('click', async e => {
    const b = e.target.closest('[data-key-end]'); if (!b) return;
    if (!confirm('Take this key back? It stops working at once, and so do forms already sent for it.')) return;
    try { await send(`/api/admin/mail-keys/${b.dataset.keyEnd}`, 'DELETE'); toast('Key taken back'); await load(); } catch (err) { say(err.message, 'error'); }
  });
  try { await load(); } catch (err) { say(err.message, 'error'); }
})();
