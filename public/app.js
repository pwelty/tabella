// SPDX-License-Identifier: AGPL-3.0-or-later
'use strict';
// Generic workspace client: everything it shows comes from /api/catalog (PostgreSQL's catalog plus display metadata).
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const HUES = ['blue', 'cyan', 'green', 'yellow', 'orange', 'red', 'brown', 'purple', 'pink', 'gray'];
const hueOf = (options, value) => { const color = (options || []).find(o => o.value === value)?.color || ''; return HUES.find(h => color.includes(h)) || 'gray'; };
const money = v => { const n = Number(v); return Number.isFinite(n) ? n.toLocaleString(undefined, { style: 'currency', currency: 'USD' }) : esc(v); };
// Person fields hold an email address; the people who can read the open table give it a name.
const personName = v => (state.people || []).find(p => p.email.toLowerCase() === String(v).toLowerCase())?.name || v;
const personChip = v => { const n = personName(v); return `<span class="person-chip" title="${esc(v)}"><i>${esc(String(n).split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join(''))}</i>${esc(n)}</span>`; };
const personOptions = v => [...(state.people || []), ...(v && !(state.people || []).some(p => p.email.toLowerCase() === String(v).toLowerCase()) ? [{ email: v, name: v }] : [])].map(p => `<option value="${esc(p.email.toLowerCase())}"${p.email.toLowerCase() === String(v ?? '').toLowerCase() ? ' selected' : ''}>${esc(p.name || p.email)}</option>`).join('');
// Administrators build anywhere; a workspace's builders build in theirs.
const canBuildIn = schema => !!(state.catalog?.me?.canBuild || state.catalog?.me?.builds?.includes(schema ?? state.workspace));
// A button field, drawn the same everywhere; pressing goes to the server, which does the thing as you.
function buttonHtml(t, c, id) {
  const b = c.button || {}, off = b.who === 'editors' && !!t.readOnlyReason;
  return `<span class="cell-button is-${esc(b.style || 'plain')}${off ? ' is-off' : ''}" role="button" tabindex="${off ? -1 : 0}" ${off ? 'aria-disabled="true" title="For people who can edit this table"' : ''} data-button="${esc(c.name)}" data-button-table="${esc(t.key)}" data-button-id="${esc(id)}"${b.confirm ? ` data-button-confirm="${esc(b.confirm)}"` : ''}>${esc(b.text || 'Button')}</span>`;
}
async function pressButton(el) {
  if (el.getAttribute('aria-disabled') === 'true' || el.dataset.busy) return;
  if (el.dataset.buttonConfirm && !confirm(el.dataset.buttonConfirm)) return;
  // A link must open from the click itself, or the browser blocks it: open a blank tab now, point it when we know.
  const t = state.catalog.tables[el.dataset.buttonTable], c = t?.columns.find(x => x.name === el.dataset.button);
  const tab = c?.button?.action === 'url' ? window.open('about:blank', '_blank') : null;
  el.dataset.busy = '1'; el.classList.add('is-busy');
  try {
    const r = await api(`/api/buttons/${el.dataset.buttonTable.replace('.', '/')}/${encodeURIComponent(el.dataset.buttonId)}/${encodeURIComponent(el.dataset.button)}`, { method: 'POST' });
    if (r.open) { if (tab) { tab.opener = null; tab.location.href = r.open; } else location.href = r.open; }
    else if (r.started) { toast(`“${r.started}” started`); setTimeout(() => { if (el.dataset.buttonTable === state.table) refresh({ quiet: true }); }, 2500); }
    else toast(`Sent (${r.sent})`);
  } catch (err) { tab?.close(); toast(err.message, true); }
  finally { delete el.dataset.busy; el.classList.remove('is-busy'); }
}
// Capture phase: a button inside a grid row or a gallery card is pressed, not the row or card around it.
document.addEventListener('click', e => { const el = e.target.closest?.('[data-button]'); if (!el) return; e.preventDefault(); e.stopPropagation(); pressButton(el); }, true);
document.addEventListener('dblclick', e => { if (e.target.closest?.('[data-button]')) { e.preventDefault(); e.stopPropagation(); } }, true);
document.addEventListener('keydown', e => { const el = (e.key === 'Enter' || e.key === ' ') && e.target.closest?.('[data-button]'); if (!el) return; e.preventDefault(); e.stopPropagation(); pressButton(el); }, true);
// Votes: a press gives this person's one vote, another takes it back (src/votes.mjs). Works in the grid, on cards and
// in the record panel, without opening the record.
const voteHtml = (t, c, row) => { const mine = row['voted:' + c.name], who = row['voters:' + c.name] || []; return `<span class="vote${mine ? ' is-mine' : ''}" role="button" tabindex="0" aria-pressed="${!!mine}" title="${esc(who.length ? who.join(', ') : 'No votes yet')}" data-vote="${esc(c.name)}" data-vote-table="${esc(t.key)}" data-vote-id="${esc(row[t.idColumn])}">▲ <b>${Number(row[c.name]) || 0}</b></span>`; };
async function pressVote(el) {
  if (el.dataset.busy) return; el.dataset.busy = '1';
  const { vote: column, voteTable, voteId } = el.dataset, on = el.getAttribute('aria-pressed') !== 'true', t = state.catalog.tables[voteTable];
  try {
    const row = await api(`/api/votes/${voteTable.replace('.', '/')}/${encodeURIComponent(voteId)}/${encodeURIComponent(column)}`, { method: on ? 'PUT' : 'DELETE' });
    for (const x of document.querySelectorAll('#record-form [data-vote]')) if (x.dataset.vote === column && x.dataset.voteTable === voteTable && x.dataset.voteId === voteId) {
      x.classList.toggle('is-mine', on); x.setAttribute('aria-pressed', on); x.querySelector('b').textContent = row[column]; x.parentElement.querySelector('.voters').textContent = (row['voters:' + column] || []).join(', ');
    }
    if (state.table === voteTable) {
      const i = state.rows.findIndex(r => String(r[t.idColumn]) === voteId); if (i >= 0) state.rows[i] = row;
      if (state.view.type === 'grid') { await gridOp(g => g.updateData([row])); loadSummary(); } else if (state.view.type !== 'form') drawView();
    }
  } catch (e) { toast(e.message, true); } finally { delete el.dataset.busy; }
}
document.addEventListener('click', e => { const el = e.target.closest?.('[data-vote]'); if (!el) return; e.preventDefault(); e.stopPropagation(); pressVote(el); }, true);
document.addEventListener('keydown', e => { const el = (e.key === 'Enter' || e.key === ' ') && e.target.closest?.('[data-vote]'); if (!el) return; e.preventDefault(); e.stopPropagation(); pressVote(el); }, true);
const chip = (options, v) => `<span class="opt c-${hueOf(options, v)}">${esc(v)}</span>`;
const ICONS = { votes: '▲', lookup: '⤷', rollup: 'Σ', count: '#', created_time: '◷', modified_time: '◷', created_by: '☺', modified_by: '☺', person: '☻', people: '☻', button: '▸', autonumber: '№', email: '@', url: '⌁', currency: '$', formula: 'ƒ', text: 'Aa', long_text: '¶', single_select: '◉', multiple_select: '☷', number: '#', boolean: '☑', date: '▣', timestamp: '◷', file: '▤', link: '↗', fk: '↗', json: '{}', unsupported: '?' };
const REFRESH_MS = 120000; // Backstop only: changes normally arrive live (Server-Sent Events from PostgreSQL NOTIFY).

const state = { catalog: null, workspace: null, table: null, views: [], view: null, rows: [], request: 0 };
let grid, toastTimer, lastFocus, searchTimer;

function toast(message, error = false) { const el = $('#toast'); el.textContent = message; el.classList.toggle('is-error', error); el.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => el.hidden = true, 5000); }
function saveStatus(message, kind = 'saved') { $('#save-status').className = kind; $('#save-status').innerHTML = '<i></i>' + esc(message); }
function openDrawer() { lastFocus = document.activeElement; if ($('#drawer').hidden) $('#drawer-content').innerHTML = '<div class="drawer-body"><p class="drawer-description">Loading record…</p></div>'; $('#drawer').hidden = false; $('#scrim').hidden = false; document.body.classList.add('drawer-open'); }
function closeDrawer() { $('#drawer').hidden = true; $('#scrim').hidden = true; document.body.classList.remove('drawer-open'); lastFocus?.focus(); }
function openRecord(tableKey, id) { openDrawer(); htmx.ajax('GET', `/fragments/record/${tableKey.replace('.', '/')}/${encodeURIComponent(id)}`, { target: '#drawer-content', swap: 'innerHTML' }); }
$('#close-drawer').addEventListener('click', closeDrawer); $('#scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', e => { if (!$('#drawer').hidden && e.key === 'Escape' && !document.querySelector('dialog[open]')) closeDrawer(); }); // Escape closes the thing on top first
document.body.addEventListener('htmx:responseError', () => toast('Could not load that record. Please retry.', true));
document.body.addEventListener('htmx:sendError', () => toast('Connection lost. Please retry.', true));

let lastLocalWrite = 0;
async function api(url, options) {
  if (options?.method && options.method !== 'GET') lastLocalWrite = Date.now();
  const res = await fetch(url, options);
  if (res.status === 401) { location.href = '/login'; throw new Error('Please sign in again.'); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || 'Request failed.'), { status: res.status, body });
  return body;
}
const table = () => state.catalog.tables[state.table];
const rowsUrl = key => '/api/rows/' + key.replace('.', '/');

