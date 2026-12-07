// SPDX-License-Identifier: AGPL-3.0-or-later
'use strict';
// Colour by rule, and the summary bar. Part of each view's saved settings:
//   rowColors:  [{ column, op, value, color }]            colour a whole record (grid row, card, calendar entry, bar)
//   cellColors: [{ field, column, op, value, color }]     colour the cells of one field, by a rule on any field
//   summary:    { field: 'sum' | 'avg' | 'min' | 'max' | 'count' | 'empty' | 'unique' | 'checked' }
// The first rule that holds wins. A rule on a single-choice field can also say "its option's colour".
// Rules are worked out here in the browser from the record as you see it; summaries come from PostgreSQL, over every
// record that matches the view's filters and search. Uses app.js's state and helpers at run time.
const TINTS = { blue: '#4a7fbf', cyan: '#3f9aa0', green: '#4e9a46', yellow: '#c9a227', orange: '#d07a32', red: '#c4504a', brown: '#8a6444', purple: '#7e5fb8', pink: '#c45c93', gray: '#8a8f8c' };
const TINT_NAMES = { blue: 'Blue', cyan: 'Teal', green: 'Green', yellow: 'Yellow', orange: 'Orange', red: 'Red', brown: 'Brown', purple: 'Purple', pink: 'Pink', gray: 'Grey' };
const COLOR_OPS = { is: 'is', is_not: 'is not', contains: 'contains', not_contains: 'doesn’t contain', gt: 'is more than', lt: 'is less than', has: 'has', has_not: 'doesn’t have', empty: 'is empty', not_empty: 'is not empty', option: 'by its option’s colour' };

function ruleValue(r, c) { // the value as a person reads it
  const v = r[c.name];
  if (c.kind === 'fk') return r['label:' + c.name] ?? v;
  if (c.kind === 'link') return (v || []).map(x => x.label);
  if (c.kind === 'file') return (v || []).map(x => x.visible_name || x.name);
  return v;
}
function ruleHolds(r, rule, t) {
  const c = t.columns.find(x => x.name === rule.column); if (!c) return false;
  const v = ruleValue(r, c), list = Array.isArray(v) ? v.map(String) : null;
  const blank = v == null || v === '' || (list && !list.length);
  const s = list ? list.join(', ') : blank ? '' : String(v), want = String(rule.value ?? '');
  const num = (a, b) => a !== '' && b !== '' && isFinite(a) && isFinite(b);
  switch (rule.op) {
    case 'option': return !blank;
    case 'empty': return blank;
    case 'not_empty': return !blank;
    case 'is': return c.kind === 'boolean' ? (v === true) === (want === 'true') : num(s, want) ? Number(s) === Number(want) : list ? list.some(x => x.toLowerCase() === want.toLowerCase()) : s.toLowerCase() === want.toLowerCase();
    case 'is_not': return !ruleHolds(r, { ...rule, op: 'is' }, t);
    case 'contains': return want !== '' && s.toLowerCase().includes(want.toLowerCase());
    case 'not_contains': return want === '' || !s.toLowerCase().includes(want.toLowerCase());
    case 'has': return !!list && list.some(x => x.toLowerCase() === want.toLowerCase());
    case 'has_not': return !list || !list.some(x => x.toLowerCase() === want.toLowerCase());
    case 'gt': return !blank && want !== '' && (num(s, want) ? Number(s) > Number(want) : s.slice(0, 10) > want);
    case 'lt': return !blank && want !== '' && (num(s, want) ? Number(s) < Number(want) : s.slice(0, 10) < want);
    default: return false;
  }
}
const ruleHue = (r, rule, t) => rule.op === 'option' ? hueOf(t.columns.find(x => x.name === rule.column)?.options, r[rule.column]) : rule.color;
const ruleReady = rule => ['empty', 'not_empty', 'option'].includes(rule.op) || (rule.value !== '' && rule.value != null);
// The colour of a whole record, and of one of its cells, by the view's rules (null: none).
function rowTint(r) { const t = table(); for (const rule of cfg().rowColors || []) if (ruleReady(rule) && ruleHolds(r, rule, t)) return TINTS[ruleHue(r, rule, t)] || null; return null; }
function cellTint(r, field) { const t = table(); for (const rule of cfg().cellColors || []) if (rule.field === field && ruleReady(rule) && ruleHolds(r, rule, t)) return TINTS[ruleHue(r, rule, t)] || null; return null; }
// For cards, calendar entries and timeline bars drawn as HTML text.
const tintAttr = r => { const c = rowTint(r); return c ? ` data-tint style="--tint:${c}"` : ''; };
function paintRow(row) { const el = row.getElement(), c = rowTint(row.getData()); el.classList.toggle('has-tint', !!c); if (c) el.style.setProperty('--tint', c); else el.style.removeProperty('--tint'); }
function paintCell(cell, r, field) { const c = cellTint(r, field), el = cell.getElement(); el.classList.toggle('has-cell-tint', !!c); if (c) el.style.setProperty('--cell-tint', c); else el.style.removeProperty('--cell-tint'); }

