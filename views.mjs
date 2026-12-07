// SPDX-License-Identifier: AGPL-3.0-or-later
import { formatDate } from './src/settings.mjs';
import { fontLinks } from './src/themes.mjs';
import { viaWords, actorName } from './src/who.mjs';
export const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

export function layout(user = {}) {
  return `<!doctype html><html lang="en"${user.look || ''}><head>${fontLinks(user.fontCss)}<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tabella</title><link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="manifest" href="/assets/manifest.webmanifest"><link rel="apple-touch-icon" href="/assets/apple-touch-icon.png"><meta name="theme-color" content="#315b47"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Tabella"><link rel="stylesheet" href="/assets/tabulator.css"><link rel="stylesheet" href="/assets/style.css"><script src="/assets/htmx.js" defer></script><script src="/assets/tabulator.js" defer></script><script src="/assets/colors.js" defer></script><script src="/assets/timeline.js" defer></script><script src="/assets/app.js" defer></script><meta name="htmx-config" content='{"allowEval":false,"allowScriptTags":false}'></head><body>
<aside class="sidebar"><a class="brand" href="/"><span class="brand-mark">t</span>tabella</a><div class="workspace-label">WORKSPACE</div><label class="workspace"><span class="workspace-icon" id="workspace-icon">·</span><select id="workspace-select" aria-label="Workspace"></select></label><div class="nav-label">TABLES <span id="table-count"></span></div><nav aria-label="Tables" id="table-nav"></nav><div class="sidebar-note"><span class="dot"></span> Ordinary PostgreSQL<p>Every table here is a real table.<br>Your data stays independently usable.</p></div><div class="sidebar-footer"><span class="avatar">${esc((user.name || user.email || "?").split(/\s+/).map(w => w[0]).join("").slice(0, 2).toUpperCase())}</span><a id="whoami" href="/account" title="My account">${esc(user.name || user.email || "")}<small>${user.role === "admin" ? "Administrator · " : ""}My account</small></a>${user.role === "admin" ? '<a class="sign-out" href="/admin" title="Admin: users, groups, settings" aria-label="Admin">♧</a>' : ""}<button class="sign-out bell" id="bell" title="Notifications" aria-label="Notifications" aria-expanded="false">◔<span id="bell-count" class="bell-count" hidden></span></button><button class="sign-out" id="sign-out" title="Sign out" aria-label="Sign out">⎋</button></div></aside>
<div id="bell-panel" class="bell-panel" hidden></div>
<main><header class="topbar"><div><span class="breadcrumb" id="breadcrumb-workspace"></span><span class="slash">/</span><span id="breadcrumb-current"></span></div><span class="connection"><i></i>PostgreSQL <span id="connection-detail"></span></span></header>
<section class="page-heading"><div><div class="eyebrow" id="page-eyebrow">TABLE</div><h1 id="page-title">Loading<span class="heading-dot">.</span></h1><p id="page-subtitle"></p></div><div class="heading-actions"><details class="menu" id="table-menu" hidden><summary class="tool-button" title="Rename or delete this table">⋯ Table</summary><div class="menu-panel"><button data-table-action="rename">✎ Rename table…</button><button data-table-action="delete" class="danger-text">✕ Delete table…</button></div></details><button class="primary" id="new-record" hidden><span>＋</span> New record</button></div></section>
<section class="collection-shell"><div class="toolbar"><div class="view-bar"><div class="view-tabs" id="view-tabs" role="tablist" aria-label="Views"></div><div class="view-menu-panel" id="view-menu-panel" hidden></div></div><div class="toolbar-tools"><label class="search-wrap"><span>⌕</span><input id="search" type="search" placeholder="Search…" aria-label="Search this table"></label><div class="filter-wrap"><button class="tool-button" id="filter-toggle" aria-label="Filter"><span>☷</span> Filter <span id="filter-count" class="count"></span></button><div class="filter-panel wide" id="filter-panel" hidden></div></div><div class="filter-wrap"><button class="tool-button" id="fields-toggle" aria-label="Fields"><span>◫</span> Fields <span id="hidden-count" class="count"></span></button><div class="filter-panel" id="fields-panel" hidden></div></div><div class="filter-wrap"><button class="tool-button" id="color-toggle" aria-label="Colour"><span>◐</span> Colour <span id="color-count" class="count"></span></button><div class="filter-panel wide" id="color-panel" hidden></div></div><label class="sort-wrap"><span>↕</span><select id="sort" aria-label="Sort"></select></label><label class="sort-wrap" id="group-wrap"><span>☰</span><select id="group" aria-label="Group"></select></label><button class="tool-button" id="add-field" hidden><span>＋</span> Field</button></div></div>
<div id="readonly-note" class="readonly-note" hidden></div><div id="grid" aria-label="Records grid"></div><div id="gallery" class="gallery" hidden></div><div id="board" class="board" hidden></div><footer class="table-footer"><span id="record-count">Loading…</span><span id="grid-hint"></span><span id="save-status" role="status"><i></i>Up to date</span></footer></section>
<div class="below-table"><span><span class="tiny-square"></span>Made for browsing. Built on your database.</span></div></main>
<div id="scrim" class="scrim" hidden></div><aside id="drawer" class="drawer" role="dialog" aria-modal="true" aria-label="Record details" hidden><button class="close-drawer" id="close-drawer" aria-label="Close record details">×</button><div id="drawer-content"></div></aside><div id="toast" class="toast" role="status" hidden></div>
<dialog id="file-viewer" class="file-viewer" aria-label="Image viewer"><div class="viewer-bar"><span id="viewer-name"></span><a id="viewer-download" class="tool-button" href="#" download>↓ Download</a><button type="button" id="viewer-close" class="tool-button" aria-label="Close">✕</button></div>
<button type="button" id="viewer-prev" class="viewer-step" aria-label="Previous image" hidden>‹</button><img id="viewer-image" alt=""><button type="button" id="viewer-next" class="viewer-step" aria-label="Next image" hidden>›</button></dialog>
<dialog id="sync-dialog" class="dialog"><form id="sync-form"><h2>Sync a table here</h2><p class="panel-note">A live, read-only copy of a table from another workspace. It is always up to date, and people can be given the copy without being given the original.</p>
<label>Table<select name="source"></select></label><label>Call it<input name="label" required maxlength="80" autocomplete="off"></label>
<div class="field-label">Fields to show</div><div id="sync-fields" class="group-picks"></div>
<div class="form-actions"><button type="button" class="tool-button" data-close-dialog>Cancel</button><button type="submit" class="primary">Sync it here</button></div></form></dialog>
<dialog id="field-dialog" class="dialog"><form method="dialog" id="field-form"><h2>Add a field</h2>
<label>Name<input name="label" required maxlength="80" autocomplete="off"></label>
<label>Type<select name="type" id="field-type"></select></label>
<label id="field-options" hidden>Options, one per line<textarea name="options" rows="5" placeholder="To do&#10;Doing&#10;Done"></textarea></label>
<label id="field-target" hidden>Link to<select name="target" id="field-target-select"></select></label>
<div id="field-calc" hidden><label>Through the link<select name="calc_link" id="calc-link"></select></label><label id="calc-field-wrap">Show field<select name="calc_field" id="calc-field"></select></label>
<label id="calc-fn-wrap">Combine as<select name="calc_fn"><option value="sum">Sum</option><option value="avg">Average</option><option value="min">Smallest</option><option value="max">Largest</option><option value="count_filled">Count of filled values</option><option value="join">All values, joined</option></select></label></div>
<label id="field-formula" hidden>Formula<textarea name="formula" rows="3" placeholder="{Price} * {Qty}"></textarea></label><label id="field-prompt" hidden>What should the AI write?<textarea name="prompt" rows="4" placeholder="Describe {Title} in one sentence for a catalogue, using {Medium} and {Year}."></textarea></label>
<div id="field-button" hidden><label>The button says<input name="btn_text" maxlength="40" placeholder="e.g. Open map"></label>
<label>Pressing it<select name="btn_action" id="btn-action"><option value="url">opens a link</option><option value="automation">runs an automation on the record</option><option value="webhook">calls a webhook with the record</option></select></label>
<label data-btn="url">Link<input name="btn_url" placeholder="https://maps.google.com/?q={Address}"></label>
<label data-btn="automation" hidden>Automation<select name="btn_automation" id="btn-automation"></select></label>
<label data-btn="webhook" hidden>Webhook address<input name="btn_hook" placeholder="https://n8n.example.com/webhook/…"></label>
<label>Looks<select name="btn_style"><option value="plain">Plain</option><option value="primary">Filled</option><option value="danger">Red (take care)</option></select></label>
<label>Ask first (optional)<input name="btn_confirm" maxlength="200" placeholder="e.g. Send this to the framer?"></label>
<label>Who can press it<select name="btn_who"><option value="everyone">Everyone who can open the record</option><option value="editors">Only people who can edit this table</option></select></label></div>
<p class="panel-note" id="field-note"></p><div class="form-notice error" id="field-error" hidden></div>
<div class="form-actions"><button value="cancel" class="tool-button" formnovalidate>Cancel</button><button class="primary" value="add" id="field-add">Add field</button></div></form></dialog></body></html>`;
}