// ---- cell rendering -------------------------------------------------------
// Attachments are real links to the file, so a right-click offers "save link as" and the download attribute keeps
// the file's own name. A click on an image opens it in the viewer instead (below); other files download.
const isImage = f => f.is_image || /^image\//.test(f.mime_type || '');
// Pictures a browser can show. Phone and studio formats (HEIC, TIFF, Photoshop) download instead.
const canView = f => isImage(f) && !/heic|heif|tiff|photoshop|psd/i.test(f.mime_type || '') && !/\.(heic|heif|tiff?|psd)$/i.test(f.visible_name || f.name || '');
function fileLink(f, inner, cls = 'file-link') {
  if (!f.local) return `<span class="${cls} is-remote" title="${esc(f.visible_name || f.name)} (not downloaded)">${inner}</span>`;
  const label = f.visible_name || f.name;
  return `<a class="${cls}" href="/files/original/${encodeURIComponent(f.name)}" download="${esc(label)}" data-file-name="${esc(f.name)}" data-file-label="${esc(label)}"${canView(f) ? ' data-file-image' : ''} title="${esc(label)}">${inner}</a>`;
}
function fileThumbs(files) {
  if (!files?.length) return '';
  const shown = files.slice(0, 3).map(f => fileLink(f, f.local && isImage(f) ? `<img src="/files/small/${encodeURIComponent(f.name)}" alt="${esc(f.visible_name || f.name)}" loading="lazy">` : `<span class="file-chip">▤</span>`)).join('');
  // Files past the third stay reachable: they are in the row, hidden, so the viewer can step through all of them.
  const rest = files.slice(3).map(f => fileLink(f, '', 'file-link is-more')).join('');
  return `<span class="thumbs">${shown}${rest}${files.length > 3 ? `<small>+${files.length - 3}</small>` : ''}</span>`;
}
// ---- the image viewer: one click on a picture opens it large, with its neighbours, a download button and Escape to close ----
const viewer = { files: [], at: 0 };
function showInViewer() {
  const f = viewer.files[viewer.at], d = $('#file-viewer');
  $('#viewer-image').src = f.href; $('#viewer-image').alt = f.label;
  $('#viewer-name').textContent = f.label + (viewer.files.length > 1 ? `  ·  ${viewer.at + 1} of ${viewer.files.length}` : '');
  const dl = $('#viewer-download'); dl.href = f.href; dl.setAttribute('download', f.label);
  $('#viewer-prev').hidden = $('#viewer-next').hidden = viewer.files.length < 2;
  if (!d.open) d.showModal();
}
function stepViewer(by) { viewer.at = (viewer.at + by + viewer.files.length) % viewer.files.length; showInViewer(); }
document.addEventListener('click', e => {
  const link = e.target.closest('a[data-file-name]');
  if (!link || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return; // a modified click keeps its browser meaning (new tab, download)
  e.stopPropagation(); // the grid doesn't treat it as a click on the row
  if (!link.hasAttribute('data-file-image')) return; // other files simply download
  e.preventDefault();
  const group = link.closest('.thumbs, .file-list, .file-editor') || link.parentElement;
  const images = [...group.querySelectorAll('a[data-file-image]')];
  viewer.files = images.map(a => ({ href: a.getAttribute('href'), label: a.dataset.fileLabel }));
  viewer.at = Math.max(0, images.indexOf(link));
  showInViewer();
}, true);
document.addEventListener('dblclick', e => { if (e.target.closest('a[data-file-name]')) e.stopPropagation(); }, true); // no cell editing from a double-click on a picture
$('#file-viewer').addEventListener('click', e => {
  if (e.target.closest('#viewer-prev')) stepViewer(-1);
  else if (e.target.closest('#viewer-next')) stepViewer(1);
  else if (e.target.closest('#viewer-close') || e.target === e.currentTarget) e.currentTarget.close(); // the button, or the dark surround
});
$('#file-viewer').addEventListener('keydown', e => { if (viewer.files.length > 1 && e.key === 'ArrowLeft') stepViewer(-1); if (viewer.files.length > 1 && e.key === 'ArrowRight') stepViewer(1); });
$('#file-viewer').addEventListener('close', () => { $('#viewer-image').removeAttribute('src'); });
const TOUCH = matchMedia('(pointer: coarse)').matches; // a finger, not a mouse: hints say tap, not double-click
// The person's own settings (tabella.user_settings), sent with the catalog. remember() saves where they are.
const prefs = () => state.catalog?.me?.settings || {};
function remember(key, value) {
  if (prefs()[key] === value) return;
  if (state.catalog?.me?.settings) state.catalog.me.settings[key] = value;
  // Sent at once and allowed to outlive the page, so a reload or a closed tab straight after still finds the place.
  fetch('/api/me/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [key]: value }), keepalive: true }).catch(() => {});
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? '')), f = prefs().date_format;
  if (!m || !f || f === 'iso') return String(v ?? '');
  return f === 'us' ? `${Number(m[2])}/${Number(m[3])}/${m[1]}` : f === 'eu' ? `${m[3]}/${m[2]}/${m[1]}` : `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}
function formatter(c) {
  return cell => {
    const v = cell.getValue();
    const row = cell.getRow().getData();
    paintCell(cell, row, c.name); // colour rules for single cells
    switch (c.kind) {
      case 'link': return Array.isArray(v) && v.length ? `<span class="link-chips">${v.map(x => `<span class="link-chip">${esc(x.label ?? '#' + x.id)}</span>`).join('')}</span>` : '';
      case 'fk': return v == null ? '' : `<span class="link-chip">${esc(row['label:' + c.name] ?? '#' + v)}</span>`;
      case 'file': return Array.isArray(v) ? fileThumbs(v) : '';
      case 'multiple_select': return Array.isArray(v) ? (v.length ? `<span class="chips">${v.map(x => chip(c.options, x)).join('')}</span>` : '') : esc(v); // a type change elsewhere may not have reached this page yet
      case 'single_select': return v == null || v === '' ? '' : chip(c.options, v);
      case 'boolean': return v == null ? '' : v ? '<span class="bool yes">✓</span>' : '<span class="bool no">✕</span>';
      case 'json': case 'unsupported': return v == null ? '' : `<code class="raw">${esc(typeof v === 'string' ? v : JSON.stringify(v))}</code>`;
      case 'email': return v ? `<a class="cell-link" href="mailto:${esc(v)}">${esc(v)}</a>` : '';
      case 'button': return buttonHtml(table(), c, row[table().idColumn]);
      case 'votes': return voteHtml(table(), c, row);
      case 'person': return v ? personChip(v) : '';
      case 'people': return Array.isArray(v) && v.length ? `<span class="chips people">${v.map(personChip).join('')}</span>` : '';
      case 'url': return v && /^https?:\/\//i.test(v) ? `<a class="cell-link" href="${esc(v)}" target="_blank" rel="noopener noreferrer">${esc(v.replace(/^https?:\/\//i, ''))}</a>` : esc(v);
      case 'currency': return v == null || v === '' ? '' : money(v);
      case 'lookup': return Array.isArray(v) && v.length ? `<span class="chips">${v.map(x => `<span class="link-chip">${esc(x)}</span>`).join('')}</span>` : '';
      case 'created_time': case 'modified_time': return v ? esc(new Date(v.replace(' ', 'T')).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })) : '';
      case 'rollup': return v == null ? '' : esc(isFinite(v) && String(v).includes('.') ? Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 }) : v);
      case 'formula': return v == null ? '' : typeof v === 'boolean' ? (v ? '<span class="bool yes">✓</span>' : '<span class="bool no">✕</span>') : esc(v);
      case 'date': return v ? esc(fmtDate(v)) : '';
      default: return esc(v);
    }
  };
}
function editorFor(c) {
  if (!c.editable) return {};
  switch (c.kind) {
    case 'text': return { editor: 'input' };
    case 'long_text': return { editor: 'textarea' };
    case 'number': case 'currency': return { editor: 'input', editorParams: { elementAttributes: { inputmode: 'decimal' } } };
    case 'email': return { editor: 'input', editorParams: { elementAttributes: { type: 'email' } } };
    case 'url': return { editor: 'input', editorParams: { elementAttributes: { type: 'url' } } };
    case 'person': return { editor: 'list', editorParams: { autocomplete: true, allowEmpty: !c.notNull, listOnEmpty: true, valuesLookup: () => (state.people || []).map(p => ({ value: p.email.toLowerCase(), label: p.name || p.email })) } };
    case 'date': return { editor: 'date' };
    case 'boolean': return { editor: 'tickCross', editorParams: { tristate: !c.notNull } };
    case 'single_select': return c.options?.length ? { editor: 'list', editorParams: { values: ['', ...c.options.map(o => o.value)], autocomplete: true, allowEmpty: !c.notNull, freetext: true } } : { editor: 'input' };
    case 'fk': return { editor: 'list', editorParams: { autocomplete: true, allowEmpty: !c.notNull, valuesLookup: async (cell, term) => {
      const target = state.catalog.tables[c.ref];
      // Up to 50 matches as you type, from the server, however large the other table is.
      return (await api(`/api/options/${c.ref.replace('.', '/')}?q=${encodeURIComponent(term || '')}`)).map(x => ({ value: x.id, label: String(x.label ?? x.id) }));
    }, filterRemote: true, filterDelay: 200 } };
    default: return {}; // multiple selects, files and links are edited in the record drawer or not at all yet
  }
}
const WIDTHS = { votes: 110, email: 200, url: 220, currency: 120, formula: 160, text: 200, long_text: 260, single_select: 150, multiple_select: 220, number: 120, boolean: 90, date: 130, timestamp: 180, file: 130, link: 220, fk: 170 };
// ---- saving ---------------------------------------------------------------
const emptyToNull = (c, v) => (v === '' && !['text', 'long_text'].includes(c.kind)) ? null : v;
async function saveCell(cell) {
  const t = table(), field = cell.getField(), c = t.columns.find(x => x.name === field), row = cell.getRow();
  const id = row.getData()[t.idColumn];
  let value = emptyToNull(c, cell.getValue()), old = cell.getOldValue();
  if (c.kind === 'number' && value != null) value = String(value).trim();
  if (c.kind === 'fk' && value != null) value = String(value);
  if (JSON.stringify(value) === JSON.stringify(old ?? null)) return;
  saveStatus('Saving…', 'saving');
  try {
    const updated = await api(`${rowsUrl(t.key)}/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ changes: { [field]: value }, expected: { [field]: old ?? null } }) });
    await row.update(updated); row.reformat();
    saveStatus('Saved to PostgreSQL'); toast('Saved');
  } catch (e) {
    if (e.status === 409 && e.body?.current) { await row.update(e.body.current); row.reformat(); saveStatus('Not saved · changed elsewhere', 'failed'); toast(e.message + ' Showing the current value.', true); }
    else { await row.update({ [field]: old }); row.reformat(); saveStatus('Not saved · ' + e.message, 'failed'); toast(e.message, true); }
  }
}
const recordPath = (key, id) => `/fragments/record/${key.replace('.', '/')}/${encodeURIComponent(id)}`;
// Undo one edit from a record's history: its fields go back to what they were before it.
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-revert]'); if (!b) return;
  const form = $('#record-form'); if (!form) return;
  const key = form.dataset.table, id = form.dataset.id;
  b.disabled = true;
  try {
    const r = await api(`${rowsUrl(key)}/${encodeURIComponent(id)}/revert`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ change: Number(b.dataset.revert) }) });
    await reloadRecord(key, id, `Put back: ${r.fields.join(', ')}.`);
  } catch (err) { b.disabled = false; toast(err.message, true); }
});
async function reloadRecord(key, id, message) {
  await htmx.ajax('GET', recordPath(key, id), { target: '#drawer-content', swap: 'innerHTML' });
  const n = $('#record-notice'); if (n && message) { n.hidden = false; n.className = 'form-notice success'; n.textContent = message; }
  if (key === state.table) refresh();
}
function readField(el, c) {
  if (c.kind === 'multiple_select') return [...el.querySelectorAll('.opt[data-value]')].map(x => x.dataset.value);
  if (c.kind === 'people') return [...el.querySelectorAll('input:checked')].map(x => x.value);
  return el.type === 'checkbox' ? el.checked : el.value;
}
document.addEventListener('submit', async e => {
  const form = e.target.closest('#record-form'); if (!form) return;
  e.preventDefault();
  const t = state.catalog.tables[form.dataset.table], isNew = !!form.dataset.new, expected = JSON.parse(form.dataset.expected), changes = {}, seen = {};
  for (const el of form.querySelectorAll('[data-col]')) {
    const c = t.columns.find(x => x.name === el.dataset.col);
    let v = emptyToNull(c, readField(el, c));
    if (['multiple_select', 'people'].includes(c.kind) && !v?.length && expected[c.name] == null) v = null;
    if (isNew ? v !== null && v !== '' && v !== false : JSON.stringify(v) !== JSON.stringify(expected[c.name] ?? null)) { changes[c.name] = v; seen[c.name] = expected[c.name] ?? null; }
  }
  const notice = $('#record-notice');
  if (!isNew && !Object.keys(changes).length) { notice.hidden = false; notice.className = 'form-notice'; notice.textContent = 'No changes to save.'; return; }
  const button = form.querySelector('button[type=submit]'); button.disabled = true; saveStatus('Saving…', 'saving');
  try {
    if (isNew) {
      const row = await api(rowsUrl(t.key), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values: changes }) });
      saveStatus('Saved to PostgreSQL'); toast('Record added');
      await reloadRecord(t.key, row[t.idColumn], '✓ Added to PostgreSQL. You can link records and keep editing.');
    } else {
      await api(`${rowsUrl(t.key)}/${encodeURIComponent(form.dataset.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ changes, expected: seen }) });
      saveStatus('Saved to PostgreSQL'); toast('Changes saved');
      await reloadRecord(t.key, form.dataset.id, '✓ Saved to PostgreSQL');
    }
  } catch (err) {
    button.disabled = false; notice.hidden = false; notice.className = 'form-notice error';
    notice.textContent = err.message + (err.status === 409 ? ' Close and reopen the record to see the current values; your typing is still in the form.' : ' Your typing is still in the form.');
    saveStatus('Not saved', 'failed');
  }
});
// New record: straight to a blank one, or, when the table has templates, a short menu of them first.
const newRecord = template => { openDrawer(); htmx.ajax('GET', `/fragments/new/${state.table.replace('.', '/')}${template ? `?template=${template}` : ''}`, { target: '#drawer-content', swap: 'innerHTML' }); };
const templateMenu = () => document.getElementById('template-menu');
async function loadTemplates() { const key = state.table; try { const list = await api(`/api/templates/${key.replace('.', '/')}`); if (state.table === key) state.templates = list; } catch { state.templates = []; } $('#new-record').classList.toggle('has-menu', !!state.templates?.length); }
$('#new-record').addEventListener('click', e => {
  e.stopPropagation();
  if (templateMenu()) return templateMenu().remove();
  if (!state.templates?.length) return newRecord();
  const m = document.createElement('div'); m.id = 'template-menu'; m.className = 'menu-panel template-menu';
  m.innerHTML = `<button type="button" data-template="">Blank record</button><div class="menu-heading">From a template</div>${state.templates.map(t => `<div class="template-row"><button type="button" data-template="${t.id}" title="${esc(t.fields.join(', '))}">${esc(t.name)}</button>${t.canChange ? `<button type="button" class="subtle" data-template-rename="${t.id}" title="Rename">✎</button><button type="button" class="subtle danger-text" data-template-delete="${t.id}" title="Delete this template">✕</button>` : ''}</div>`).join('')}`;
  const r = e.currentTarget.getBoundingClientRect(); m.style.cssText = `position:fixed;top:${r.bottom + 4}px;right:${Math.max(8, innerWidth - r.right)}px;left:auto`;
  document.body.append(m);
});
document.addEventListener('click', async e => {
  const m = templateMenu(); if (!m) return;
  const pick = e.target.closest('#template-menu [data-template]'), del = e.target.closest('[data-template-delete]'), ren = e.target.closest('[data-template-rename]');
  if (!del && !ren) m.remove();
  if (pick) return newRecord(pick.dataset.template);
  const t = state.templates.find(x => String(x.id) === (del || ren)?.dataset[del ? 'templateDelete' : 'templateRename']); if (!t) return;
  try {
    if (del) { if (!confirm(`Delete the template “${t.name}”? Records made from it stay as they are.`)) return; await api(`/api/templates/${t.id}`, { method: 'DELETE' }); toast('Template deleted'); }
    else { const name = prompt('Template name', t.name); if (!name?.trim() || name.trim() === t.name) return; await api(`/api/templates/${t.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) }); toast('Renamed'); }
    m.remove(); await loadTemplates();
  } catch (err) { toast(err.message, true); }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-save-template]'); if (!b) return;
  const box = $('#record-comments'); if (!box) return;
  const name = prompt('Save this record’s values as a template. New records can then start from it.\n\nTemplate name:'); if (!name?.trim()) return;
  try { const r = await api(`/api/templates/${box.dataset.table.replace('.', '/')}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, record: box.dataset.id }) }); toast(`Template “${r.name}” saved with ${r.fields} field${r.fields === 1 ? '' : 's'}. Find it under New record.`); if (box.dataset.table === state.table) await loadTemplates(); }
  catch (err) { toast(err.message, true); }
});

// ---- swipe actions on a touch screen ----
// Swipe a record left to delete it (asked first); swipe it right to tick or untick the view's first checkbox field,
// or, when the view has none, to open it. In the grid a swipe starts on the record's number or its frozen fields,
// so the rest of the row still scrolls sideways; a gallery card swipes anywhere.
function swipeActions(t, row) {
  const id = row[t.idColumn], title = row[t.displayColumn] ?? 'this record';
  const box = viewColumns(t).find(c => c.kind === 'boolean' && c.editable && !isHidden(c.name));
  const left = t.canDelete ? { label: '✕ Delete', tone: 'danger', run: async () => {
    if (!confirm(`Delete "${title}" from ${t.label}? This cannot be undone here.`)) return;
    await api(`${rowsUrl(t.key)}/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } });
    toast(`Deleted "${title}"`); refresh();
  } } : null;
  const was = box ? row[box.name] ?? null : null; // as the swipe began: live updates change the row underneath
  const right = box && !t.readOnlyReason ? { label: `${was ? '☐' : '☑'} ${box.label}`, tone: 'good', run: async () => {
    await api(`${rowsUrl(t.key)}/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ changes: { [box.name]: !was }, expected: { [box.name]: was } }) });
    toast(`${box.label} ${was ? 'unticked' : 'ticked'} for "${title}"`); refresh({ quiet: true });
  } } : { label: '↗ Open', tone: 'plain', run: async () => openRecord(t.key, id) };
  return { left, right };
}
function swipeable(container, find) { // find(touch target) → { el, row } or null
  let s = null;
  const under = document.createElement('div'); under.className = 'swipe-under'; under.hidden = true; document.body.append(under);
  const reset = () => { if (s?.el) { s.el.style.transform = ''; s.el.style.transition = ''; } under.hidden = true; s = null; };
  container.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) return reset();
    const hit = find(e.target); if (!hit) return;
    const t = table(), acts = swipeActions(t, hit.row);
    s = { ...hit, acts, x: e.touches[0].clientX, y: e.touches[0].clientY, dx: 0, claimed: false };
  }, { passive: true });
  container.addEventListener('touchmove', e => {
    if (!s) return;
    const dx = e.touches[0].clientX - s.x, dy = e.touches[0].clientY - s.y;
    if (!s.claimed) { if (Math.abs(dy) > 12 && Math.abs(dy) > Math.abs(dx)) return reset(); if (Math.abs(dx) < 12) return; s.claimed = true; }
    e.preventDefault();
    const act = dx < 0 ? s.acts.left : s.acts.right;
    s.dx = act ? dx : dx / 6; // no action that way: it only gives a little
    s.el.style.transform = `translateX(${s.dx}px)`;
    const r = s.el.getBoundingClientRect(), w = Math.abs(s.dx), ready = act && w > Math.min(80, innerWidth / 4);
    Object.assign(under.style, { top: r.top + 'px', height: r.height + 'px', left: (s.dx < 0 ? r.right : r.left - w) + 'px', width: w + 'px' });
    under.hidden = !act; under.className = `swipe-under ${act?.tone || ''}${ready ? ' ready' : ''}`; under.textContent = act?.label || ''; s.ready = ready ? act : null;
  }, { passive: false });
  container.addEventListener('touchend', async e => {
    if (!s) return; const act = s.claimed && s.ready, el = s.el;
    if (s.claimed) { e.preventDefault(); el.style.transition = 'transform .18s'; }
    reset();
    if (act) { try { await act.run(); } catch (err) { toast(err.message, true); } }
  });
  container.addEventListener('touchcancel', reset);
}
swipeable($('#grid'), target => {
  if (!grid || !target.closest('.tabulator-frozen, .row-open')) return null;
  const el = target.closest('.tabulator-row'); if (!el) return null;
  const r = grid.getRows().find(x => x.getElement() === el); return r && table()?.idColumn ? { el, row: r.getData() } : null;
});
swipeable($('#gallery'), target => {
  const el = target.closest('.gallery-card'), t = table(); if (!el || !t?.idColumn) return null;
  const row = state.rows.find(r => String(r[t.idColumn]) === el.dataset.id); return row ? { el, row } : null;
});