// ---- the Colour panel ----
function colorOps(c) { const ops = (state.catalog.filterOps[c.kind] || []).filter(o => COLOR_OPS[o]); return c.kind === 'single_select' ? ['option', ...ops] : ops; }
const colorable = () => viewColumns(table()).filter(c => colorOps(c).length);
function colorValueInput(c, rule, path) {
  if (['empty', 'not_empty', 'option'].includes(rule.op)) return '<span class="filter-novalue"></span>';
  if (c.kind === 'boolean') return `<select data-c="value" data-p="${path}"><option value="true"${rule.value === 'true' ? ' selected' : ''}>checked</option><option value="false"${rule.value === 'false' ? ' selected' : ''}>unchecked</option></select>`;
  if ((c.kind === 'single_select' || c.kind === 'multiple_select') && c.options?.length) return `<select data-c="value" data-p="${path}"><option value="">Choose…</option>${c.options.map(o => `<option${o.value === rule.value ? ' selected' : ''}>${esc(o.value)}</option>`).join('')}</select>`;
  if (c.kind === 'person' || c.kind === 'people') return `<select data-c="value" data-p="${path}"><option value="">Choose…</option>${personOptions(rule.value)}</select>`;
  return `<input type="${c.kind === 'date' ? 'date' : 'text'}" data-c="value" data-p="${path}" value="${esc(rule.value ?? '')}" placeholder="Value">`;
}
function renderColorPanel() {
  const t = table(), cols = colorable(), all = viewColumns(t).filter(c => !isHidden(c.name) && c.kind !== 'button');
  const swatch = (rule, path) => rule.op === 'option' ? '<span class="tint-auto" title="Each option’s own colour">◉</span>' : `<select class="tint-pick" data-c="color" data-p="${path}" style="--tint:${TINTS[rule.color] || TINTS.yellow}" aria-label="Colour">${Object.keys(TINTS).map(h => `<option value="${h}"${h === rule.color ? ' selected' : ''}>${TINT_NAMES[h]}</option>`).join('')}</select>`;
  const cond = (rule, path) => { const c = t.columns.find(x => x.name === rule.column) || cols[0];
    return `<select data-c="column" data-p="${path}" aria-label="Field">${cols.map(x => `<option value="${esc(x.name)}"${x.name === c.name ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select>
<select data-c="op" data-p="${path}" aria-label="Comparison">${colorOps(c).map(o => `<option value="${o}"${o === rule.op ? ' selected' : ''}>${COLOR_OPS[o]}</option>`).join('')}</select>${colorValueInput(c, rule, path)}`; };
  const rows = cfg().rowColors || [], cells = cfg().cellColors || [];
  $('#color-panel').innerHTML = `<h3>Colour ${esc(t.label)}</h3>
<h4>Whole records</h4>${rows.length ? '' : '<p class="panel-empty">No rules. Records keep their plain look.</p>'}
${rows.map((r, i) => `<div class="color-rule">${swatch(r, 'rowColors.' + i)}<span class="filter-where">when</span>${cond(r, 'rowColors.' + i)}<button type="button" class="filter-remove" data-c-del="rowColors.${i}" aria-label="Remove rule">×</button></div>`).join('')}
<button type="button" class="subtle" data-c-add="rowColors">＋ Colour records when…</button>
<h4>Single cells</h4>${cells.length ? '' : '<p class="panel-empty">No rules. Colour one field’s cells, for example Price in red when it is more than 1000.</p>'}
${cells.map((r, i) => `<div class="color-rule is-cell"><span class="filter-where">In</span><select data-c="field" data-p="cellColors.${i}" aria-label="Cells of">${all.map(x => `<option value="${esc(x.name)}"${x.name === r.field ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select>${swatch(r, 'cellColors.' + i)}<span class="filter-where">when</span>${cond(r, 'cellColors.' + i)}<button type="button" class="filter-remove" data-c-del="cellColors.${i}" aria-label="Remove rule">×</button></div>`).join('')}
<button type="button" class="subtle" data-c-add="cellColors">＋ Colour cells when…</button>
<p class="panel-note">The first rule that holds wins. Colours belong to this view and are saved with it.</p>`;
}
const colorCount = () => [...(cfg().rowColors || []), ...(cfg().cellColors || [])].filter(ruleReady).length;
function colorsChanged() { // repaint whatever view is showing, and save
  saveView(); $('#color-count').textContent = colorCount() || ''; $('#color-toggle').classList.toggle('active', colorCount() > 0);
  if (state.view.type === 'grid') gridOp(g => g.getRows().forEach(r => r.reformat())); else if (state.view.type !== 'form') drawView();
}
document.addEventListener('click', e => {
  const toggle = e.target.closest?.('#color-toggle');
  if (toggle) { const p = $('#color-panel'); p.hidden = !p.hidden; $('#filter-panel').hidden = true; $('#fields-panel').hidden = true; if (!p.hidden) renderColorPanel(); return; }
  const panel = $('#color-panel'); if (!panel) return;
  const add = e.target.closest('[data-c-add]');
  if (add) {
    const key = add.dataset.cAdd, c = colorable()[0]; if (!c) return;
    const rule = { column: c.name, op: colorOps(c)[0], value: '', color: Object.keys(TINTS)[(cfg()[key] || []).length % 6 + (key === 'cellColors' ? 3 : 0)] || 'yellow' };
    if (key === 'cellColors') rule.field = c.name;
    cfg()[key] = [...(cfg()[key] || []), rule]; renderColorPanel(); colorsChanged(); return;
  }
  const del = e.target.closest('[data-c-del]');
  if (del) { const [key, i] = del.dataset.cDel.split('.'); cfg()[key].splice(Number(i), 1); renderColorPanel(); colorsChanged(); return; }
  if (!panel.hidden && !e.target.closest('#color-panel') && e.target.isConnected) panel.hidden = true;
});
let colorTimer;
function onColorEdit(e) {
  const el = e.target.closest?.('[data-c]'); if (!el || !$('#color-panel').contains(el)) return;
  const [key, i] = el.dataset.p.split('.'), rule = cfg()[key][Number(i)], t = table(), what = el.dataset.c;
  if (what === 'column') { const c = t.columns.find(x => x.name === el.value); rule.column = c.name; rule.op = colorOps(c)[0]; rule.value = ''; if (key === 'cellColors' && e.type === 'change' && !rule.touchedField) rule.field = rule.field || c.name; renderColorPanel(); }
  else if (what === 'op') { rule.op = el.value; if (['empty', 'not_empty', 'option'].includes(rule.op)) rule.value = ''; renderColorPanel(); }
  else if (what === 'color') { rule.color = el.value; el.style.setProperty('--tint', TINTS[el.value]); }
  else if (what === 'field') rule.field = el.value;
  else rule.value = el.value;
  clearTimeout(colorTimer); colorTimer = setTimeout(colorsChanged, e.type === 'input' ? 300 : 0);
}
document.addEventListener('change', onColorEdit);
document.addEventListener('input', e => { if (e.target.matches?.('#color-panel input[data-c]')) onColorEdit(e); });

// ---- the summary bar under the grid ----
const SUMMARIES = { count: 'Filled', empty: 'Empty', unique: 'Unique', sum: 'Sum', avg: 'Average', min: 'Smallest', max: 'Largest', checked: 'Checked' };
const DATE_SUMMARIES = { min: 'Earliest', max: 'Latest' };
function summaryChoices(c) {
  const numeric = ['number', 'currency', 'count', 'votes', 'autonumber'].includes(c.kind) || (c.kind === 'rollup' && ['sum', 'avg', 'min', 'max', 'count_filled'].includes(c.calc?.fn));
  if (['button', 'link', 'file', 'lookup', 'json', 'unsupported'].includes(c.kind)) return c.kind === 'link' || c.kind === 'file' ? [] : [];
  if (c.kind === 'boolean') return ['checked', 'count'];
  if (numeric) return ['sum', 'avg', 'min', 'max', 'count', 'empty', 'unique'];
  if (['date', 'timestamp', 'created_time', 'modified_time'].includes(c.kind)) return ['min', 'max', 'count', 'empty'];
  return ['count', 'empty', 'unique'];
}
const summaryLabel = (c, fn) => (['date', 'timestamp', 'created_time', 'modified_time'].includes(c.kind) && DATE_SUMMARIES[fn]) || SUMMARIES[fn] || fn;
function summaryText(c, fn, v) {
  if (v == null || v === '') return '—';
  if (['count', 'empty', 'unique', 'checked'].includes(fn)) return Number(v).toLocaleString();
  if (['date', 'timestamp', 'created_time', 'modified_time'].includes(c.kind)) return fmtDate(String(v).slice(0, 10));
  const n = Number(v); if (!isFinite(n)) return String(v);
  return c.kind === 'currency' ? money(n) : n.toLocaleString(undefined, { maximumFractionDigits: 2 });
}
// What a column's foot shows: the chosen summary, or a faint "＋" that offers one.
function summaryCell(c) {
  const fn = (cfg().summary || {})[c.name];
  if (!summaryChoices(c).length) return '';
  return fn && summaryChoices(c).includes(fn) ? `<span class="sum-cell is-set" data-sum="${esc(c.name)}" role="button" tabindex="0" title="Change this summary"><small>${esc(summaryLabel(c, fn))}</small> ${esc(summaryText(c, fn, state.summary?.[c.name]))}</span>`
    : `<span class="sum-cell" data-sum="${esc(c.name)}" role="button" tabindex="0" title="Summarise ${esc(c.label)}">＋</span>`;
}
let summarySeq = 0;
async function loadSummary() {
  const t = table(), want = Object.fromEntries(Object.entries(cfg().summary || {}).filter(([k, fn]) => { const c = t.columns.find(x => x.name === k); return c && summaryChoices(c).includes(fn); }));
  const seq = ++summarySeq;
  if (!Object.keys(want).length) state.summary = {};
  else {
    const params = new URLSearchParams({ q: $('#search').value, filters: JSON.stringify(cfg().filters || []), match: cfg().match || 'and', calcs: JSON.stringify(want) });
    try { const r = await api(`/api/summary/${t.key.replace('.', '/')}?${params}`); if (seq !== summarySeq) return; state.summary = r; } catch { if (seq === summarySeq) state.summary = {}; }
  }
  if (state.view.type === 'grid') gridOp(g => g.recalc());
}
document.addEventListener('click', e => {
  const cell = e.target.closest?.('[data-sum]'), menu = $('#sum-menu');
  if (!cell) { if (menu && !e.target.closest('#sum-menu')) menu.remove(); return; }
  menu?.remove();
  const t = table(), c = t.columns.find(x => x.name === cell.dataset.sum); if (!c) return;
  const now = (cfg().summary || {})[c.name], box = cell.getBoundingClientRect();
  const m = document.createElement('div'); m.id = 'sum-menu'; m.className = 'sum-menu';
  m.innerHTML = `<b>${esc(c.label)}</b>${summaryChoices(c).map(fn => `<button type="button" data-sum-fn="${fn}" data-sum-col="${esc(c.name)}"${fn === now ? ' class="selected"' : ''}>${esc(summaryLabel(c, fn))}</button>`).join('')}${now ? `<button type="button" data-sum-fn="" data-sum-col="${esc(c.name)}" class="danger-text">No summary</button>` : ''}`;
  document.body.append(m);
  m.style.left = Math.min(box.left, innerWidth - m.offsetWidth - 8) + 'px'; m.style.top = Math.max(8, box.top - m.offsetHeight - 6) + 'px';
});
document.addEventListener('click', e => {
  const b = e.target.closest?.('[data-sum-fn]'); if (!b) return;
  const s = { ...(cfg().summary || {}) }; if (b.dataset.sumFn) s[b.dataset.sumCol] = b.dataset.sumFn; else delete s[b.dataset.sumCol];
  cfg().summary = s; $('#sum-menu')?.remove(); saveView(); loadSummary();
});