// Baserow-style option colours ("light-blue", "dark-green") reduce to one of ten hues with CSS classes.
const HUES = ['blue', 'cyan', 'green', 'yellow', 'orange', 'red', 'brown', 'purple', 'pink', 'gray'];
export const hueOf = (options, value) => {
  const color = (options || []).find(o => o.value === value)?.color || '';
  return HUES.find(h => color.includes(h)) || 'gray';
};
const chip = (options, value) => `<span class="opt c-${hueOf(options, value)}">${esc(value)}</span>`;
export const msChip = (options, v) => `<span class="opt c-${hueOf(options, v)}" data-value="${esc(v)}">${esc(v)}<button type="button" data-ms-remove aria-label="Remove ${esc(v)}">×</button></span>`;
const isImage = f => (f.is_image || /^image\//.test(f.mime_type || '')) && !/heic|heif|tiff|photoshop|psd/i.test(f.mime_type || '') && !/\.(heic|heif|tiff?|psd)$/i.test(f.visible_name || f.name || ''); // what the viewer can show
const fileUrl = (f, size) => f.local ? `/files/${size}/${encodeURIComponent(f.name)}` : null;

function displayValue(cat, c, row, dateFormat) {
  const v = row[c.name];
  if (c.kind === 'votes') { const who = row['voters:' + c.name] || []; return `<span class="value-text">▲ ${Number(v) || 0}</span>${who.length ? `<small class="voters">${esc(who.join(', '))}</small>` : ''}`; }
  if (c.kind === 'link') return v?.length ? `<div class="link-chips">${v.map(x => `<button class="link-chip" hx-get="/fragments/record/${esc(c.ref.replace('.', '/'))}/${esc(x.id)}" hx-target="#drawer-content">${esc(x.label ?? '#' + x.id)} <span>↗</span></button>`).join('')}</div>` : '<span class="empty">None</span>';
  if (c.kind === 'fk') return v == null ? '<span class="empty">None</span>' : `<button class="link-chip" hx-get="/fragments/record/${esc(c.ref.replace('.', '/'))}/${esc(v)}" hx-target="#drawer-content">${esc(row['label:' + c.name] ?? '#' + v)} <span>↗</span></button>`;
  if (c.kind === 'file') return v?.length ? `<div class="file-list">${v.map(f => {
    const thumb = fileUrl(f, 'small');
    const href = fileUrl(f, 'original');
    return `<a class="file-item" ${href ? `href="${href}" download="${esc(f.visible_name || f.name)}" data-file-name="${esc(f.name)}" data-file-label="${esc(f.visible_name || f.name)}"${isImage(f) ? ' data-file-image' : ''}` : ''}>${thumb ? `<img src="${thumb}" alt="">` : '<span class="file-icon">▤</span>'}<span>${esc(f.visible_name || f.name)}<small>${f.local ? 'Stored locally' : 'Not downloaded yet'}</small></span></a>`;
  }).join('')}</div>` : '<span class="empty">None</span>';
  if (v === null || v === undefined || v === '') return '<span class="empty">Empty</span>';
  if (c.kind === 'multiple_select') return v.length ? `<div class="chips">${v.map(x => chip(c.options, x)).join('')}</div>` : '<span class="empty">None</span>';
  if (c.kind === 'single_select') return chip(c.options, v);
  if (c.kind === 'boolean') return v ? '✓ Yes' : '— No';
  if (c.kind === 'date') return esc(formatDate(v, dateFormat));
  if (c.kind === 'lookup') return Array.isArray(v) && v.length ? `<div class="link-chips">${v.map(x => `<span class="link-chip">${esc(x)}</span>`).join('')}</div>` : '<span class="empty">None</span>';
  if (c.kind === 'created_time' || c.kind === 'modified_time') return esc(new Date(String(v).replace(' ', 'T')).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }));
  if (c.kind === 'email') return `<a class="cell-link" href="mailto:${esc(v)}">${esc(v)}</a>`;
  if (c.kind === 'person') return personChip(v);
  if (c.kind === 'people') return v.length ? `<div class="chips people">${v.map(personChip).join('')}</div>` : '<span class="empty">No one</span>';
  if (c.kind === 'url') return /^https?:\/\//i.test(v) ? `<a class="cell-link" href="${esc(v)}" target="_blank" rel="noopener noreferrer">${esc(v)}</a>` : esc(v);
  if (c.kind === 'currency') { const n = Number(v); return Number.isFinite(n) ? esc(n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })) : esc(v); }
  if (c.kind === 'formula') return `<span class="value-text">${typeof v === 'boolean' ? (v ? '✓ Yes' : '— No') : esc(v)}</span>${c.formula ? `<small class="formula-src">= ${esc(c.formula)}</small>` : ''}`;
  if (c.kind === 'json' || c.kind === 'unsupported') return `<code class="raw">${esc(typeof v === 'string' ? v : JSON.stringify(v))}</code>`;
  return `<span class="value-text">${esc(v)}</span>`;
}