// Delete: name the record and what goes with it, then let PostgreSQL decide.
document.addEventListener('click', async e => {
  const del = e.target.closest('[data-delete-record]');
  if (del) {
    const form = del.closest('#record-form'), t = state.catalog.tables[form.dataset.table];
    const title = $('#drawer h2').textContent;
    const links = form.querySelectorAll('.link-editor .link-chip').length;
    if (!confirm(`Delete "${title}" from ${t.label}?\n\nThis removes the row from PostgreSQL${links ? ` and its ${links} link${links === 1 ? '' : 's'} to other records` : ''}. The linked records themselves stay. This cannot be undone here.`)) return;
    try {
      await api(`${rowsUrl(t.key)}/${encodeURIComponent(form.dataset.id)}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } });
      closeDrawer(); toast(`Deleted "${title}"`); saveStatus('Saved to PostgreSQL'); refresh();
    } catch (err) { toast(err.message, true); }
    return;
  }
  const ms = e.target.closest('[data-ms-remove]');
  if (ms) { ms.closest('.opt').remove(); return; }
  const unlink = e.target.closest('[data-unlink]');
  if (unlink) {
    const ed = unlink.closest('.link-editor');
    try { await api(`/api/links/${ed.dataset.table.replace('.', '/')}/${encodeURIComponent(ed.dataset.id)}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link: ed.dataset.link, target: unlink.dataset.unlink }) });
      toast('Link removed'); await reloadRecord(ed.dataset.table, ed.dataset.id); }
    catch (err) { toast(err.message, true); }
    return;
  }
  const pick = e.target.closest('[data-link-pick]');
  if (pick) {
    const ed = pick.closest('.link-editor');
    try { await api(`/api/links/${ed.dataset.table.replace('.', '/')}/${encodeURIComponent(ed.dataset.id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link: ed.dataset.link, target: pick.dataset.linkPick }) });
      toast('Linked'); await reloadRecord(ed.dataset.table, ed.dataset.id); }
    catch (err) { toast(err.message, true); }
  }
});
// Multi-select: pick an existing option, or "Other…" to type a new label.
document.addEventListener('change', e => {
  const sel = e.target.closest('[data-ms-add]'); if (!sel || !sel.value) return;
  const box = sel.closest('.ms'), t = state.catalog.tables[sel.closest('#record-form').dataset.table], c = t.columns.find(x => x.name === box.dataset.col);
  let value = sel.value;
  if (value === '__other') value = (prompt(`New ${c.label} label`) || '').trim();
  sel.value = '';
  if (!value || [...box.querySelectorAll('.opt[data-value]')].some(x => x.dataset.value === value)) return;
  const span = document.createElement('span');
  span.className = 'opt c-' + hueOf(c.options, value); span.dataset.value = value; span.textContent = value;
  const b = document.createElement('button'); b.type = 'button'; b.dataset.msRemove = ''; b.setAttribute('aria-label', 'Remove ' + value); b.textContent = '×';
  span.append(b); box.insertBefore(span, sel);
  for (const o of sel.options) if (o.value === value) o.remove();
});
// Link search: type to find records in the linked table.
let linkTimer;
document.addEventListener('input', e => {
  const input = e.target.closest('[data-link-search]'); if (!input) return;
  clearTimeout(linkTimer);
  linkTimer = setTimeout(async () => {
    const ed = input.closest('.link-editor'), box = ed.querySelector('.link-results');
    const linked = new Set([...ed.querySelectorAll('[data-unlink]')].map(b => b.dataset.unlink));
    try {
      const rows = await api(`/api/options/${ed.dataset.ref.replace('.', '/')}?q=${encodeURIComponent(input.value)}`);
      const free = rows.filter(r => !linked.has(String(r.id)));
      box.innerHTML = free.length ? free.map(r => `<button type="button" data-link-pick="${esc(r.id)}">${esc(r.label ?? '#' + r.id)}</button>`).join('') : '<span class="empty">No matching records</span>';
      box.hidden = false;
    } catch (err) { toast(err.message, true); }
  }, 150);
});
document.addEventListener('focusin', e => { if (e.target.closest('[data-link-search]')) e.target.dispatchEvent(new Event('input', { bubbles: true })); });

// ---- views: saved filters, sorts, field order/visibility/widths; grid or gallery ---------------
// The current view's config lives in state.view.config; every change is saved to tabella.views (debounced),
// so views are shared and survive reloads. A table with no saved views gets one the first time it changes.
let saveTimer;
const OP_LABELS = { contains: 'contains', not_contains: 'does not contain', is: 'is', is_not: 'is not', empty: 'is empty', not_empty: 'is not empty', gt: 'is greater than', lt: 'is less than', has: 'has', has_not: 'does not have' , duplicate: 'has duplicates' };
const DATE_OP_LABELS = { gt: 'is after', lt: 'is before' };
const GROUPABLE = ['single_select', 'text', 'boolean', 'number', 'date', 'fk', 'email', 'url', 'person', 'currency', 'created_by', 'modified_by'];
const SORTABLE_KINDS = ['votes', 'text', 'long_text', 'single_select', 'number', 'date', 'timestamp', 'boolean', 'fk', 'email', 'url', 'person', 'currency', 'formula'];
const cfg = () => state.view.config;
function viewColumns(t) {
  const c = cfg(), order = c.order || [];
  const pos = name => { const i = order.indexOf(name); return i < 0 ? 10000 + t.columns.findIndex(x => x.name === name) : i; };
  return t.columns.filter(col => !col.hidden).sort((a, b) => (a.name === t.displayColumn ? -1 : b.name === t.displayColumn ? 1 : pos(a.name) - pos(b.name)));
}
const isHidden = name => (cfg().hidden || []).includes(name);
async function saveView() {
  const t = table();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      if (state.view.id) state.view = { ...state.view, ...(await api(`/api/views/${state.view.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ config: cfg() }) })) };
      else {
        const created = await api(`/api/views/${t.key.replace('.', '/')}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: state.view.name, type: state.view.type, config: cfg() }) });
        state.views = [created]; state.view = created; renderViewTabs();
      }
      const i = state.views.findIndex(v => v.id === state.view.id); if (i >= 0) state.views[i] = state.view;
    } catch (e) { toast('View not saved: ' + e.message, true); }
  }, 400);
}
function viewChanged({ rebuild = false } = {}) { saveView(); renderToolbarCounts(); if (rebuild) buildGrid().then(() => refresh()); else refresh(); }

// Dragging a record by its number puts it in the table's own order, which everyone sees. Only while that order is
// what shows (no sort, no groups), for people who can change the table, and with a mouse: a touch there swipes.
let lastDrag = 0;
const canDragRows = t => !!t.canOrder && !(cfg().sort || []).length && !t.columns.some(c => c.name === cfg().groupBy && GROUPABLE.includes(c.kind)) && matchMedia('(pointer: fine)').matches;
async function rowDragged(t, row) {
  lastDrag = Date.now();
  const at = r => r ? r.getData()[t.idColumn] : undefined, prev = at(row.getPrevRow()), next = at(row.getNextRow());
  if (prev === undefined && next === undefined) return;
  try {
    await api(`/api/order/${t.key.replace('.', '/')}/${encodeURIComponent(at(row))}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(prev !== undefined ? { after: prev } : { before: next }) });
    saveStatus('Order saved'); await refresh();
  } catch (e) { toast(e.message, true); refresh(); }
}
function columnsFor(t) {
  const cols = [{ title: '', field: '__open', rowHandle: canDragRows(t), cssClass: canDragRows(t) ? 'can-drag' : '', width: 56, minWidth: 56, headerSort: false, resizable: false, frozen: true,
    formatter: cell => `<button class="row-open" aria-label="Open record"${canDragRows(t) ? ' title="Click to open, drag to move"' : ''}><span class="row-number">${String(cell.getRow().getPosition() || '').padStart(2, '0')}</span><span class="row-arrow">↗</span></button>`,
    cellClick: (e, cell) => t.idColumn && Date.now() - lastDrag > 400 && openRecord(t.key, cell.getRow().getData()[t.idColumn]) }];
  const sort = cfg().sort || [];
  for (const c of viewColumns(t)) {
    if (isHidden(c.name)) continue;
    const s = sort.find(x => x.column === c.name);
    cols.push({ title: `<span class="field-icon">${c.ai ? '✨' : ICONS[c.kind] || '·'}</span> ${esc(c.label)}${c.description ? ` <span class="field-info" title="${esc(c.description)}" aria-label="${esc(c.description)}">ⓘ</span>` : ''}${s ? ` <span class="sort-mark">${s.dir === 'desc' ? '↓' : '↑'}</span>` : ''}${c.editable || t.readOnlyReason || ['button', 'votes'].includes(c.kind) ? '' : ' <span class="lock-icon" title="Read-only field">🔒︎</span>'}`,
      field: c.name, width: Math.max(cfg().widths?.[c.name] || c.width || WIDTHS[c.kind] || 160, 96), minWidth: 60, frozen: cols.length <= (cfg().frozen ?? 1), // the first N fields stay put when scrolling sideways (cols already holds the row opener)
      hozAlign: c.kind === 'number' ? 'right' : c.kind === 'boolean' ? 'center' : 'left', headerSort: false,
      headerMenu: fieldMenu(t, c), headerContextMenu: fieldMenu(t, c), // the ▾ button and a right-click open the same menu
      headerClick: SORTABLE_KINDS.includes(c.kind) ? (e, column) => { if (e.target.closest('.tabulator-col-resize-handle')) return; cycleSort(column.getField()); } : undefined,
      formatter: formatter(c), ...editorFor(c), cssClass: 'k-' + c.kind,
      bottomCalc: () => '', bottomCalcFormatter: () => summaryCell(c) }); // the summary bar (public/colors.js)
  }
  return cols;
}
// Field menu: everyone may hide a field in the view; builders also rename, describe, edit options, change type and
// delete. Structure changes apply only to tables made in Tabella. No items, no menu.
function fieldMenu(t, c) {
  const hide = c.name === t.displayColumn ? [] : [{ label: '◌ Hide field', action: () => hideField(c.name) }];
  if (c.ai && c.editable && !t.readOnlyReason) hide.unshift({ label: '✨ Generate for empty records', action: () => generateEmpty(t, c) });
  if (!canBuildIn(t.schema)) return hide.length ? hide : undefined;
  const items = [...hide, ...(hide.length ? [{ separator: true }] : []), { label: '✎ Rename field…', action: () => fieldAction(t, c, 'rename') }, { label: 'ⓘ Describe…', action: () => fieldAction(t, c, 'describe') }];
  if (c.ai) items.push({ label: '✨ Edit prompt…', action: () => fieldAction(t, c, 'prompt') });
  if (['single_select', 'multiple_select'].includes(c.kind)) items.push({ label: '◉ Edit options…', action: () => fieldAction(t, c, 'options') });
  if (t.made && !['link', 'formula', 'fk', 'file', 'people', 'button', 'lookup', 'rollup', 'count', 'created_time', 'modified_time', 'created_by', 'modified_by', 'autonumber', 'votes'].includes(c.kind) && c.name !== t.idColumn) items.push({ label: '⇄ Change type…', action: () => fieldAction(t, c, 'type') });
  if (c.kind === 'button') items.push({ label: '▸ Edit button…', action: () => openFieldDialog({ mode: 'button', column: c }) });
  if ((t.made || c.name.startsWith('calc:')) && c.name !== t.displayColumn) items.push({ separator: true }, { label: '<span class="danger-text">✕ Delete field…</span>', action: () => fieldAction(t, c, 'delete') });
  return items;
}
// AI fields: fill one record's field, or every record in the view whose field is empty, one after another.
const generate = (t, c, id) => api(`/api/ai/${t.key.replace('.', '/')}/${encodeURIComponent(id)}/${encodeURIComponent(c.name)}`, { method: 'POST' });
async function generateEmpty(t, c) {
  await refresh({ quiet: true }); // what the records hold now, not when the grid last loaded
  const ids = state.rows.filter(r => r[c.name] == null || r[c.name] === '').map(r => r[t.idColumn]);
  if (!ids.length) return toast(`Every record here already has ${c.label}.`);
  if (ids.length > 5 && !confirm(`Ask the AI to write ${c.label} for ${ids.length} records? That is ${ids.length} calls to the AI service.`)) return;
  let done = 0;
  for (const id of ids) {
    toast(`Writing ${c.label}: ${done + 1} of ${ids.length}…`);
    try { await generate(t, c, id); done++; } catch (e) { toast(`Stopped after ${done} of ${ids.length}: ${e.message}`, true); break; }
  }
  if (done === ids.length) toast(`Wrote ${c.label} for ${done} record${done === 1 ? '' : 's'}`);
  await refresh({ quiet: true });
}
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-ai-generate]'); if (!b) return;
  const form = $('#record-form'), t = state.catalog.tables[form.dataset.table], c = t?.columns.find(x => x.name === b.dataset.aiGenerate); if (!c) return;
  b.disabled = true; b.textContent = '✨ Writing…';
  try { await generate(t, c, form.dataset.id); openRecord(t.key, form.dataset.id); toast(`${c.label} written`); refresh({ quiet: true }); }
  catch (err) { toast(err.message, true); b.disabled = false; b.textContent = '✨ Generate'; }
});
// Hide a field in the current view only (the Fields panel shows it again).
function hideField(name) {
  cfg().hidden = [...new Set([...(cfg().hidden || []), name])]; saveView(); renderToolbarCounts(); buildGrid().then(() => refresh({ quiet: true }));
  toast('Hidden in this view. Fields shows it again.');
}
async function fieldAction(t, c, what) {
  const url = `/api/tables/${t.key.replace('.', '/')}/fields/${encodeURIComponent(c.name)}`;
  const send = (method, data) => api(url, { method, headers: { 'Content-Type': 'application/json' }, body: data ? JSON.stringify(data) : undefined });
  try {
    if (what === 'rename') { const label = prompt('Rename field', c.label); if (!label?.trim() || label === c.label) return; await send('PATCH', { label }); }
    if (what === 'describe') { const text = prompt(`What is “${c.label}” for? Shown beside its name (leave empty for none).`, c.description || ''); if (text == null) return; await send('PATCH', { description: text }); }
    if (what === 'prompt') { const text = prompt('What should the AI write? Name fields in {braces}.', c.ai.prompt); if (text == null || text === c.ai.prompt) return; await send('PATCH', { prompt: text }); }
    if (what === 'options') { const text = prompt('Options, separated by commas', (c.options || []).map(o => o.value).join(', ')); if (text == null) return; await send('PATCH', { options: text.split(',') }); }
    if (what === 'type') return openFieldDialog({ mode: 'type', column: c });
    if (what === 'delete') {
      if (!confirm(`Delete the field “${c.label}” from ${t.label}?\n\nThis removes the ${c.kind === 'link' ? 'links between the two tables' : 'column and every value in it'} from PostgreSQL. It cannot be undone here.`)) return;
      await send('DELETE');
    }
    await reloadCatalog(); toast('Field updated'); await showTable(t.key);
  } catch (e) { toast(e.message, true); }
}
// Clicking a header cycles that column: ascending, descending, off.
function cycleSort(name) {
  const cur = (cfg().sort || []).find(s => s.column === name);
  cfg().sort = !cur ? [{ column: name, dir: 'asc' }] : cur.dir === 'asc' ? [{ column: name, dir: 'desc' }] : [];
  syncSortSelect(); viewChanged({ rebuild: true });
}
function syncGroupSelect() {
  const t = table(), opts = viewColumns(t).filter(c => GROUPABLE.includes(c.kind));
  $('#group').innerHTML = '<option value="">No grouping</option>' + opts.map(c => `<option value="${esc(c.name)}">Group: ${esc(c.label)}</option>`).join('');
  $('#group').value = opts.some(c => c.name === cfg().groupBy) ? cfg().groupBy : '';
  $('#group-wrap').hidden = state.view.type !== 'grid';
}
$('#group').addEventListener('change', () => { cfg().groupBy = $('#group').value || undefined; saveView(); buildGrid().then(() => refresh()); });
function syncSortSelect() { const s = (cfg().sort || [])[0]; $('#sort').value = s ? `${s.column}:${s.dir}` : ''; }

// Rows follow the person's spacing and text size (My account → Appearance).
function rowHeight() {
  const h = document.documentElement, scale = parseFloat(getComputedStyle(h).getPropertyValue('--text-scale')) || 1;
  const own = { short: 32, medium: 46, tall: 78, extra: 124 }[cfg().rowHeight]; // this view's own choice wins over the person's spacing
  if (own) return Math.round(own * Math.max(1, scale));
  return Math.round(({ compact: 30, roomy: 52 }[h.dataset.density] || 38) * Math.max(1, scale));
}
// Grid changes run one after another, and the grid is never torn down in the middle of one (buildGrid waits).
let gridBusy = Promise.resolve();
function gridOp(fn) { const g = grid; gridBusy = gridBusy.then(() => (g && g === grid ? fn(g) : undefined)).catch(() => {}); return gridBusy; }
async function refresh({ quiet = false } = {}) {
  const t = table(), seq = ++state.request;
  if (!quiet) state.galleryShown = GALLERY_STEP;
  const params = new URLSearchParams({ q: $('#search').value, sort: JSON.stringify(cfg().sort || []), filters: JSON.stringify(cfg().filters || []), match: cfg().match || 'and' });
  try {
    // The first page shows at once; the rest follow in the background, page by page, until the table is complete.
    const first = await api(`${rowsUrl(t.key)}?${params}&limit=1000`);
    if (seq !== state.request) return;
    let rows = first.rows, next = first.next;
    const narrowed = $('#search').value || activeFilters().length;
    const count = () => { const n = rows.length; $('#record-count').textContent = next !== null ? `Loading ${n.toLocaleString()} of ${first.matching.toLocaleString()}…` : `${n.toLocaleString()} record${n === 1 ? '' : 's'}${narrowed ? ` of ${first.total.toLocaleString()}` : ''}`; };
    const show = async (all, firstPage) => {
      state.rows = all;
      if (state.view.type === 'grid') {
        if (!firstPage) return; // later pages are appended below
        if (quiet && next === null) await gridOp(g => g.updateOrAddData(all).then(() => { const ids = new Set(all.map(r => r[t.idColumn])); g.getRows().filter(r => !ids.has(r.getData()[t.idColumn])).forEach(r => r.delete()); }));
        else await gridOp(g => g.replaceData(all));
      } else drawView();
    };
    await show(rows, true); count();
    if (state.view.type === 'grid') loadSummary(); // the summary bar follows the same search and filters
    while (next !== null) {
      const page = await api(`${rowsUrl(t.key)}?${params}&offset=${next}&limit=5000`);
      if (seq !== state.request) return;
      rows = rows.concat(page.rows); next = page.next;
      if (state.view.type === 'grid') await gridOp(g => g.addData(page.rows)); else await show(rows, false);
      state.rows = rows; count();
    }
  } catch (e) { if (!quiet) { toast(e.message, true); $('#record-count').textContent = 'Unable to load records'; } }
}
// ---- kanban: one column per option of a single-select field; drag a card to change it ----
function boardFields(t, exclude) { return viewColumns(t).filter(c => !isHidden(c.name) && c.name !== t.displayColumn && !exclude.includes(c.name) && c.kind !== 'file').slice(0, 3); }
function card(t, r, fields) {
  const rows = fields.map(c => { const v = cardValue(c, r); return v ? `<div class="card-field"><span>${esc(c.label)}</span><div>${v}</div></div>` : ''; }).join('');
  return `<div class="kcard"${tintAttr(r)} draggable="${!t.readOnlyReason}" data-id="${esc(r[t.idColumn])}"><b>${esc(r[t.displayColumn] ?? 'Untitled')}</b>${rows}</div>`;
}
const KANBAN_CAP = 200, GALLERY_STEP = 300; // cards drawn at once; the rest are a search, a filter or a click away
// Every view that isn't the grid draws itself from state.rows.
const BOARD_VIEWS = ['kanban', 'calendar', 'form', 'timeline', 'gantt'];
function drawView() { ({ kanban: renderKanban, calendar: renderCalendar, form: renderForm, timeline: renderTimeline, gantt: renderTimeline }[state.view.type] || renderGallery)(); }
function renderKanban() {
  const t = table(), g = t.columns.find(c => c.name === cfg().groupBy) || t.columns.find(c => c.kind === 'single_select');
  if (!g) { $('#board').innerHTML = '<div class="empty-state"><h3>Add a single-select field to group by</h3></div>'; return; }
  const groups = [...(g.options || []).map(o => o.value), ...new Set(state.rows.map(r => r[g.name]).filter(v => v && !(g.options || []).some(o => o.value === v)))];
  const fields = boardFields(t, [g.name]);
  const col = (value, label) => { const rows = state.rows.filter(r => (r[g.name] || '') === value);
    return `<section class="kcol" data-value="${esc(value)}"><header>${value ? chip(g.options, value) : `<span class="opt c-gray">${esc(label)}</span>`}<small>${rows.length.toLocaleString()}</small></header><div class="kcards">${rows.slice(0, KANBAN_CAP).map(r => card(t, r, fields)).join('')}${rows.length > KANBAN_CAP ? `<p class="panel-note kmore">${(rows.length - KANBAN_CAP).toLocaleString()} more. Search or filter to narrow.</p>` : ''}</div></section>`; };
  $('#board').innerHTML = `<div class="board-bar"><label>Group by <select data-board="groupBy">${t.columns.filter(c => c.kind === 'single_select').map(c => `<option value="${esc(c.name)}"${c.name === g.name ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</select></label></div>
<div class="kanban">${state.rows.some(r => !r[g.name]) ? col('', 'No ' + g.label) : ''}${groups.map(v => col(v, v)).join('')}</div>`;
}
// ---- calendar: a month of days; records sit on their date; drag one to another day to move it ----
function renderCalendar() {
  const t = table(), dateCols = t.columns.filter(c => ['date', 'timestamp', 'created_time', 'modified_time'].includes(c.kind));
  const d = t.columns.find(c => c.name === cfg().dateField) || dateCols[0];
  if (!d) { $('#board').innerHTML = '<div class="empty-state"><h3>Add a date field to see a calendar</h3></div>'; return; }
  const now = new Date(), [y, m] = (cfg().month || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`).split('-').map(Number);
  const first = new Date(y, m - 1, 1), start = new Date(first); start.setDate(1 - ((first.getDay() + (prefs().week_start === 'sunday' ? 0 : 6)) % 7)); // the week starts on the person's chosen day
  const iso = dt => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  const byDay = {};
  for (const r of state.rows) { const v = r[d.name]; if (v) (byDay[String(v).slice(0, 10)] ||= []).push(r); }
  const editable = d.editable && !t.readOnlyReason;
  const cells = Array.from({ length: 42 }, (_, i) => { const dt = new Date(start); dt.setDate(start.getDate() + i); const key = iso(dt);
    return `<div class="cday${dt.getMonth() !== m - 1 ? ' other' : ''}${key === iso(now) ? ' today' : ''}" data-day="${key}"><span class="dnum">${dt.getDate()}</span>${(byDay[key] || []).map(r => `<div class="cev"${tintAttr(r)} draggable="${editable}" data-id="${esc(r[t.idColumn])}">${esc(r[t.displayColumn] ?? 'Untitled')}</div>`).join('')}</div>`; }).join('');
  const undated = state.rows.filter(r => !r[d.name]).length;
  $('#board').innerHTML = `<div class="board-bar"><button class="tool-button" data-month="-1" aria-label="Previous month">‹</button><h3>${first.toLocaleString(undefined, { month: 'long', year: 'numeric' })}</h3><button class="tool-button" data-month="1" aria-label="Next month">›</button><button class="subtle" data-month="0">Today</button>
<label>Date field <select data-board="dateField">${dateCols.map(c => `<option value="${esc(c.name)}"${c.name === d.name ? ' selected' : ''}>${esc(c.label)}</option>`).join('')}</select></label>${undated ? `<span class="panel-note">${undated} without a date</span>` : ''}</div>
<div class="calendar"><div class="cdow">${(prefs().week_start === 'sunday' ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']).map(x => `<span>${x}</span>`).join('')}</div><div class="cgrid">${cells}</div></div>`;
}
// ---- form view: a clean form for adding records; the Fields menu chooses which fields it asks for ----
function renderForm() {
  if ($('#board .rform') && $('#board .rform').dataset.table === state.table && $('#board .rform').dataset.view === String(state.view.id)) return; // keep what someone is typing
  const t = table(), fields = viewColumns(t).filter(c => (c.editable || (c.kind === 'file' && !t.readOnlyReason)) && !isHidden(c.name));
  const input = c => {
    const n = `name="${esc(c.name)}" data-kind="${c.kind}"`;
    if (c.kind === 'file') return `<input type="file" multiple data-form-files="${esc(c.name)}">`;
    if (c.kind === 'long_text') return `<textarea ${n} rows="4"></textarea>`;
    if (c.kind === 'boolean') return `<input type="checkbox" ${n}>`;
    if (c.kind === 'date') return `<input type="date" ${n}>`;
    if (['number', 'currency'].includes(c.kind)) return `<input inputmode="decimal" ${n}>`;
    if (c.kind === 'email') return `<input type="email" ${n}>`;
    if (c.kind === 'url') return `<input type="url" ${n} placeholder="https://">`;
    if (c.kind === 'person') return `<select ${n}><option value="">—</option>${personOptions()}</select>`;
    if (c.kind === 'people') return `<div class="rform-checks" ${n}>${(state.people || []).map(p => `<label class="check"><input type="checkbox" value="${esc(p.email.toLowerCase())}">${esc(p.name || p.email)}</label>`).join('')}</div>`;
    if (c.kind === 'single_select') return `<select ${n}><option value="">—</option>${(c.options || []).map(o => `<option>${esc(o.value)}</option>`).join('')}</select>`;
    if (c.kind === 'multiple_select') return `<div class="rform-checks" ${n}>${(c.options || []).map(o => `<label class="check"><input type="checkbox" value="${esc(o.value)}">${chip(c.options, o.value)}</label>`).join('')}</div>`;
    return `<input ${n}>`;
  };
  $('#board').innerHTML = `${state.view.id ? '<div id="form-share"></div>' : ''}<form class="rform" data-table="${esc(t.key)}" data-view="${esc(state.view.id ?? '')}"><h2>${esc(state.view.name)}</h2>${cfg().intro ? `<p class="panel-note">${esc(cfg().intro)}</p>` : ''}
${fields.map(c => `<label class="rform-field">${esc(c.label)}${c.notNull ? ' <span class="req">*</span>' : ''}${input(c)}</label>`).join('') || '<p class="panel-empty">This table has no fields you can fill in.</p>'}
<div class="form-notice error" id="rform-error" hidden></div><div class="form-actions"><button class="primary" type="submit">Submit</button></div></form>`;
  if (state.view.id) shareBar();
}
// Public link for a form view: administrators only, and only while public forms are allowed in Settings.
async function shareBar() {
  const box = $('#form-share'); if (!box) return;
  const viewId = state.view.id, s = await api(`/api/forms/${viewId}`).catch(() => null);
  if (!s || !s.canShare || $('#form-share') !== box) { box.remove(); return; }
  const mail = await api(`/api/forms/${viewId}/email`).catch(() => ({ ready: false, sent: [] }));
  const mailHtml = `<div class="form-mail">${mail.ready ? `<button class="tool-button" data-share="email">✉ Send by email…</button><span class="panel-note">They reply with their answers, and each reply becomes a record. For people who can’t open Tabella.${mail.sent.length ? ` Sent ${mail.sent.length} so far; ${mail.sent.reduce((n, x) => n + x.uses, 0)} answered${mail.sent.some(x => x.refused) ? `, ${mail.sent.reduce((n, x) => n + x.refused, 0)} turned away (last: ${esc(mail.sent.find(x => x.refused).last_refused || '')})` : ''}.` : ''}</span>` : '<span class="panel-note">To email this form to people who can’t open Tabella, set up the mailbox in <a href="/admin/settings#mailbox-panel">Settings</a>.</span>'}</div>`;
  const sendByEmail = async () => {
    const to = prompt('Send this form to (addresses, separated by commas):'); if (!to?.trim()) return;
    const note = prompt('A line to put at the top of the email (optional):', '') ?? '';
    const r = await api(`/api/forms/${viewId}/email`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, note }) });
    toast(`Sent to ${r.sent} ${r.sent === 1 ? 'person' : 'people'}`); shareBar();
  };
  if (!s.allowed && !s.link) { box.className = 'form-share'; box.innerHTML = '<span class="panel-note">Public links for forms are off. Allow them in <a href="/admin/settings">Settings</a>.</span>' + mailHtml; box.onclick = e => { if (e.target.closest('[data-share=email]')) sendByEmail().catch(err => toast(err.message, true)); }; return; }
  box.className = 'form-share';
  box.innerHTML = s.link
    ? `<b>Public link</b><input readonly value="${esc(s.link.url)}" aria-label="Public form link"><button class="tool-button" data-share="copy">Copy</button><button class="tool-button" data-share="update" title="Use the form’s current fields">Update fields</button><button class="subtle danger-text" data-share="stop">Stop sharing</button><span class="panel-note">${s.link.submissions} submission${s.link.submissions === 1 ? '' : 's'}${s.allowed ? '' : ' · public forms are off in Settings, so the link is closed'}</span>`
    : `<span class="panel-note">Anyone with a public link can add records through this form, without an account. They can’t see anything.</span><button class="tool-button" data-share="update">Share publicly…</button>`;
  box.innerHTML += mailHtml;
  box.onclick = async e => {
    const b = e.target.closest('[data-share]'); if (!b) return;
    try {
      if (b.dataset.share === 'email') return await sendByEmail();
      if (b.dataset.share === 'copy') { await navigator.clipboard.writeText(box.querySelector('input').value).catch(() => {}); toast('Link copied'); return; }
      if (b.dataset.share === 'stop') { if (!confirm('Stop sharing this form? The link stops working at once.')) return; await api(`/api/forms/${viewId}`, { method: 'DELETE' }); toast('Link switched off'); }
      else { const r = await api(`/api/forms/${viewId}`, { method: 'PUT' }); toast(`Shared with ${r.fields.length} field${r.fields.length === 1 ? '' : 's'}`); }
      shareBar();
    } catch (err) { toast(err.message, true); }
  };
}
$('#board').addEventListener('submit', async e => {
  const form = e.target.closest('.rform'); if (!form) return; e.preventDefault();
  const t = table(), values = {};
  for (const el of form.querySelectorAll('[data-kind]')) {
    const k = el.dataset.kind, name = el.getAttribute('name');
    const v = k === 'boolean' ? el.checked : k === 'multiple_select' || k === 'people' ? [...el.querySelectorAll('input:checked')].map(x => x.value) : el.value;
    if (v === '' || (Array.isArray(v) && !v.length) || (k === 'boolean' && !v)) continue;
    values[name] = v;
  }
  const btn = form.querySelector('button[type=submit]'); btn.disabled = true; $('#rform-error').hidden = true;
  try {
    const row = await api(rowsUrl(t.key), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values }) });
    for (const el of form.querySelectorAll('[data-form-files]')) { // files go to the record once it exists
      if (!el.files.length) continue;
      const fd = new FormData(); for (const f of el.files) fd.append('file', f);
      await api(`/api/files/${t.key.replace('.', '/')}/${encodeURIComponent(row[t.idColumn])}/${encodeURIComponent(el.dataset.formFiles)}`, { method: 'POST', body: fd });
    }
    form.reset(); toast('Thanks, added'); saveStatus('Saved to PostgreSQL');
  }
  catch (err) { $('#rform-error').textContent = err.message; $('#rform-error').hidden = false; }
  finally { btn.disabled = false; }
});
$('#board').addEventListener('change', e => { const s = e.target.closest('[data-board]'); if (!s) return; cfg()[s.dataset.board] = s.value; saveView(); drawView(); });
$('#board').addEventListener('click', e => {
  const mb = e.target.closest('[data-month]');
  if (mb) { const now = new Date(); let [y, m] = (cfg().month || `${now.getFullYear()}-${now.getMonth() + 1}`).split('-').map(Number); if (mb.dataset.month === '0') { y = now.getFullYear(); m = now.getMonth() + 1; } else { m += Number(mb.dataset.month); if (m < 1) { m = 12; y--; } if (m > 12) { m = 1; y++; } } cfg().month = `${y}-${String(m).padStart(2, '0')}`; saveView(); renderCalendar(); return; }
  const it = e.target.closest('.kcard, .cev'); if (it) openRecord(state.table, it.dataset.id);
});
let dragId = null;
$('#board').addEventListener('dragstart', e => { const it = e.target.closest('.kcard, .cev'); if (!it) return; dragId = it.dataset.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', dragId); it.classList.add('dragging'); });
$('#board').addEventListener('dragend', e => { e.target.closest('.kcard, .cev')?.classList.remove('dragging'); document.querySelectorAll('.drop-over').forEach(x => x.classList.remove('drop-over')); });
$('#board').addEventListener('dragover', e => { const z = e.target.closest('.kcol, .cday'); if (!z || dragId == null) return; e.preventDefault(); document.querySelectorAll('.drop-over').forEach(x => x !== z && x.classList.remove('drop-over')); z.classList.add('drop-over'); });
$('#board').addEventListener('drop', async e => {
  const z = e.target.closest('.kcol, .cday'); if (!z || dragId == null) return; e.preventDefault();
  const t = table(), row = state.rows.find(r => String(r[t.idColumn]) === String(dragId)); dragId = null;
  const field = state.view.type === 'kanban' ? (t.columns.find(c => c.name === cfg().groupBy) || t.columns.find(c => c.kind === 'single_select')).name : (t.columns.find(c => c.name === cfg().dateField) || t.columns.find(c => c.kind === 'date')).name;
  const value = state.view.type === 'kanban' ? (z.dataset.value || null) : z.dataset.day;
  if (!row || String(row[field] ?? '').slice(0, 10) === String(value ?? '')) return;
  try {
    const updated = await api(`${rowsUrl(t.key)}/${encodeURIComponent(row[t.idColumn])}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ changes: { [field]: value }, expected: { [field]: row[field] ?? null } }) });
    Object.assign(row, updated); saveStatus('Saved to PostgreSQL'); toast('Moved');
  } catch (err) { toast(err.message, true); await refresh(); return; }
  drawView();
});

function cardValue(c, r) {
  const v = r[c.name];
  if (c.kind === 'button') return buttonHtml(table(), c, r[table().idColumn]);
  if (c.kind === 'votes') return voteHtml(table(), c, r);
  if (v == null || v === '' || (Array.isArray(v) && !v.length)) return '';
  if (c.kind === 'single_select') return chip(c.options, v);
  if (c.kind === 'person') return personChip(v);
  if (c.kind === 'people') return Array.isArray(v) ? `<span class="chips people">${v.map(personChip).join('')}</span>` : '';
  if (c.kind === 'multiple_select') return Array.isArray(v) ? `<span class="chips">${v.map(x => chip(c.options, x)).join('')}</span>` : esc(v);
  if (c.kind === 'link') return `<span class="link-chips">${v.map(x => `<span class="link-chip">${esc(x.label)}</span>`).join('')}</span>`;
  if (c.kind === 'fk') return `<span class="link-chip">${esc(r['label:' + c.name] ?? v)}</span>`;
  if (c.kind === 'boolean') return v ? '✓' : '✕';
  if (c.kind === 'file' || c.kind === 'json') return '';
  if (c.kind === 'date') return esc(fmtDate(v));
  if (c.kind === 'currency') return money(v);
  return esc(v);
}
function renderGallery() {
  const t = table();
  const cover = t.columns.find(c => c.name === cfg().cover) || t.columns.find(c => c.kind === 'file' && !c.hidden);
  const fields = viewColumns(t).filter(c => !isHidden(c.name) && c.name !== t.displayColumn && c.name !== cover?.name && c.kind !== 'file').slice(0, 5);
  const shown = state.galleryShown || GALLERY_STEP;
  $('#gallery').innerHTML = state.rows.length ? state.rows.slice(0, shown).map(r => {
    const files = r[cover?.name] || [];
    const f = files.find(x => x.local && (x.is_image || /^image\//.test(x.mime_type || '')));
    const rows = fields.map(c => { const v = cardValue(c, r); return v ? `<div class="card-field"><span>${esc(c.label)}</span><div>${v}</div></div>` : ''; }).join('');
    return `<button class="gallery-card"${tintAttr(r)} data-id="${esc(r[t.idColumn])}"><div class="card-image">${f ? `<img src="/files/card_cover/${encodeURIComponent(f.name)}" alt="" loading="lazy">` : `<span class="card-placeholder">${files.length ? 'No preview' : 'No photo'}</span>`}<span class="card-expand">↗</span></div><div class="card-body"><h3>${esc(r[t.displayColumn] ?? 'Untitled')}</h3>${rows}</div></button>`;
  }).join('') + (state.rows.length > shown ? `<button class="tool-button gallery-more" data-more>Show ${Math.min(GALLERY_STEP, state.rows.length - shown).toLocaleString()} more of ${(state.rows.length - shown).toLocaleString()}</button>` : '') : '<div class="empty-state"><span>⌕</span><h3>No records found</h3><p>Try a different search or filter.</p></div>';
}
$('#gallery').addEventListener('click', e => { if (e.target.closest('[data-more]')) { state.galleryShown = (state.galleryShown || GALLERY_STEP) + GALLERY_STEP; renderGallery(); } });
$('#gallery').addEventListener('click', e => { const card = e.target.closest('.gallery-card'); if (card) openRecord(state.table, card.dataset.id); });

// ---- view tabs ----
function renderViewTabs() {
  $('#view-tabs').innerHTML = state.views.map(v => `<button class="view-tab${v === state.view || v.id === state.view.id ? ' selected' : ''}" role="tab" aria-selected="${v.id === state.view.id}" data-view="${esc(v.id ?? '')}" title="Double-click to rename"><span>${{ gallery: '▧', kanban: '▥', calendar: '▤', form: '✎', timeline: '▭', gantt: '☰' }[v.type] || '▦'}</span> ${esc(v.name)}</button>`).join('')
    + `<button class="view-tab view-new" id="view-new" title="Make a new view of this table: grid, gallery, board, calendar, timeline, Gantt or form">＋ New view</button><button class="view-tab view-menu" id="view-menu" aria-label="View options" title="View options">⋯</button>`;
}
$('#view-tabs').addEventListener('click', e => {
  const b = e.target.closest('[data-view]');
  if (b) { const v = state.views.find(x => String(x.id ?? '') === b.dataset.view); if (v && v !== state.view) openView(v); return; }
  const m = e.target.closest('#view-menu,#view-new'); if (m) toggleViewMenu(m);
});
$('#view-tabs').addEventListener('dblclick', e => { const b = e.target.closest('[data-view]'); if (b) renameView(); });
// "＋ New view" lists the kinds of view this table can have; "⋯" acts on the current view.
function toggleViewMenu(button) {
  const m = $('#view-menu-panel'), kind = button.id === 'view-new' ? 'new' : 'view';
  m.hidden = !m.hidden && m.dataset.kind === kind ? true : false; m.dataset.kind = kind;
  if (m.hidden) return;
  m.style.left = button.offsetLeft + 'px';
  const t = table(), dates = t.columns.some(c => ['date', 'timestamp', 'created_time', 'modified_time'].includes(c.kind));
  m.innerHTML = kind === 'new'
    ? '<button data-action="new-grid">▦ Grid</button>'
      + (t.columns.some(c => c.kind === 'file') ? '<button data-action="new-gallery">▧ Gallery</button>' : '')
      + (t.columns.some(c => c.kind === 'single_select' && c.editable !== undefined) ? '<button data-action="new-kanban">▥ Kanban board</button>' : '')
      + (dates ? '<button data-action="new-calendar">▤ Calendar</button><button data-action="new-timeline">▭ Timeline</button><button data-action="new-gantt">☰ Gantt</button>' : '')
      + (t.canInsert ? '<button data-action="new-form">✎ Form</button>' : '')
    : `<button data-action="duplicate">⧉ Duplicate “${esc(state.view.name)}”</button><button data-action="rename">✎ Rename “${esc(state.view.name)}”</button>${state.view.id && state.views.length > 1 ? `<button data-action="delete" class="danger-text">✕ Delete “${esc(state.view.name)}”</button>` : ''}`;
}
document.addEventListener('click', async e => {
  const a = e.target.closest('#view-menu-panel [data-action]');
  if (!a) { if (!e.target.closest('#view-menu-panel,#view-menu,#view-new')) $('#view-menu-panel').hidden = true; return; }
  $('#view-menu-panel').hidden = true;
  const t = table(), action = a.dataset.action;
  try {
    if (action === 'rename') return renameView();
    if (action === 'delete') {
      if (!confirm(`Delete the view “${state.view.name}”? Only the view goes; no records are changed.`)) return;
      await api(`/api/views/${state.view.id}`, { method: 'DELETE' });
      state.views = state.views.filter(v => v.id !== state.view.id); return openView(state.views[0]);
    }
    const type = { 'new-gallery': 'gallery', 'new-grid': 'grid', 'new-kanban': 'kanban', 'new-calendar': 'calendar', 'new-form': 'form', 'new-timeline': 'timeline', 'new-gantt': 'gantt' }[action] || state.view.type;
    const name = prompt('Name the new view', action === 'duplicate' ? state.view.name + ' copy' : { gallery: 'Gallery', kanban: 'Board', calendar: 'Calendar', form: 'Form', timeline: 'Timeline', gantt: 'Gantt' }[type] || 'Grid');
    if (!name) return;
    if (!state.view.id) { clearTimeout(saveTimer); state.views = [await api(`/api/views/${t.key.replace('.', '/')}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: state.view.name, type: state.view.type, config: cfg() }) })]; }
    const config = action === 'duplicate' ? structuredClone(cfg()) : {};
    if (type === 'kanban') config.groupBy = t.columns.find(c => c.kind === 'single_select')?.name;
    if (type === 'timeline' || type === 'gantt') { const dates = t.columns.filter(c => c.kind === 'date'); config.startField = dates[0]?.name; config.endField = (dates[1] || dates[0])?.name; if (type === 'timeline') config.groupBy = t.columns.find(c => c.kind === 'single_select')?.name; delete config.filters; }
    if (type === 'calendar') config.dateField = t.columns.find(c => c.kind === 'date')?.name || t.columns.find(c => ['timestamp', 'created_time', 'modified_time'].includes(c.kind))?.name;
    const v = await api(`/api/views/${t.key.replace('.', '/')}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, type, config }) });
    state.views.push(v); openView(v);
  } catch (err) { toast(err.message, true); }
});
async function renameView() {
  const name = prompt('Rename view', state.view.name);
  if (!name || name === state.view.name) return;
  state.view.name = name.trim();
  if (state.view.id) { try { await api(`/api/views/${state.view.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: state.view.name }) }); } catch (e) { toast(e.message, true); } }
  else saveView();
  renderViewTabs();
}
async function openView(v) {
  state.view = v; v.config ||= {};
  remember('view:' + state.table, String(v.id ?? ''));
  renderViewTabs(); syncSortSelect(); syncGroupSelect(); renderToolbarCounts();
  $('#fields-panel').hidden = true; $('#filter-panel').hidden = true; $('#color-panel').hidden = true;
  $('#color-count').textContent = colorCount() || ''; $('#color-toggle').classList.toggle('active', colorCount() > 0); $('#color-toggle').closest('.filter-wrap').hidden = v.type === 'form';
  $('#grid').hidden = v.type !== 'grid'; $('#gallery').hidden = v.type !== 'gallery'; $('#board').hidden = !BOARD_VIEWS.includes(v.type); $('#board').classList.toggle('is-wide', ['timeline', 'gantt'].includes(v.type));
  if (v.type === 'grid') await buildGrid();
  await refresh();
}
// The grid takes what is left of the window under the toolbar, so there is no empty band below it.
function gridHeight() { if (innerWidth < 720) return 'min(680px, calc(100vh - 320px))'; const top = $('#grid').getBoundingClientRect().top + scrollY; return Math.max(240, Math.round(innerHeight - top - 46)) + 'px'; } // a phone scrolls the page instead
let gridResize; addEventListener('resize', () => { clearTimeout(gridResize); gridResize = setTimeout(() => { if (state.view?.type === 'grid') gridOp(g => g.setHeight(gridHeight())); }, 150); });
async function buildGrid() {
  const t = table();
  await gridBusy; // let a load in progress finish before the grid is rebuilt
  if (grid) grid.destroy();
  const g = t.columns.find(c => c.name === cfg().groupBy && GROUPABLE.includes(c.kind));
  const groupOpts = g ? { groupBy: g.kind === 'fk' ? `label:${g.name}` : g.name, groupStartOpen: true, groupToggleElement: 'header',
    groupHeader: (value, count) => `<span class="group-head">${value == null || value === '' ? `<span class="opt c-gray">No ${esc(g.label)}</span>` : g.kind === 'single_select' ? chip(g.options, value) : g.kind === 'person' ? personChip(value) : g.kind === 'boolean' ? (value ? '✓ Yes' : '✕ No') : g.kind === 'currency' ? money(value) : esc(value)}<small>${count}</small></span>` } : {};
  grid = new Tabulator('#grid', { ...groupOpts, index: t.idColumn || undefined, layout: 'fitDataTable', height: gridHeight(), rowHeight: rowHeight(), movableColumns: true, movableRows: canDragRows(t),
    placeholder: 'No records found.', editTriggerEvent: 'dblclick', columns: columnsFor(t), data: state.rows, rowFormatter: paintRow });
  // Tabulator can run a queued resize on a grid that was just destroyed (or isn't drawn yet); its row manager then has
  // no renderer and throws. Skip the resize in that state. The lasting fix is to keep one grid and change its columns.
  { const rm = grid.rowManager, adjust = rm.adjustTableSize.bind(rm); rm.adjustTableSize = (...args) => (rm.renderer ? adjust(...args) : false); }
  $('#grid').classList.toggle('rows-wrap', ['tall', 'extra'].includes(cfg().rowHeight)); // tall rows show more of long text
  grid.on('cellEdited', saveCell);
  grid.on('rowMoved', row => rowDragged(t, row));
  grid.on('rowUpdated', row => paintRow(row)); // a change may move a record in or out of a colour rule
  grid.on('columnMoved', () => { cfg().order = grid.getColumns().map(c => c.getField()).filter(f => f !== '__open'); const rest = viewColumns(t).map(c => c.name).filter(n => !cfg().order.includes(n)); cfg().order.push(...rest); saveView(); });
  grid.on('columnResized', col => { cfg().widths = { ...(cfg().widths || {}), [col.getField()]: Math.round(col.getWidth()) }; saveView(); });
  await new Promise(resolve => grid.on('tableBuilt', resolve));
  window.tabellaGrid = grid; // exposed for the browser tests
}