function editor(c, row) {
  const v = row[c.name];
  const attrs = `data-col="${esc(c.name)}" data-kind="${c.kind}" name="${esc(c.name)}"`;
  if (c.kind === 'boolean') return `<input type="checkbox" ${attrs} ${v ? 'checked' : ''}>`;
  if (c.kind === 'long_text') return `<textarea ${attrs} rows="4">${esc(v)}</textarea>`;
  if (c.kind === 'date') return `<input type="date" ${attrs} value="${esc(v)}">`;
  if (c.kind === 'number' || c.kind === 'currency') return `<input inputmode="decimal" ${attrs} value="${esc(v)}">`;
  if (c.kind === 'email') return `<input type="email" ${attrs} value="${esc(v)}">`;
  if (c.kind === 'person') { // the people who can read this table, plus whoever is there now
    const list = [...drawnPeople, ...(v && !drawnPeople.some(p => p.email.toLowerCase() === String(v).toLowerCase()) ? [{ email: v, name: v }] : [])];
    return `<select ${attrs}><option value=""${v ? '' : ' selected'}>—</option>${list.map(p => `<option value="${esc(p.email.toLowerCase())}"${p.email.toLowerCase() === String(v ?? '').toLowerCase() ? ' selected' : ''}>${esc(p.name || p.email)}</option>`).join('')}</select>`;
  }
  if (c.kind === 'url') return `<input type="url" ${attrs} value="${esc(v)}" placeholder="https://">`;
  if (c.kind === 'single_select' && c.options?.length) {
    const opts = [...new Set([...c.options.map(o => o.value), ...(v ? [v] : [])])];
    return `<select ${attrs}><option value=""${v ? '' : ' selected'}>—</option>${opts.map(o => `<option${o === v ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  }
  if (c.kind === 'people') { // tick the people; anyone already there who can no longer see the table stays listed
    const chosen = (v || []).map(x => String(x).toLowerCase());
    const list = [...drawnPeople, ...chosen.filter(e => !drawnPeople.some(p => p.email.toLowerCase() === e)).map(e => ({ email: e, name: e }))];
    return `<div class="people-picks" ${attrs}>${list.map(p => `<label class="check"><input type="checkbox" value="${esc(p.email.toLowerCase())}"${chosen.includes(p.email.toLowerCase()) ? ' checked' : ''}>${esc(p.name || p.email)}</label>`).join('') || '<span class="empty">No one can see this table yet.</span>'}</div>`;
  }
  if (c.kind === 'multiple_select') {
    const chosen = v || [];
    const rest = (c.options || []).map(o => o.value).filter(o => !chosen.includes(o));
    return `<div class="ms" ${attrs}>${chosen.map(x => msChip(c.options, x)).join('')}<select data-ms-add aria-label="Add ${esc(c.label)}"><option value="">＋ Add…</option>${rest.map(o => `<option>${esc(o)}</option>`).join('')}<option value="__other">Other…</option></select></div>`;
  }
  return `<input ${attrs} value="${esc(v)}">`;
}

function linkEditor(c, row, id, t) {
  const v = row[c.name] || [];
  const path = c.ref.replace('.', '/');
  return `<div class="link-editor" data-link="${esc(c.name)}" data-ref="${esc(c.ref)}" data-table="${esc(t.key)}" data-id="${esc(id)}"><div class="link-chips">${v.map(x => `<span class="link-chip"><button type="button" class="link-open" hx-get="/fragments/record/${esc(path)}/${esc(x.id)}" hx-target="#drawer-content">${esc(x.label ?? '#' + x.id)} <span>↗</span></button><button type="button" class="link-remove" data-unlink="${esc(x.id)}" aria-label="Remove link to ${esc(x.label)}">×</button></span>`).join('')}</div>
<div class="link-add"><input type="search" data-link-search placeholder="＋ Link a record…" aria-label="Search records to link" autocomplete="off"><div class="link-results" hidden></div></div></div>`;
}

function fileEditor(c, row, id, t) {
  const files = row[c.name] || [];
  return `<div class="file-editor" data-files="${esc(c.name)}" data-table="${esc(t.key)}" data-id="${esc(id)}"><div class="file-list">${files.map(f => {
    const thumb = fileUrl(f, 'small'), href = fileUrl(f, 'original');
    return `<div class="file-item">${thumb && (f.is_image || /^image\//.test(f.mime_type || '')) ? `<img src="${thumb}" alt="">` : '<span class="file-icon">▤</span>'}<span>${href ? `<a href="${href}" download="${esc(f.visible_name || f.name)}" data-file-name="${esc(f.name)}" data-file-label="${esc(f.visible_name || f.name)}"${isImage(f) ? ' data-file-image' : ''}>${esc(f.visible_name || f.name)}</a>` : esc(f.visible_name || f.name)}<small>${f.size ? `${Math.max(1, Math.round(f.size / 1024))} KB` : ''}</small></span><button type="button" class="file-remove" data-file-remove="${esc(f.name)}" aria-label="Remove ${esc(f.visible_name || f.name)}">×</button></div>`;
  }).join('')}</div><div class="file-actions"><label class="tool-button file-pick">＋ Add files<input type="file" multiple hidden data-file-upload></label><span class="panel-note">Up to 25 MB each.</span></div></div>`;
}

// A button field: the same markup in the grid, the record panel and gallery cards (public/app.js presses it).
export function buttonHtml(t, c, id) {
  const b = c.button || {}, off = b.who === 'editors' && (t.readOnlyReason || !t.can_update);
  return `<span class="cell-button is-${esc(b.style || 'plain')}${off ? ' is-off' : ''}" role="button" tabindex="${off ? -1 : 0}" ${off ? 'aria-disabled="true" title="For people who can edit this table"' : ''} data-button="${esc(c.name)}" data-button-table="${esc(t.key)}" data-button-id="${esc(id)}"${b.confirm ? ` data-button-confirm="${esc(b.confirm)}"` : ''}>${esc(b.text || 'Button')}</span>`;
}
// A person field's value is an email address; it is shown as the person's name when they have an account here.
let drawnPeople = []; // set for the length of one (synchronous) recordView
const initials = s => String(s).split(/[\s@.]+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('');
function personChip(v) {
  const p = drawnPeople.find(x => x.email.toLowerCase() === String(v).toLowerCase()), name = p?.name || v;
  return `<span class="person-chip" title="${esc(v)}"><i>${esc(initials(name))}</i>${esc(name)}</span>`;
}
export function recordView(cat, t, row, { isNew = false, history = [], dateFormat, people = [] } = {}) {
  drawnPeople = people;
  const id = isNew ? '' : row[t.idColumn];
  const title = isNew ? `New ${t.label.replace(/s$/, '').toLowerCase()}` : row[t.displayColumn] ?? `Record ${id}`;
  const img = t.columns.filter(c => c.kind === 'file').flatMap(c => row[c.name] || []).find(f => f.local && (f.is_image || /^image\//.test(f.mime_type || '')));
  const primary = t.columns.find(c => c.name === t.displayColumn);
  const visible = t.columns.filter(c => !c.hidden && c.name !== t.displayColumn && !(isNew && (c.kind === 'link' || c.kind === 'file' || c.name === t.idColumn)));
  const editable = (primary?.editable) || visible.some(c => c.editable || c.linkEditable);
  const expected = Object.fromEntries(t.columns.filter(c => c.editable).map(c => [c.name, row[c.name] ?? null]));
  const field = c => {
    if (c.kind === 'button') return isNew ? '' : `<div class="field"><div class="field-label">${esc(c.label)}${c.description ? `<small class="field-help">${esc(c.description)}</small>` : ''}</div><div class="field-value">${buttonHtml(t, c, id)}</div></div>`;
    if (c.kind === 'votes') return isNew ? '' : `<div class="field"><div class="field-label">${esc(c.label)}${c.description ? `<small class="field-help">${esc(c.description)}</small>` : ''}</div><div class="field-value"><span class="vote${row['voted:' + c.name] ? ' is-mine' : ''}" role="button" tabindex="0" aria-pressed="${!!row['voted:' + c.name]}" data-vote="${esc(c.name)}" data-vote-table="${esc(t.key)}" data-vote-id="${esc(id)}">▲ <b>${Number(row[c.name]) || 0}</b></span> <small class="voters">${esc((row['voters:' + c.name] || []).join(', '))}</small></div></div>`;
    if (c.kind === 'file' && !isNew && c.canUpdate && !t.readOnlyReason) return `<div class="field is-editable"><div class="field-label">${esc(c.label)}${c.description ? `<small class="field-help">${esc(c.description)}</small>` : ''}</div>${fileEditor(c, row, id, t)}</div>`;
    if (c.kind === 'link' && !isNew && c.link?.canEdit && !t.readOnlyReason) return `<div class="field is-editable"><div class="field-label">${esc(c.label)}${c.description ? `<small class="field-help">${esc(c.description)}</small>` : ''}</div>${linkEditor(c, row, id, t)}</div>`;
    return `<div class="field${c.editable ? ' is-editable' : ''}"><div class="field-label">${esc(c.label)}${c.description ? `<small class="field-help">${esc(c.description)}</small>` : ''}${c.editable ? '' : ' <span class="field-type">read-only</span>'}${c.ai && c.editable && !isNew && !t.readOnlyReason ? ` <button type="button" class="tool-button ai-generate" data-ai-generate="${esc(c.name)}" title="${esc('Write this from the record: ' + c.ai.prompt)}">✨ Generate</button>` : ''}</div>${c.editable ? editor(c, row) : `<div class="field-value">${displayValue(cat, c, row, dateFormat)}</div>`}</div>`;
  };
  return `<div class="drawer-hero${img ? ' has-photo' : ''}">${img ? `<a href="${fileUrl(img, 'original')}" target="_blank" rel="noopener"><img src="${fileUrl(img, 'card_cover')}" alt=""></a>` : `<div class="hero-monogram">${isNew ? '＋' : esc(String(title).trim().charAt(0).toUpperCase() || '#')}</div>`}<span class="hero-tag">${esc(t.label.toUpperCase())}${isNew ? ' · NEW' : ' · ' + esc(id)}</span></div>
<div class="drawer-body"><div class="eyebrow">${esc(t.label.toUpperCase())}</div><h2>${esc(title)}</h2>
${t.readOnlyReason ? `<p class="drawer-description">Read-only: ${esc(t.readOnlyReason)}</p>` : ''}
<form id="record-form" data-table="${esc(t.key)}" data-id="${esc(id)}" data-new="${isNew ? '1' : ''}" data-expected="${esc(JSON.stringify(expected))}">
${primary?.editable ? `<label class="field">${esc(primary.label)}${editor(primary, row)}</label>` : ''}
${visible.map(field).join('')}
${editable ? `<div class="form-notice" id="record-notice" role="status" hidden></div><div class="form-actions">${!isNew && t.can_delete && !t.readOnlyReason ? `<button type="button" class="danger" data-delete-record>Delete record</button>` : ''}<button type="submit" class="primary">${isNew ? 'Add record' : 'Save changes'} <span>↗</span></button></div>` : ''}
</form>${!isNew && t.idColumn ? `<div class="record-buttons" id="record-buttons" hidden></div><section class="record-comments" id="record-comments" data-table="${esc(t.key)}" data-id="${esc(id)}"><h3>Comments <span class="count" id="comment-count"></span><button type="button" class="subtle follow-toggle" id="follow-toggle" hidden title="Hear in your bell when this record changes or someone comments on it">Follow</button></h3><div id="comment-list" class="comment-list"></div>
<form id="comment-form"><div class="comment-box"><textarea name="body" rows="2" maxlength="5000" placeholder="Write a comment. Type @ to mention someone." aria-label="New comment"></textarea><div id="mention-menu" class="mention-menu" hidden></div></div>
<div class="form-actions"><button type="submit" class="primary">Comment</button></div></form></section>` : ''}${history.length ? `<div class="record-history"><h3>History</h3><ul>${history.map(h => `<li><b>${esc(actorName(h))}</b>${esc(viaWords(h))} · ${esc(new Date(h.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))} · ${h.op === 'INSERT' ? 'added it' : h.op === 'DELETE' ? 'deleted it' : 'changed ' + esc((h.changed || []).map(k => t.columns.find(c => c.name === k)?.label || k).join(', '))}${h.op === 'UPDATE' && !t.readOnlyReason && !isNew ? ` <button type="button" class="subtle history-undo" data-revert="${esc(h.id)}" title="Put these fields back to what they were before this change">Undo</button>` : ''}</li>`).join('')}</ul></div>` : ''}<p class="form-footnote">${isNew ? 'Links and attachments can be added after the record exists.' : `${esc(t.schema)}.${esc(t.name)} · row ${esc(t.idColumn)} = ${esc(id)}. Saves only if the fields you changed still match what you saw.`}</p></div>`;
}

// ---- a record on paper: a page of its own, laid out for printing or saving as a PDF from the browser ----
// Everything optional is on the page already and switched by the boxes at the top (which are not printed), so
// changing what to include never reloads or re-reads anything.
function printValue(cat, c, row, dateFormat) {
  const v = row[c.name];
  if (c.kind === 'link') return v?.length ? v.map(x => esc(x.label ?? '#' + x.id)).join(', ') : '';
  if (c.kind === 'fk') return v == null ? '' : esc(row['label:' + c.name] ?? '#' + v);
  if (c.kind === 'file') return (v || []).filter(f => !(f.local && isImage(f))).map(f => `<span class="p-file">▤ ${esc(f.visible_name || f.name)}</span>`).join(' ');
  if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) return '';
  if (c.kind === 'long_text') return `<div class="p-long">${esc(v)}</div>`;
  if (c.kind === 'boolean') return v ? 'Yes' : 'No';
  if (c.kind === 'formula') return typeof v === 'boolean' ? (v ? 'Yes' : 'No') : esc(v);
  if (c.kind === 'button') return '';
  return displayValue(cat, c, row, dateFormat);
}
export function printView(cat, t, row, { dateFormat, fields = null, viewName = '', comments = [], history = [], workspace = '', printedBy = '' } = {}) {
  const id = row[t.idColumn], title = row[t.displayColumn] ?? `Record ${id}`;
  const all = t.columns.filter(c => !c.hidden && c.name !== t.displayColumn && c.name !== t.idColumn && c.kind !== 'button');
  const inView = fields ? new Set(fields) : null;
  const ordered = inView ? [...all].sort((a, b) => (fields.indexOf(a.name) + 1 || 1e6) - (fields.indexOf(b.name) + 1 || 1e6)) : all;
  const pictures = t.columns.filter(c => c.kind === 'file' && !c.hidden).flatMap(c => (row[c.name] || []).filter(f => f.local && isImage(f)).map(f => ({ f, c })));
  const line = c => {
    const html = printValue(cat, c, row, dateFormat), wide = c.kind === 'long_text' && html;
    const picsOnly = c.kind === 'file' && !html && pictures.some(p => p.c === c);
    return `<div class="p-field${html ? '' : ' is-empty'}${wide ? ' is-wide' : ''}${inView && !inView.has(c.name) ? ' not-in-view' : ''}${picsOnly ? ' pics-only' : ''}" data-field="${esc(c.name)}"><dt>${esc(c.label)}</dt><dd>${html || (picsOnly ? `${pictures.filter(p => p.c === c).length} picture${pictures.filter(p => p.c === c).length === 1 ? '' : 's'}, below` : '<span class="p-none">—</span>')}</dd></div>`;
  };
  const when = d => esc(new Date(d).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }));
  const box = (name, label, on) => `<label><input type="checkbox" data-show="${name}"${on ? ' checked' : ''}> ${label}</label>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · ${esc(t.label)}</title>
<style>
:root{--ink:#1d2420;--soft:#667068;--line:#d9ddd6;--accent:#2f4a3c}
*{box-sizing:border-box}html{background:#eceee9}body{margin:0;font:13px/1.45 "Inter",-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;color:var(--ink)}
.p-bar{position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;gap:6px 18px;align-items:center;padding:10px 20px;background:#fffffff2;border-bottom:1px solid var(--line);font-size:12px}
.p-bar button{font:inherit;font-weight:600;background:var(--accent);color:#fff;border:0;border-radius:6px;padding:7px 16px;cursor:pointer}.p-bar a{color:var(--soft)}.p-bar label{display:flex;gap:5px;align-items:center;cursor:pointer}.p-bar .grow{flex:1}
.sheet{background:#fff;max-width:800px;margin:22px auto;padding:46px 54px;box-shadow:0 2px 18px #0000001a}
header{display:flex;justify-content:space-between;align-items:flex-end;gap:20px;border-bottom:2px solid var(--ink);padding-bottom:12px;margin-bottom:20px}
.eyebrow{font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--soft)}h1{font:600 26px/1.15 "Fraunces",Georgia,"Times New Roman",serif;margin:4px 0 0}
.p-id{font-size:11px;color:var(--soft);white-space:nowrap}
dl{display:grid;grid-template-columns:1fr 1fr;gap:0 34px;margin:0}body.one-col dl{grid-template-columns:1fr}
.p-field{padding:7px 0;border-bottom:1px solid var(--line);break-inside:avoid;min-width:0}.p-field.is-wide{grid-column:1/-1}
dt{font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--soft);margin-bottom:2px}dd{margin:0;overflow-wrap:anywhere}
.p-long{white-space:pre-wrap}.p-none{color:#b6bbb3}.p-file{white-space:nowrap}
.opt,.link-chip{display:inline-block;border:1px solid var(--line);border-radius:10px;padding:0 8px;margin:0 3px 2px 0;font-size:12px;background:#f5f6f2}.chips,.link-chips{display:inline}
a{color:inherit;text-decoration:none}.empty{color:#b6bbb3}
body:not(.show-empty) .p-field.is-empty,.p-field.pics-only{display:none!important}body:not(.show-all) .p-field.not-in-view{display:none}body:not(.show-pictures) .p-pictures{display:none}
body:not(.show-comments) .p-comments{display:none}body:not(.show-history) .p-history{display:none}
h2{font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--soft);margin:26px 0 8px;font-weight:600}
.p-pictures .grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}.p-pictures figure{margin:0;break-inside:avoid}.p-pictures img{width:100%;max-height:330px;object-fit:contain;background:#f5f6f2;display:block}.p-pictures figcaption{font-size:10px;color:var(--soft);margin-top:3px}
.p-note{padding:6px 0;border-bottom:1px solid var(--line);break-inside:avoid}.p-note b{font-weight:600}.p-note small{color:var(--soft)}.p-note div{white-space:pre-wrap}
footer{margin-top:26px;font-size:10px;color:var(--soft);display:flex;justify-content:space-between}
@page{margin:16mm}
@media print{html{background:#fff}.p-bar{display:none}.sheet{box-shadow:none;margin:0;padding:0;max-width:none}}
@media (max-width:640px){.sheet{margin:0;padding:22px 18px}dl{grid-template-columns:1fr}}
</style></head><body class="show-pictures">
<div class="p-bar"><button type="button" id="p-print">Print or save as PDF</button>
${box('pictures', 'Pictures', true)}${box('empty', 'Empty fields', false)}${inView ? box('all', `Fields not in “${esc(viewName)}”`, false) : ''}${box('comments', `Comments (${comments.length})`, false)}${box('history', 'History', false)}<label><input type="checkbox" data-body="one-col"> One column</label>
<span class="grow"></span><a href="/#/${esc(t.schema)}/${esc(t.name)}?record=${esc(id)}">Back to the record</a></div>
<div class="sheet"><header><div><div class="eyebrow">${esc(workspace ? `${workspace} · ` : '')}${esc(t.label)}</div><h1>${esc(title)}</h1></div><div class="p-id">#${esc(id)}</div></header>
<dl>${ordered.map(line).join('')}</dl>
${pictures.length ? `<section class="p-pictures"><h2>Pictures</h2><div class="grid">${pictures.map(({ f, c }) => `<figure><img src="${fileUrl(f, 'original')}" alt=""><figcaption>${esc(c.label)} · ${esc(f.visible_name || f.name)}</figcaption></figure>`).join('')}</div></section>` : ''}
<section class="p-comments"><h2>Comments</h2>${comments.length ? comments.map(m => `<div class="p-note"><b>${esc(m.author_name || 'Someone')}</b> <small>${when(m.created_at)}</small><div>${esc(m.body)}</div></div>`).join('') : '<div class="p-note"><small>No comments.</small></div>'}</section>
<section class="p-history"><h2>History</h2>${history.length ? history.map(h => `<div class="p-note"><b>${esc(h.actor || h.db_role || '')}</b> <small>${when(h.at)}</small><div>${esc(h.op === 'INSERT' ? 'Added the record' : h.op === 'DELETE' ? 'Deleted the record' : `Changed ${(h.changed || []).map(n => t.columns.find(c => c.name === n)?.label || n).join(', ')}`)}</div></div>`).join('') : '<div class="p-note"><small>No history kept for this table.</small></div>'}</section>
<footer><span>Tabella${printedBy ? ` · printed by ${esc(printedBy)}` : ''}</span><span>${when(new Date())}</span></footer></div>
<script src="/assets/print.js" defer></script></body></html>`;
}