// ---- filter panel ----
const isActive = f => ['empty', 'not_empty', 'duplicate'].includes(f.op) || (f.value !== '' && f.value != null);
// Every condition that narrows the records, whether it stands alone or sits in a group.
const activeFilters = () => (cfg().filters || []).flatMap(f => f.filters ? f.filters : [f]).filter(isActive);
// A condition is addressed by its place: "2" at the top, "2.0" for the first condition in the group at place 2.
const filterAt = path => { const [i, j] = String(path).split('.').map(Number); const f = cfg().filters[i]; return j === undefined || Number.isNaN(j) ? f : f.filters[j]; };
function renderToolbarCounts() {
  $('#filter-count').textContent = activeFilters().length || '';
  $('#hidden-count').textContent = (cfg().hidden || []).filter(n => table().columns.some(c => c.name === n && !c.hidden)).length || '';
  $('#filter-toggle').classList.toggle('active', activeFilters().length > 0);
}
function filterableColumns() { return viewColumns(table()).filter(c => state.catalog.filterOps[c.kind]); }
function valueInput(c, f, i) {
  if (['empty', 'not_empty', 'duplicate'].includes(f.op)) return '<span class="filter-novalue"></span>';
  if (c.kind === 'boolean') return `<select data-f="value" data-i="${i}"><option value="true"${f.value === true || f.value === 'true' ? ' selected' : ''}>checked</option><option value="false"${f.value === false || f.value === 'false' ? ' selected' : ''}>unchecked</option></select>`;
  if ((c.kind === 'single_select' || c.kind === 'multiple_select') && c.options?.length) return `<select data-f="value" data-i="${i}"><option value="">Choose…</option>${c.options.map(o => `<option${o.value === f.value ? ' selected' : ''}>${esc(o.value)}</option>`).join('')}</select>`;
  if (c.kind === 'person' || c.kind === 'people') return `<select data-f="value" data-i="${i}"><option value="">Choose…</option>${personOptions(f.value)}</select>`;
  const type = c.kind === 'date' ? 'date' : c.kind === 'timestamp' ? 'datetime-local' : 'text';
  return `<input type="${type}" data-f="value" data-i="${i}" value="${esc(f.value ?? '')}" placeholder="Value"${c.kind === 'number' ? ' inputmode="decimal"' : ''}>`;
}
function renderFilterPanel() {
  const t = table(), filters = cfg().filters || [], cols = filterableColumns();
  const opLabel = (c, op) => (['date', 'timestamp'].includes(c.kind) && DATE_OP_LABELS[op]) || OP_LABELS[op];
  const joiner = (i, match, attr) => i === 0 ? '<span class="filter-where">Where</span>' : i === 1 ? `<select data-f="match"${attr}><option value="and"${match !== 'or' ? ' selected' : ''}>and</option><option value="or"${match === 'or' ? ' selected' : ''}>or</option></select>` : `<span class="filter-where">${match === 'or' ? 'or' : 'and'}</span>`;
  const condition = (f, path, lead) => { const c = t.columns.find(x => x.name === f.column);
    return `<div class="filter-row">${lead}
    <select data-f="column" data-i="${path}">${cols.map(x => `<option value="${esc(x.name)}"${x.name === f.column ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select>
    <select data-f="op" data-i="${path}">${state.catalog.filterOps[c.kind].map(op => `<option value="${op}"${op === f.op ? ' selected' : ''}>${opLabel(c, op)}</option>`).join('')}</select>
    ${valueInput(c, f, path)}<button type="button" class="filter-remove" data-i="${path}" aria-label="Remove filter">×</button></div>`; };
  $('#filter-panel').innerHTML = `<h3>Filter ${esc(t.label)}</h3>${filters.length ? '' : '<p class="panel-empty">No filters. Every record is shown.</p>'}
  ${filters.map((f, i) => !f.filters ? condition(f, i, joiner(i, cfg().match, '')) : `<div class="filter-group-row">${joiner(i, cfg().match, '')}<div class="filter-group" data-group="${i}">
    ${f.filters.map((g, j) => condition(g, `${i}.${j}`, joiner(j, f.match, ` data-i="${i}"`))).join('') || '<p class="panel-empty">An empty group. Add a filter to it.</p>'}
    <div class="filter-group-actions"><button type="button" class="subtle" data-add-in="${i}">＋ Add a filter to this group</button><button type="button" class="subtle" data-remove-group="${i}">Remove group</button></div></div></div>`).join('')}
  <div class="filter-actions"><button type="button" class="subtle" id="add-filter">＋ Add a filter</button><button type="button" class="subtle" id="add-filter-group">＋ Add a group</button></div>`;
}
$('#filter-toggle').addEventListener('click', () => { const p = $('#filter-panel'); p.hidden = !p.hidden; $('#fields-panel').hidden = true; $('#color-panel').hidden = true; if (!p.hidden) renderFilterPanel(); });
$('#filter-panel').addEventListener('click', e => {
  const fresh = () => { const c = filterableColumns()[0]; return { column: c.name, op: state.catalog.filterOps[c.kind][0], value: '' }; };
  if (e.target.closest('#add-filter')) { cfg().filters = [...(cfg().filters || []), fresh()]; renderFilterPanel(); saveView(); return; }
  if (e.target.closest('#add-filter-group')) { cfg().filters = [...(cfg().filters || []), { match: 'or', filters: [fresh()] }]; renderFilterPanel(); saveView(); return; }
  const into = e.target.closest('[data-add-in]');
  if (into) { cfg().filters[Number(into.dataset.addIn)].filters.push(fresh()); renderFilterPanel(); saveView(); return; }
  const group = e.target.closest('[data-remove-group]');
  if (group) { cfg().filters.splice(Number(group.dataset.removeGroup), 1); renderFilterPanel(); viewChanged(); return; }
  const rm = e.target.closest('.filter-remove');
  if (rm) {
    const [i, j] = rm.dataset.i.split('.').map(Number);
    if (j === undefined) cfg().filters.splice(i, 1);
    else { cfg().filters[i].filters.splice(j, 1); if (!cfg().filters[i].filters.length) cfg().filters.splice(i, 1); }
    renderFilterPanel(); viewChanged();
  }
});
let filterTimer;
function onFilterEdit(e) {
  const el = e.target.closest('[data-f]'); if (!el) return;
  if (el.dataset.f === 'match') { if (el.dataset.i !== undefined) cfg().filters[Number(el.dataset.i)].match = el.value; else cfg().match = el.value; renderFilterPanel(); return viewChanged(); }
  const t = table(), f = filterAt(el.dataset.i);
  if (el.dataset.f === 'column') { const c = t.columns.find(x => x.name === el.value); f.column = c.name; f.op = state.catalog.filterOps[c.kind][0]; f.value = ''; renderFilterPanel(); return viewChanged(); }
  if (el.dataset.f === 'op') { f.op = el.value; if (['empty', 'not_empty', 'duplicate'].includes(f.op)) f.value = ''; renderFilterPanel(); return viewChanged(); }
  f.value = el.value;
  clearTimeout(filterTimer); filterTimer = setTimeout(viewChanged, e.type === 'input' ? 300 : 0);
}
$('#filter-panel').addEventListener('change', onFilterEdit);
$('#filter-panel').addEventListener('input', e => { if (e.target.matches('input[data-f="value"]')) onFilterEdit(e); });

// ---- fields panel: show/hide ----
function renderFieldsPanel() {
  const t = table();
  $('#fields-panel').innerHTML = `<h3>Fields in this view</h3><div class="fields-list">${viewColumns(t).filter(c => c.name !== t.displayColumn).map(c => `<label class="field-toggle"><input type="checkbox" data-field="${esc(c.name)}"${isHidden(c.name) ? '' : ' checked'}><span class="field-icon">${ICONS[c.kind] || '·'}</span>${esc(c.label)}</label>`).join('')}</div>
  <div class="panel-actions"><button type="button" class="subtle" data-fields="show">Show all</button><button type="button" class="subtle" data-fields="hide">Hide all</button></div>
  ${state.view.type === 'grid' ? `<div class="view-layout"><label>Keep in place <select data-layout="frozen">${[0, 1, 2, 3, 4].map(n => `<option value="${n}"${n === (cfg().frozen ?? 1) ? ' selected' : ''}>${n === 0 ? 'no fields' : n === 1 ? 'the first field' : `the first ${n} fields`}</option>`).join('')}</select></label>
  <label>Row height <select data-layout="rowHeight">${[['', 'My usual spacing'], ['short', 'Short'], ['medium', 'Medium'], ['tall', 'Tall'], ['extra', 'Extra tall']].map(([k, v]) => `<option value="${k}"${k === (cfg().rowHeight || '') ? ' selected' : ''}>${v}</option>`).join('')}</select></label></div>` : ''}<p class="panel-note">Drag column headers to reorder. Hiding a field only changes this view; the data stays.</p>`;
}
$('#fields-toggle').addEventListener('click', () => { const p = $('#fields-panel'); p.hidden = !p.hidden; $('#filter-panel').hidden = true; $('#color-panel').hidden = true; if (!p.hidden) renderFieldsPanel(); });
$('#fields-panel').addEventListener('change', e => {
  const lay = e.target.closest('[data-layout]');
  if (lay) { cfg()[lay.dataset.layout] = lay.dataset.layout === 'frozen' ? Number(lay.value) : (lay.value || undefined); saveView(); buildGrid().then(() => refresh({ quiet: true })); return; }
  const box = e.target.closest('[data-field]'); if (!box) return;
  const hidden = new Set(cfg().hidden || []);
  box.checked ? hidden.delete(box.dataset.field) : hidden.add(box.dataset.field);
  cfg().hidden = [...hidden]; saveView(); renderToolbarCounts();
  if (state.view.type === 'grid') buildGrid(); else if (state.view.type === 'form') { $('#board').innerHTML = ''; renderForm(); } else renderGallery();
});
$('#fields-panel').addEventListener('click', e => {
  const b = e.target.closest('[data-fields]'); if (!b) return;
  const t = table();
  cfg().hidden = b.dataset.fields === 'hide' ? viewColumns(t).map(c => c.name).filter(n => n !== t.displayColumn) : [];
  renderFieldsPanel(); saveView(); renderToolbarCounts();
  if (state.view.type === 'grid') buildGrid(); else renderGallery();
});
document.addEventListener('click', e => { for (const [panel, btn] of [['#filter-panel', '#filter-toggle'], ['#fields-panel', '#fields-toggle']]) if (!e.target.closest(panel) && !e.target.closest(btn) && e.target.isConnected) $(panel).hidden = true; });

$('#search').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(refresh, 180); });
$('#sort').addEventListener('change', () => { const [column, dir] = $('#sort').value.split(':'); cfg().sort = column ? [{ column, dir }] : []; viewChanged({ rebuild: state.view.type === 'grid' }); });

function renderSidebar() {
  const ws = state.catalog.workspaces.find(w => w.name === state.workspace);
  const canBuild = state.catalog.me?.canBuild;
  $('#workspace-select').innerHTML = state.catalog.workspaces.map(w => `<option value="${esc(w.name)}"${w.name === state.workspace ? ' selected' : ''}>${esc(w.label)}</option>`).join('')
    + (canBuild ? '<option value="__new">＋ New workspace…</option>' + (ws ? `<option value="__rename">✎ Rename “${esc(ws.label)}”…</option>` : '') + (ws?.made ? `<option value="__import">⇪ Import a CSV into “${esc(ws.label)}”…</option><option value="__delete">✕ Delete “${esc(ws.label)}”…</option>` : '') : '');
  $('#workspace-icon').textContent = (ws?.label || '·').charAt(0).toUpperCase();
  $('#table-count').textContent = String(ws?.tables.length || 0).padStart(2, '0');
  $('#table-nav').innerHTML = (ws?.tables || []).map(k => { const t = state.catalog.tables[k]; return `<a class="nav-item${k === state.table ? ' active' : ''}" href="#/${esc(t.schema)}/${esc(t.name)}" data-table="${esc(k)}"><span>${t.readOnlyReason ? '◇' : '◈'}</span>${esc(t.label)}</a>`; }).join('')
    + (ws && canBuildIn(ws.name) ? '<button class="nav-item nav-add" id="new-table"><span>＋</span>New table</button><button class="nav-item nav-add" id="sync-table" title="A live, read-only copy of a table from another workspace"><span>⇄</span>Sync a table here</button>' : '');
}
async function reloadCatalog() { state.catalog = await api('/api/catalog?fresh=1'); }
async function newWorkspace() {
  const label = prompt('Name the new workspace', 'My workspace');
  if (!label?.trim()) { renderSidebar(); return; }
  try {
    const r = await api('/api/workspaces', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
    await reloadCatalog(); toast(`Workspace “${label.trim()}” created`); location.hash = '#/' + encodeURIComponent(r.schema);
  } catch (e) { toast(e.message, true); renderSidebar(); }
}
async function workspaceAction(what) {
  const ws = state.catalog.workspaces.find(w => w.name === state.workspace);
  try {
    if (what === 'rename') {
      const label = prompt('Rename workspace', ws.label);
      if (label?.trim() && label !== ws.label) { await api(`/api/workspaces/${encodeURIComponent(ws.name)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) }); await reloadCatalog(); toast('Workspace renamed'); }
    } else {
      const confirmText = prompt(`Delete the workspace “${ws.label}” with every table and record in it? Its PostgreSQL schema and members group are removed. This cannot be undone here.\n\nType the workspace’s name to confirm:`);
      if (confirmText != null) {
        await api(`/api/workspaces/${encodeURIComponent(ws.name)}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: confirmText }) });
        await reloadCatalog(); toast(`Deleted “${ws.label}”`); location.hash = ''; state.table = null;
        const next = state.catalog.workspaces[0];
        if (next) { next.tables[0] ? showTable(next.tables[0]) : showEmptyWorkspace(next.name); } else location.reload();
        return;
      }
    }
  } catch (e) { toast(e.message, true); }
  renderSidebar();
  if (state.table) $('#breadcrumb-workspace').textContent = state.catalog.workspaces.find(w => w.name === state.workspace)?.label || '';
}
async function newTable() {
  const label = prompt('Name the new table', 'Table');
  if (!label?.trim()) return;
  try {
    const r = await api(`/api/workspaces/${encodeURIComponent(state.workspace)}/tables`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
    await reloadCatalog(); toast(`Table “${label.trim()}” created`); location.hash = '#/' + r.key.replace('.', '/');
  } catch (e) { toast(e.message, true); }
}
$('#workspace-select').addEventListener('change', e => {
  if (e.target.value === '__new') return newWorkspace();
  if (e.target.value === '__import') { location.href = '/import?workspace=' + encodeURIComponent(state.workspace); return; }
  if (e.target.value === '__rename' || e.target.value === '__delete') return workspaceAction(e.target.value.slice(2));
  const ws = state.catalog.workspaces.find(w => w.name === e.target.value);
  if (ws) location.hash = '#/' + (ws.tables[0] ? ws.tables[0].replace('.', '/') : encodeURIComponent(ws.name));
});
$('#table-nav').addEventListener('click', e => { if (e.target.closest('#new-table')) newTable(); else if (e.target.closest('#sync-table')) syncTableDialog(); });
document.addEventListener('click', e => { const b = e.target.closest('[data-close-dialog]'); if (b) b.closest('dialog')?.close(); });
// Sync a table here: pick a table from another workspace and the fields to show; it appears as a live read-only copy.
async function syncTableDialog() {
  const d = $('#sync-dialog'), f = $('#sync-form'), pick = f.elements.source, box = $('#sync-fields');
  let list = [];
  try { list = await api(`/api/workspaces/${encodeURIComponent(state.workspace)}/syncable`); } catch (e) { return toast(e.message, true); }
  if (!list.length) return toast('There are no tables in other workspaces that you can sync here.', true);
  const groups = {}; for (const t of list) (groups[t.workspace] ||= []).push(t);
  pick.innerHTML = Object.entries(groups).map(([w, ts]) => `<optgroup label="${esc(w)}">${ts.map(t => `<option value="${esc(t.key)}">${esc(t.label)}</option>`).join('')}</optgroup>`).join('');
  const draw = () => { const t = list.find(x => x.key === pick.value); f.elements.label.value = t.label; box.innerHTML = t.fields.map(x => `<label class="check"><input type="checkbox" name="col" value="${esc(x.name)}" checked> ${esc(x.label)}</label>`).join(''); };
  pick.onchange = draw; draw();
  f.onsubmit = async e => {
    e.preventDefault();
    const columns = [...f.querySelectorAll('[name=col]:checked')].map(x => x.value);
    if (!columns.length) return toast('Choose at least one field.', true);
    try {
      const r = await api(`/api/workspaces/${encodeURIComponent(state.workspace)}/synced`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ source: pick.value, label: f.elements.label.value, columns }) });
      d.close(); await reloadCatalog(); toast(`“${f.elements.label.value.trim()}” is synced here with ${r.fields} field${r.fields === 1 ? '' : 's'}`); location.hash = '#/' + r.key.replace('.', '/');
    } catch (err) { toast(err.message, true); }
  };
  d.showModal();
}

// A workspace with no tables yet: say so and offer the first table.
function showEmptyWorkspace(schema) {
  const ws = state.catalog.workspaces.find(w => w.name === schema);
  state.workspace = schema; state.table = null; state.rows = [];
  if (grid) { grid.destroy(); grid = null; }
  renderSidebar();
  $('#breadcrumb-workspace').textContent = ws.label; $('#breadcrumb-current').textContent = 'No tables yet';
  $('#page-eyebrow').textContent = 'WORKSPACE';
  $('#page-title').innerHTML = esc(ws.label) + '<span class="heading-dot">.</span>';
  $('#page-subtitle').textContent = 'An empty workspace: a PostgreSQL schema of its own.';
  $('#new-record').hidden = true; $('#readonly-note').hidden = true; $('.toolbar').hidden = true; $('#gallery').hidden = true;
  $('#grid').hidden = false;
  $('#grid').innerHTML = `<div class="empty-state"><span>◈</span><h3>No tables yet</h3><p>${canBuildIn(schema) ? 'Start with a table. You can add fields once it exists.' : 'An administrator can add tables here.'}</p>${canBuildIn(schema) ? `<div class="empty-actions"><button class="primary" id="first-table">＋ New table</button>${ws.made && state.catalog.me?.canBuild ? `<a class="tool-button" href="/import?workspace=${encodeURIComponent(ws.name)}">⇪ Import a CSV</a>` : ''}</div>` : ''}</div>`;
  $('#record-count').textContent = '0 tables';
}
$('#grid').addEventListener('click', e => { if (e.target.closest('#first-table')) newTable(); });

// ---- add field / change type (one dialog, two modes) ----
let fieldTypes = null, fieldMode = { mode: 'add' };
async function openFieldDialog(mode = { mode: 'add' }) {
  const t = table(); fieldMode = mode;
  fieldTypes ||= await api('/api/field-types');
  const types = mode.mode === 'type' ? fieldTypes.filter(f => !['link', 'formula', 'attachment', 'people', 'button', 'lookup', 'rollup', 'count', 'created_time', 'modified_time', 'created_by', 'modified_by', 'autonumber', 'votes'].includes(f.type)) : fieldTypes;
  $('#field-type').innerHTML = types.map(f => `<option value="${f.type}">${esc(f.label)}</option>`).join('');
  const targets = Object.values(state.catalog.tables).filter(x => x.schema === t.schema && x.key !== t.key && x.idColumn);
  $('#field-target-select').innerHTML = targets.map(x => `<option value="${esc(x.key)}">${esc(x.label)}</option>`).join('');
  $('#field-form').reset(); $('#field-error').hidden = true;
  const editing = mode.mode === 'button';
  $('#field-dialog h2').textContent = mode.mode === 'type' ? `Change the type of “${mode.column.label}”` : editing ? `The button “${mode.column.label}”` : 'Add a field';
  $('#field-add').textContent = mode.mode === 'type' ? 'Change type' : editing ? 'Save button' : 'Add field';
  $('#field-form [name=label]').closest('label').hidden = mode.mode !== 'add';
  $('#field-form [name=label]').required = mode.mode === 'add';
  $('#field-type').closest('label').hidden = editing;
  // The automations a button can run: the ones made for this table with the trigger "someone presses a button".
  const autos = await api(`/api/automations/buttons/${t.key.replace('.', '/')}`).catch(() => []);
  $('#btn-automation').innerHTML = autos.map(a => `<option value="${a.id}">${esc(a.label)}</option>`).join('') || '<option value="">(none yet: make one in Admin → Automations)</option>';
  if (editing) {
    $('#field-type').value = 'button';
    const b = await api(`/api/buttons/${t.key.replace('.', '/')}/${encodeURIComponent(mode.column.name)}/settings`), f = $('#field-form').elements;
    f.btn_text.value = b.text || ''; f.btn_action.value = b.action || 'url'; f.btn_style.value = b.style || 'plain'; f.btn_confirm.value = b.confirm || ''; f.btn_who.value = b.who || 'everyone';
    if (b.action === 'url') f.btn_url.value = b.url || ''; if (b.action === 'webhook') f.btn_hook.value = b.url || ''; if (b.action === 'automation') f.btn_automation.value = String(b.automation);
  }
  syncFieldForm();
  $('#field-dialog').showModal(); (mode.mode === 'type' ? $('#field-type') : $('#field-form [name=label]')).focus();
}
$('#add-field').addEventListener('click', () => openFieldDialog());
function syncFieldForm() {
  const type = $('#field-type').value, change = fieldMode.mode === 'type';
  $('#field-options').hidden = !['single_select', 'multiple_select'].includes(type) || change;
  $('#field-target').hidden = type !== 'link';
  $('#field-formula').hidden = type !== 'formula';
  $('#field-prompt').hidden = type !== 'ai';
  $('#field-button').hidden = type !== 'button';
  for (const el of document.querySelectorAll('#field-button [data-btn]')) el.hidden = el.dataset.btn !== $('#btn-action').value;
  const calc = ['lookup', 'rollup', 'count'].includes(type);
  $('#field-calc').hidden = !calc;
  if (calc) {
    const t = table(), links = t.columns.filter(c => c.kind === 'link');
    const keep = $('#calc-link').value;
    $('#calc-link').innerHTML = links.map(c => `<option value="${esc(c.name)}">${esc(c.label)}</option>`).join('');
    if (keep) $('#calc-link').value = keep;
    const target = state.catalog.tables[links.find(c => c.name === $('#calc-link').value)?.ref];
    $('#calc-field').innerHTML = (target?.columns || []).filter(c => !['link', 'lookup', 'rollup', 'count'].includes(c.kind) && !c.hidden).map(c => `<option value="${esc(c.name)}">${esc(c.label)}</option>`).join('');
    $('#calc-field-wrap').hidden = type === 'count'; $('#calc-fn-wrap').hidden = type !== 'rollup';
  }
  $('#field-note').textContent = change ? 'Every existing value is checked first. If any can’t be converted, nothing changes and you’ll see an example.'
    : type === 'link' ? ($('#field-target-select').options.length ? 'Adds a link table in PostgreSQL. The other table gets a matching field.' : 'Make another table in this workspace first.')
    : type === 'formula' ? 'Write fields in {braces}: {Price} * {Qty}, {First} & " " & {Last}, IF({Qty} > 10, "bulk", "single"). A formula can use lookup, rollup and count fields and other formulas too; those are worked out whenever you look. Otherwise it is stored as a computed column, so plain SQL sees it too.'
    : type === 'ai' ? `A long-text field the AI writes from the record’s other fields, named in {braces}: ${table().columns.filter(c => !c.hidden && c.kind !== 'button').slice(0, 3).map(c => `{${c.label}}`).join(', ')}. It writes when someone presses ✨ Generate, and anyone who can edit the field can change what it wrote.${state.catalog.me?.admin ? ' Set up the AI service in Settings → AI.' : ''}`
    : type === 'attachment' ? 'Upload files from a record’s detail panel.'
    : ['lookup', 'rollup', 'count'].includes(type) ? (table().columns.some(c => c.kind === 'link') ? 'Computed from the linked records whenever you look; plain SQL sees it in the table’s “__lookups” view.' : 'Add a link to another table first.')
    : type === 'votes' ? 'Everyone who can see a record can give it one vote, and take it back. Shows how many and who; sort by it to see what leads.'
    : type === 'button' ? 'A button in every row. A link can use the record’s fields: https://maps.google.com/?q={Address}, mailto:{Email}, or just {Website}.'
    : type === 'person' || type === 'people' ? 'Pick anyone who can see this table. They’re told in their bell (and by email) when a record is given to them.'
    : ['created_time', 'modified_time', 'created_by', 'modified_by', 'autonumber', 'votes'].includes(type) ? 'Filled in by PostgreSQL itself, whichever way a record is added or changed. Existing records get a value now.'
    : 'Adds a column to the table in PostgreSQL. Existing records get an empty value.';
}
$('#field-type').addEventListener('change', syncFieldForm);
$('#btn-action').addEventListener('change', syncFieldForm);
$('#calc-link').addEventListener('change', syncFieldForm);
$('#field-form').addEventListener('submit', async e => {
  if (e.submitter?.value !== 'add') return;
  e.preventDefault();
  const f = new FormData($('#field-form')), t = table();
  $('#field-add').disabled = true;
  try {
    const button = { text: f.get('btn_text'), action: f.get('btn_action'), url: f.get('btn_action') === 'webhook' ? f.get('btn_hook') : f.get('btn_url'), automation: f.get('btn_automation'), style: f.get('btn_style'), confirm: f.get('btn_confirm'), who: f.get('btn_who') };
    if (fieldMode.mode === 'button') {
      await api(`/api/tables/${t.key.replace('.', '/')}/fields/${encodeURIComponent(fieldMode.column.name)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ button }) });
      $('#field-dialog').close(); await reloadCatalog(); toast('Button saved'); await showTable(t.key);
    } else if (fieldMode.mode === 'type') {
      await api(`/api/tables/${t.key.replace('.', '/')}/fields/${encodeURIComponent(fieldMode.column.name)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: f.get('type') }) });
      $('#field-dialog').close(); await reloadCatalog(); toast(`“${fieldMode.column.label}” is now ${$('#field-type').selectedOptions[0].textContent.toLowerCase()}`); await showTable(t.key);
    } else {
      const payload = { label: f.get('label'), type: f.get('type'), ...(f.get('type') === 'button' ? { button } : {}), options: String(f.get('options') || '').split('\n'), target: f.get('target'), formula: f.get('formula'), prompt: f.get('prompt'), calc: { link: f.get('calc_link'), field: f.get('calc_field'), fn: f.get('calc_fn') } };
      await api(`/api/tables/${t.key.replace('.', '/')}/fields`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      $('#field-dialog').close(); await reloadCatalog(); toast(`Field “${payload.label.trim()}” added`); await showTable(t.key);
    }
  } catch (err) { $('#field-error').textContent = err.message; $('#field-error').hidden = false; }
  finally { $('#field-add').disabled = false; }
});

// ---- table menu (administrators) ----
$('#table-menu').addEventListener('click', async e => {
  const b = e.target.closest('[data-table-action]'); if (!b) return;
  $('#table-menu').removeAttribute('open');
  const t = table(), choice = b.dataset.tableAction;
  try {
    if (choice === 'rename') {
      const label = prompt('Rename table', t.label); if (!label?.trim() || label === t.label) return;
      await api(`/api/tables/${t.key.replace('.', '/')}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label }) });
      await reloadCatalog(); toast('Table renamed'); await showTable(t.key);
    } else if (choice === 'delete' && t.made) {
      const confirmText = prompt(`Delete the table “${t.label}” and all its records from PostgreSQL? Links to it go too. This cannot be undone here.\n\nType the table’s name to confirm:`);
      if (confirmText == null) return;
      await api(`/api/tables/${t.key.replace('.', '/')}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: confirmText }) });
      await reloadCatalog(); toast(`Deleted “${t.label}”`); location.hash = '#/' + encodeURIComponent(t.schema); route();
    }
  } catch (e) { toast(e.message, true); }
});

async function showTable(key) {
  const t = state.catalog.tables[key];
  state.table = key; state.workspace = t.schema; state.rows = [];
  renderSidebar();
  $('#breadcrumb-workspace').textContent = state.catalog.workspaces.find(w => w.name === t.schema).label;
  $('#breadcrumb-current').textContent = t.label;
  $('#page-eyebrow').textContent = t.schema.toUpperCase() + ' · TABLE';
  $('#page-title').innerHTML = esc(t.label) + '<span class="heading-dot">.</span>';
  const visible = t.columns.filter(c => !c.hidden).length;
  $('#page-subtitle').textContent = `${visible} fields${t.readOnlyReason ? ' · read-only' : TOUCH ? ' · tap a row number to open and edit' : ' · double-click a cell to edit'}.`;
  $('#new-record').hidden = !t.canInsert; state.templates = []; if (t.canInsert) loadTemplates();
  $('.toolbar').hidden = false; $('#add-field').hidden = !canBuildIn(t.schema) || !t.isTable; $('#table-menu').hidden = !canBuildIn(t.schema); $('#table-menu [data-table-action=delete]').hidden = !t.made;
  $('#readonly-note').hidden = !t.readOnlyReason; $('#readonly-note').textContent = t.readOnlyReason ? 'Read-only · ' + t.readOnlyReason : '';
  $('#grid-hint').textContent = t.readOnlyReason ? 'Open a row to see every field' : TOUCH ? 'Tap a row number to open and edit a record' : 'Double-click a cell to edit · Open a row for every field';
  const sortable = t.columns.filter(c => !c.hidden && SORTABLE_KINDS.includes(c.kind));
  $('#sort').innerHTML = '<option value="">Default order</option>' + sortable.map(c => `<option value="${esc(c.name)}:asc">${esc(c.label)} ↑</option><option value="${esc(c.name)}:desc">${esc(c.label)} ↓</option>`).join('');
  $('#search').value = '';
  state.people = t.columns.some(c => c.kind === 'person' || c.kind === 'people') ? await api(`/api/people/${key.replace('.', '/')}`).catch(() => []) : [];
  state.views = await api(`/api/views/${key.replace('.', '/')}`);
  if (!state.views.length) state.views = [{ id: null, name: 'Grid', type: 'grid', config: {} }];
  const remembered = prefs()['view:' + key] ?? null;
  remember('last_table', key);
  const wanted = new URLSearchParams(location.hash.split('?')[1] || '').get('view') ?? remembered;
  await openView(state.views.find(v => String(v.id) === wanted) || state.views[0]);
}

function keyFromHash() { const m = location.hash.match(/^#\/([^/?]+)\/([^/?]+)/); return m && `${decodeURIComponent(m[1])}.${decodeURIComponent(m[2])}`; }
const workspaceFromHash = () => { const m = location.hash.match(/^#\/([^/?]+)\/?$/); return m && decodeURIComponent(m[1]); };
function route() {
  const k = keyFromHash(), w = workspaceFromHash();
  if (k && state.catalog?.tables[k]) {
    const record = new URLSearchParams(location.hash.split('?')[1] || '').get('record');
    if (k !== state.table) { closeDrawer(); Promise.resolve(showTable(k)).then(() => { if (record) openRecord(k, record); }); } else if (record) openRecord(k, record);
    return true;
  }
  const ws = w && state.catalog?.workspaces.find(x => x.name === w);
  if (ws) { closeDrawer(); ws.tables[0] ? showTable(ws.tables[0]) : showEmptyWorkspace(ws.name); return true; }
  return false;
}
window.addEventListener('hashchange', () => { if (state.catalog) route(); });
setInterval(() => { if (state.table && state.rows.length <= 1000 && document.visibilityState === 'visible' && !document.querySelector('.tabulator-editing') && $('#drawer').hidden && !$('#search').value && $('#filter-panel').hidden) refresh({ quiet: true }); }, REFRESH_MS);

async function init() {
  try {
    state.catalog = await api('/api/catalog');
    $('#connection-detail').textContent = '· ' + (state.catalog.me?.database || '');
    if (!state.catalog.workspaces.length) {
      renderSidebar(); $('.toolbar').hidden = true;
      $('#page-title').innerHTML = 'Nothing here yet<span class="heading-dot">.</span>';
      $('#page-subtitle').textContent = state.catalog.me?.canBuild ? 'Make your first workspace to get started.' : 'An administrator needs to give you access to a workspace.';
      $('#grid').innerHTML = state.catalog.me?.canBuild ? '<div class="empty-state"><span>◈</span><h3>No workspaces yet</h3><p>A workspace holds related tables.</p><button class="primary" id="first-workspace">＋ New workspace</button></div>' : '';
      $('#record-count').textContent = ''; return;
    }
    if (!route()) {
      const last = prefs().start !== 'first' && prefs().last_table, ws = state.catalog.workspaces[0];
      if (last && state.catalog.tables[last]) await showTable(last); else ws.tables[0] ? await showTable(ws.tables[0]) : showEmptyWorkspace(ws.name);
    }
  } catch (e) { toast(e.message, true); saveStatus('Connection unavailable', 'failed'); }
}
init();
$('#sign-out').addEventListener('click', async () => { await fetch('/api/auth/sign-out', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {}); location.href = '/login'; });
$('#grid').addEventListener('click', e => { if (e.target.closest('#first-workspace')) newWorkspace(); });
// Attachments in the record drawer: upload as the signed-in person, remove from this record.
document.addEventListener('change', async e => {
  const input = e.target.closest('[data-file-upload]'); if (!input || !input.files.length) return;
  const ed = input.closest('.file-editor'), fd = new FormData();
  for (const f of input.files) fd.append('file', f);
  toast(`Uploading ${input.files.length} file${input.files.length === 1 ? '' : 's'}…`);
  try {
    await api(`/api/files/${ed.dataset.table.replace('.', '/')}/${encodeURIComponent(ed.dataset.id)}/${encodeURIComponent(ed.dataset.files)}`, { method: 'POST', body: fd });
    toast('Uploaded'); await reloadRecord(ed.dataset.table, ed.dataset.id);
  } catch (err) { toast(err.message, true); }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-file-remove]'); if (!b) return;
  const ed = b.closest('.file-editor');
  if (!confirm('Remove this file from the record?')) return;
  try {
    await api(`/api/files/${ed.dataset.table.replace('.', '/')}/${encodeURIComponent(ed.dataset.id)}/${encodeURIComponent(ed.dataset.files)}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: b.dataset.fileRemove }) });
    toast('File removed'); await reloadRecord(ed.dataset.table, ed.dataset.id);
  } catch (err) { toast(err.message, true); }
});

// ---- live updates ----
async function patchRow(id) {
  const t = table(); if (!t?.idColumn) return;
  const res = await fetch(`${rowsUrl(t.key)}/${encodeURIComponent(id)}`);
  const i = state.rows.findIndex(r => String(r[t.idColumn]) === String(id));
  if (res.ok) { const row = await res.json(); if (i >= 0) state.rows[i] = row; else state.rows.push(row); if (state.view.type === 'grid') gridOp(g => g.updateOrAddData([row])); }
  else if (res.status === 404) { if (i >= 0) state.rows.splice(i, 1); if (state.view.type === 'grid') grid?.getRows().find(r => String(r.getData()[t.idColumn]) === String(id))?.delete(); }
  else return;
  if (!['grid', 'form'].includes(state.view.type)) drawView();
}
let liveTimer, liveSource;
function startLive() {
  if (!window.EventSource) return;
  liveSource = new EventSource('/api/events');
  liveSource.addEventListener('ready', () => { $('#save-status').title = 'Live: changes from others appear as they happen'; document.body.classList.add('is-live'); });
  liveSource.addEventListener('notification', () => loadBell(!$('#bell-panel').hidden)); // someone mentioned you or replied: the bell knows at once
  liveSource.addEventListener('change', e => {
    const ev = JSON.parse(e.data);
    const mine = Date.now() - lastLocalWrite < 1500;
    if (ev.table === state.table && ev.op === 'VOTE') { if (state.rows.some(r => String(r[table().idColumn]) === String(ev.id))) patchRow(ev.id); } // always: people vote at the same moment
    else if (ev.table === state.table && (!mine || ev.op === 'ORDER')) {
      clearTimeout(liveTimer);
      // A big table gets just the changed record; a small one reloads (cheaper than reasoning about sort and filters).
      if (ev.op === 'ORDER') liveTimer = setTimeout(() => { if (!document.querySelector('.tabulator-editing, .tabulator-moving')) refresh(); }, 350); // the whole list in its new order
      else if (state.rows.length > 1000 && ev.id != null) patchRow(ev.id);
      else liveTimer = setTimeout(() => { if (!document.querySelector('.tabulator-editing') && $('#filter-panel').hidden) refresh({ quiet: true }); }, 350);
    }
    const form = $('#record-form');
    if (!mine && !['VOTE', 'ORDER'].includes(ev.op) && form && !$('#drawer').hidden && form.dataset.table === ev.via && String(form.dataset.id) === String(ev.id) && !$('#live-notice')) {
      const n = document.createElement('div');
      n.id = 'live-notice'; n.className = 'form-notice live-notice';
      n.innerHTML = `${ev.op === 'DELETE' ? 'This record was just deleted elsewhere.' : `This record was just changed ${ev.source === 'sql' ? 'directly in the database' : ev.source === 'mcp' ? 'by an agent' : ev.source === 'automation' ? 'by an automation' : 'by someone else'}.`} <button type="button" class="subtle" data-live-reload>Show the latest</button>`;
      form.prepend(n);
    }
  });
  liveSource.onerror = () => document.body.classList.remove('is-live');
}
document.addEventListener('click', e => { if (e.target.closest('[data-live-reload]')) { const f = $('#record-form'); openRecord(f.dataset.table, f.dataset.id); } });
startLive();

// ---- comments on a record: loaded when the record panel opens; @ opens a picker of people who can see the table ----
const ago = d => { const s = (Date.now() - new Date(d)) / 1000; return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); };
let commentPeople = [];
function commentHtml(body) { // escaped first, then the names of real people after an @ are marked
  let html = esc(body);
  for (const p of [...commentPeople].sort((a, b) => b.name.length - a.name.length)) html = html.split('@' + esc(p.name)).join(`<span class="mention">@${esc(p.name)}</span>`);
  return html.replace(/\n/g, '<br>');
}
function drawComments(list) {
  if (!$('#comment-list') || !$('#comment-count')) return; // the record panel was closed or replaced while they loaded
  $('#comment-count').textContent = list.length ? list.length : '';
  $('#comment-list').innerHTML = list.map(c => `<article class="comment" data-comment="${c.id}"><header><b>${esc(c.author)}</b><span>${esc(ago(c.at))}${c.edited ? ' · edited' : ''}</span>${c.mine || state.catalog.me?.admin ? `<button type="button" class="subtle" data-comment-delete aria-label="Delete this comment">Delete</button>` : ''}</header><p>${commentHtml(c.body)}</p></article>`).join('') || '<p class="panel-note">No comments yet.</p>';
}
async function loadComments() {
  const box = $('#record-comments'); if (!box) return;
  const path = `${box.dataset.table.replace('.', '/')}/${encodeURIComponent(box.dataset.id)}`;
  try { [commentPeople] = await Promise.all([api(`/api/people/${box.dataset.table.replace('.', '/')}`)]); drawComments(await api(`/api/comments/${path}`)); } catch (e) { const box = $('#comment-list'); if (box) box.innerHTML = `<p class="panel-note">${esc(e.message)}</p>`; }
}
// Follow a record: the bell tells you when it changes or is commented on.
const followPath = () => { const box = $('#record-comments'); return box && `/api/follow/${box.dataset.table.replace('.', '/')}/${encodeURIComponent(box.dataset.id)}`; };
function drawFollow(on) { const b = $('#follow-toggle'); if (!b) return; b.hidden = false; b.dataset.on = on ? '1' : ''; b.textContent = on ? '✓ Following' : 'Follow'; b.classList.toggle('active', !!on); }
async function loadFollow() { const p = followPath(); if (!p) return; try { drawFollow((await api(p)).following); } catch { /* the button stays hidden */ } }
document.addEventListener('click', async e => {
  const b = e.target.closest('#follow-toggle'); if (!b) return;
  try { drawFollow((await api(followPath(), { method: b.dataset.on ? 'DELETE' : 'PUT' })).following); toast(b.dataset.on ? 'You’ll hear when this record changes' : 'You won’t hear about this record any more'); } catch (err) { toast(err.message, true); }
});
// Automation buttons on a record: pressing one runs that automation on this record.
async function loadButtons() {
  const box = $('#record-comments'), bar = $('#record-buttons'); if (!box || !bar) return;
  const form = state.catalog.me?.admin && box.dataset.table === state.table ? state.views.find(v => v.type === 'form' && v.id) : null;
  const tpl = state.catalog.tables[box.dataset.table]?.canInsert ? '<button type="button" class="tool-button" data-save-template title="New records can start from this record’s values">⧉ Save as template…</button>' : '';
  const ask0 = form ? `<button type="button" class="tool-button" data-ask-email="${form.id}" title="Email this record’s fields to someone; their reply fills them in">✉ Ask by email…</button>` : '', view = box.dataset.table === state.table && state.view?.id ? `?view=${state.view.id}` : '',
    print = `<a class="tool-button" data-print-record target="_blank" rel="noopener" href="/print/${box.dataset.table.replace('.', '/')}/${encodeURIComponent(box.dataset.id)}${view}" title="A clean page of this record, to print or save as a PDF">⎙ Print…</a>`, ask = ask0 + tpl + print;
  try { const list = await api(`/api/automations/buttons/${box.dataset.table.replace('.', '/')}`); if (!bar.isConnected) return; bar.hidden = !list.length && !ask; bar.innerHTML = list.map(b => `<button type="button" class="tool-button" data-press="${b.id}">⚡ ${esc(b.label)}</button>`).join('') + ask; } catch { bar.hidden = !ask; bar.innerHTML = ask; }
}
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-ask-email]'); if (!b) return;
  const id = $('#record-comments')?.dataset.id; if (id == null) return;
  const to = prompt('Who should fill this record in? (addresses, separated by commas)'); if (!to?.trim()) return;
  try { const r = await api(`/api/forms/${b.dataset.askEmail}/email`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, record: id }) }); toast(`Sent to ${r.sent} ${r.sent === 1 ? 'person' : 'people'}: ${r.fields.length} fields to fill in`); }
  catch (err) { toast(err.message, true); }
});
document.addEventListener('click', async e => {
  const b = e.target.closest('[data-press]'); if (!b) return;
  const box = $('#record-comments'), key = box.dataset.table, id = box.dataset.id;
  b.disabled = true;
  try {
    const r = await api(`/api/automations/${b.dataset.press}/press`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ record: id }) });
    toast(`“${r.label}” started`);
    setTimeout(() => { if ($('#record-comments')?.dataset.id === id && !$('#drawer').hidden) reloadRecord(key, id); }, 2500); // show what it changed
  } catch (err) { toast(err.message, true); } finally { b.disabled = false; }
});
document.body.addEventListener('htmx:afterSwap', e => { if (e.target.id === 'drawer-content') { loadComments(); loadFollow(); loadButtons(); } });
document.addEventListener('submit', async e => {
  const form = e.target.closest('#comment-form'); if (!form) return;
  e.preventDefault();
  const box = $('#record-comments'), area = form.elements.body, body = area.value.trim(); if (!body) return;
  const mentions = commentPeople.filter(p => body.includes('@' + p.name)).map(p => p.id);
  const btn = form.querySelector('button[type=submit]'); btn.disabled = true;
  try { const r = await api(`/api/comments/${box.dataset.table.replace('.', '/')}/${encodeURIComponent(box.dataset.id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body, mentions }) }); area.value = ''; drawComments(r.comments); }
  catch (err) { toast(err.message, true); } finally { btn.disabled = false; }
});
document.addEventListener('click', async e => {
  const del = e.target.closest('[data-comment-delete]'); if (!del) return;
  if (!confirm('Delete this comment?')) return;
  try { await api(`/api/comments/${del.closest('[data-comment]').dataset.comment}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } }); await loadComments(); } catch (err) { toast(err.message, true); }
});
// The @ picker: what is typed after the last @ filters the people; Enter or a click puts the name in.
function mentionState(area) { const before = area.value.slice(0, area.selectionStart), m = /(^|\s)@([^@\n]{0,30})$/.exec(before); return m ? { start: before.length - m[2].length - 1, text: m[2].toLowerCase() } : null; }
function drawMentions(area) {
  const menu = $('#mention-menu'), st = mentionState(area);
  const found = st ? commentPeople.filter(p => p.name.toLowerCase().includes(st.text)).slice(0, 6) : [];
  menu.hidden = !found.length;
  menu.innerHTML = found.map((p, i) => `<button type="button" data-mention="${esc(p.name)}"${i === 0 ? ' class="active"' : ''}>${esc(p.name)}</button>`).join('');
}
function pickMention(area, name) { const st = mentionState(area); if (!st) return; area.setRangeText('@' + name + ' ', st.start, area.selectionStart, 'end'); $('#mention-menu').hidden = true; area.focus(); }
document.addEventListener('input', e => { if (e.target.closest('#comment-form textarea')) drawMentions(e.target); });
document.addEventListener('keydown', e => {
  const area = e.target.closest?.('#comment-form textarea'); if (!area) return;
  const menu = $('#mention-menu');
  if (!menu.hidden && (e.key === 'Enter' || e.key === 'Tab')) { e.preventDefault(); pickMention(area, menu.querySelector('.active').dataset.mention); }
  else if (!menu.hidden && e.key === 'Escape') { e.stopPropagation(); menu.hidden = true; }
  else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); area.form.requestSubmit(); }
}, true);
document.addEventListener('mousedown', e => { const b = e.target.closest('[data-mention]'); if (b) { e.preventDefault(); pickMention($('#comment-form textarea'), b.dataset.mention); } });

// ---- notifications: the bell shows how many are unread; a click lists them; choosing one opens its record ----
async function loadBell(open = false) {
  const n = await api('/api/notifications').catch(() => null); if (!n) return;
  $('#bell-count').hidden = !n.unread; $('#bell-count').textContent = n.unread > 99 ? '99+' : n.unread;
  $('#bell').title = n.unread ? `${n.unread} unread notification${n.unread === 1 ? '' : 's'}` : 'Notifications';
  if (!open) return;
  $('#bell-panel').innerHTML = `<header><b>Notifications</b>${n.unread ? '<button type="button" class="subtle" data-bell-read>Mark all read</button>' : ''}</header>` + (n.items.map(i => `<button type="button" class="bell-item${i.read ? '' : ' unread'}" data-bell-open="${i.id}" data-table="${esc(i.table)}" data-record="${esc(i.record)}"><b>${esc(i.from)}</b> ${i.kind === 'mention' ? 'mentioned you on' : i.kind === 'assigned' ? 'assigned you' : i.kind === 'changed' ? 'changed' : 'replied on'} <b>${esc(i.title)}</b><span>${esc(i.snippet)}</span><small>${esc(ago(i.at))}</small></button>`).join('') || '<p class="panel-note">Nothing yet. You’ll hear here when someone mentions you, replies to a comment of yours, gives you a record or changes one you follow.</p>');
}
$('#bell').addEventListener('click', async () => { const p = $('#bell-panel'); p.hidden = !p.hidden; $('#bell').setAttribute('aria-expanded', String(!p.hidden)); if (!p.hidden) await loadBell(true); });
$('#bell-panel').addEventListener('click', async e => {
  const item = e.target.closest('[data-bell-open]');
  if (e.target.closest('[data-bell-read]')) { await api('/api/notifications/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); return loadBell(true); }
  if (!item) return;
  await api('/api/notifications/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [Number(item.dataset.bellOpen)] }) });
  $('#bell-panel').hidden = true; loadBell();
  if (state.catalog.tables[item.dataset.table]) { if (state.table !== item.dataset.table) await showTable(item.dataset.table); openRecord(item.dataset.table, item.dataset.record); }
  else toast('You no longer have access to that table.', true);
});
document.addEventListener('click', e => { if (!$('#bell-panel').hidden && !e.target.closest('#bell-panel, #bell')) $('#bell-panel').hidden = true; });
loadBell(); setInterval(() => { if (document.visibilityState === 'visible') loadBell(); }, 120000);
