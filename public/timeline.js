// SPDX-License-Identifier: AGPL-3.0-or-later
'use strict';
// Timeline and Gantt views: records as bars along a time axis, from a start date field to an end date field.
// Timeline groups them into lanes (by a choice, a person, a link…) and packs bars that don't overlap onto one line.
// Gantt gives every record its own line with its name at the left, and can draw arrows from the records it depends on
// (a link field that points at the same table). Bars can be dragged to move them and stretched at either end; that
// saves the dates like any other edit. Uses the page's state and helpers from app.js (state, table, cfg, api, esc…).
const TL = { day: 34, week: 14, month: 5 }; // pixels for one day at each zoom
const DAY = 86400000;
const tlDay = v => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / DAY : null; };
const tlIso = d => new Date(d * DAY).toISOString().slice(0, 10);
const TL_DATES = ['date', 'timestamp', 'created_time', 'modified_time'];

function renderTimeline() {
  const t = table(), gantt = state.view.type === 'gantt', c = cfg();
  const dateCols = t.columns.filter(x => TL_DATES.includes(x.kind) && !x.hidden);
  const board = $('#board');
  if (!dateCols.length) { board.innerHTML = `<div class="empty-state"><h3>Add a date field to see a ${gantt ? 'Gantt chart' : 'timeline'}</h3><p>Records are drawn from a start date to an end date.</p></div>`; return; }
  const startCol = dateCols.find(x => x.name === c.startField) || dateCols[0];
  const endCol = dateCols.find(x => x.name === c.endField) || dateCols.find(x => x !== startCol && x.kind === 'date') || startCol;
  const laneCols = viewColumns(t).filter(x => GROUPABLE.includes(x.kind) && !TL_DATES.includes(x.kind) && x.name !== t.displayColumn);
  const laneCol = !gantt && laneCols.find(x => x.name === c.groupBy) || null;
  const selfLinks = t.columns.filter(x => x.kind === 'link' && x.ref === t.key);
  const depCol = gantt && selfLinks.find(x => x.name === c.dependsOn) || null;
  const zoom = TL[c.zoom] ? c.zoom : 'week', px = TL[zoom];
  const canMove = !t.readOnlyReason && startCol.editable && startCol.kind === 'date', canEnd = canMove && endCol !== startCol && endCol.editable && endCol.kind === 'date';

  // What goes on the chart: records with a start; an end before the start (or none) counts as a single day.
  const today = Math.floor(Date.now() / DAY - new Date().getTimezoneOffset() / 1440);
  const items = [], undated = [];
  for (const r of state.rows) {
    const s = tlDay(r[startCol.name]); if (s === null) { undated.push(r); continue; }
    const e = Math.max(s, tlDay(r[endCol.name]) ?? s);
    items.push({ r, id: r[t.idColumn], s, e, name: String(r[t.displayColumn] ?? 'Untitled') });
  }
  items.sort((a, b) => a.s - b.s || a.e - b.e);
  const shown = items.slice(0, 600); // a chart of more bars than this is no longer a picture
  const lo = Math.min(today, ...shown.map(i => i.s)) - 7, hiRaw = Math.max(today, ...shown.map(i => i.e)) + 14;
  // At least enough days to fill the page, so a short plan isn't a sliver; at most six years.
  const hi = Math.min(Math.max(hiRaw, lo + Math.ceil(1500 / px)), lo + 365 * 6), days = hi - lo + 1, width = days * px;

  // Lines: lanes of packed bars (timeline) or one per record (Gantt).
  const laneOf = i => { const v = i.r[laneCol.name]; return v == null || v === '' ? '' : laneCol.kind === 'fk' ? String(i.r['label:' + laneCol.name] ?? v) : laneCol.kind === 'boolean' ? (v ? 'Yes' : 'No') : String(v); };
  const laneLabel = v => v === '' ? `No ${esc(laneCol.label.toLowerCase())}` : laneCol.kind === 'single_select' ? chip(laneCol.options, v) : laneCol.kind === 'person' ? personChip(v) : esc(v);
  const lines = []; // { head (html, first line of a lane only), lane, items }
  if (gantt) for (const i of shown) lines.push({ head: `<span class="tl-name" data-id="${esc(i.id)}">${esc(i.name)}</span>`, items: [i] });
  else {
    const lanes = new Map();
    if (laneCol) { for (const o of laneCol.options || []) lanes.set(o.value, []); }
    for (const i of shown) { const k = laneCol ? laneOf(i) : ''; if (!lanes.has(k)) lanes.set(k, []); lanes.get(k).push(i); }
    for (const [k, list] of lanes) {
      if (!list.length && !laneCol) continue;
      const packed = []; // each sub-line holds bars that don't overlap (a gap of at least a label's width keeps names readable)
      for (const i of list) { let line = packed.find(l => l.at(-1).e < i.s); if (!line) packed.push(line = []); line.push(i); }
      if (!packed.length) packed.push([]);
      packed.forEach((l, n) => lines.push({ head: n === 0 && laneCol ? `<span class="tl-lane">${laneLabel(k)} <small>${list.length}</small></span>` : '', laneStart: n === 0, items: l }));
    }
  }
  const ROW = 34, HEAD = 46, side = gantt ? 220 : laneCol ? 170 : 0;
  // The scale: months above; days, weeks or nothing below.
  const months = [], ticks = [];
  for (let d = lo; d <= hi;) { const dt = new Date(d * DAY), first = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 1) / DAY; months.push({ at: d, to: Math.min(first, hi + 1), label: dt.toLocaleString(undefined, { month: zoom === 'month' ? 'short' : 'long', year: 'numeric', timeZone: 'UTC' }) }); d = first; }
  if (zoom === 'day') for (let d = lo; d <= hi; d++) { const wd = new Date(d * DAY).getUTCDay(); ticks.push({ at: d, w: 1, label: new Date(d * DAY).getUTCDate(), off: wd === 0 || wd === 6 }); }
  if (zoom === 'week') { const startDow = prefs().week_start === 'sunday' ? 0 : 1; for (let d = lo; d <= hi; d++) if (new Date(d * DAY).getUTCDay() === startDow) ticks.push({ at: d, w: 7, label: new Date(d * DAY).getUTCDate() }); }
  const x = d => (d - lo) * px;
  const bar = i => { const s = Math.max(i.s, lo), e = Math.min(i.e, hi); if (e < lo || s > hi) return '';
    const tint = rowTint(i.r);
    return `<div class="tl-bar${canMove ? ' can-move' : ''}${i.e < today ? ' is-past' : ''}"${tint ? ' data-tint' : ''} data-id="${esc(i.id)}" data-s="${i.s}" data-e="${i.e}" style="left:${x(s)}px;width:${Math.max(px, (e - s + 1) * px) - 2}px${tint ? `;--tint:${tint}` : ''}" title="${esc(i.name)} · ${esc(fmtDate(tlIso(i.s)))}${i.e > i.s ? ' to ' + esc(fmtDate(tlIso(i.e))) : ''}">${canMove && (e - s + 1) * px >= 30 ? '<i class="tl-grip is-start" data-grip="s"></i>' : ''}<span>${esc(i.name)}</span>${canEnd ? '<i class="tl-grip is-end" data-grip="e"></i>' : ''}</div>`; };
  // Dependency arrows (Gantt): from the end of each record it depends on to its own start.
  let arrows = '';
  if (depCol) {
    const at = new Map(shown.map((i, n) => [String(i.id), { i, y: n * ROW + ROW / 2 }]));
    for (const [, to] of at) for (const dep of to.i.r[depCol.name] || []) {
      const from = at.get(String(dep.id)); if (!from) continue;
      const x1 = x(Math.min(from.i.e, hi) + 1), x2 = x(Math.max(to.i.s, lo)), late = from.i.e >= to.i.s, mid = Math.max(x1 + 8, x2 - 10);
      arrows += `<path class="tl-dep${late ? ' is-late' : ''}" d="M${x1} ${from.y} H${mid} V${to.y} H${x2 - 2}" marker-end="url(#tl-arrow${late ? '-late' : ''})"><title>${esc(to.i.name)} depends on ${esc(from.i.name)}${late ? ' (which ends after it starts)' : ''}</title></path>`;
    }
  }
  const sel = (key, cols, chosen, none) => `<select data-tl="${key}">${none ? `<option value="">${none}</option>` : ''}${cols.map(x => `<option value="${esc(x.name)}"${x === chosen ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}</select>`;
  const keep = board.querySelector('.tl-scroll'), scrollTo = keep && board.dataset.tl === `${state.table}:${state.view.id}:${zoom}` ? keep.scrollLeft : null;
  board.dataset.tl = `${state.table}:${state.view.id}:${zoom}`;
  board.innerHTML = `<div class="board-bar tl-controls"><label>From ${sel('startField', dateCols, startCol)}</label><label>to ${sel('endField', dateCols, endCol)}</label>
${gantt ? (selfLinks.length ? `<label>Depends on ${sel('dependsOn', selfLinks, depCol, 'nothing')}</label>` : '') : `<label>Lanes ${sel('groupBy', laneCols, laneCol, 'none')}</label>`}
<label>Zoom <select data-tl="zoom">${[['day', 'Days'], ['week', 'Weeks'], ['month', 'Months']].map(([k, v]) => `<option value="${k}"${k === zoom ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
<button class="subtle" data-tl-today>Today</button>${undated.length ? `<span class="panel-note">${undated.length} without a ${esc(startCol.label.toLowerCase())}</span>` : ''}${items.length > shown.length ? `<span class="panel-note">Showing the first ${shown.length} of ${items.length}; filter to see others</span>` : ''}${gantt && !selfLinks.length ? '<span class="panel-note">Link this table to itself (a link field) to draw what depends on what.</span>' : ''}</div>
<div class="tl-scroll${canMove ? '' : ' is-fixed'}" data-lo="${lo}" data-px="${px}" style="--tl-side:${side}px"><div class="tl-inner" style="width:${side + width}px">
<div class="tl-head" style="height:${HEAD}px">${side ? `<div class="tl-corner" style="width:${side}px">${gantt ? esc(t.label) : esc(laneCol.label)}</div>` : ''}<div class="tl-scale" style="width:${width}px">
${months.map(m => `<div class="tl-month" style="left:${x(m.at)}px;width:${(m.to - m.at) * px}px"><span>${esc(m.label)}</span></div>`).join('')}${ticks.map(k => `<div class="tl-tick${k.off ? ' is-off' : ''}" style="left:${x(k.at)}px;width:${k.w * px}px">${k.label}</div>`).join('')}</div></div>
<div class="tl-body" style="height:${Math.max(lines.length, 1) * ROW}px">${side ? `<div class="tl-side" style="width:${side}px">${lines.map((l, n) => `<div class="tl-side-row${l.laneStart ? ' lane-start' : ''}" style="top:${n * ROW}px;height:${ROW}px">${l.head}</div>`).join('')}</div>` : ''}
<div class="tl-plot" style="left:${side}px;width:${width}px">${zoom === 'day' ? ticks.filter(k => k.off).map(k => `<div class="tl-off" style="left:${x(k.at)}px;width:${px}px"></div>`).join('') : ''}${months.map(m => `<div class="tl-mline" style="left:${x(m.at)}px"></div>`).join('')}
<div class="tl-today" style="left:${x(today) + px / 2}px" title="Today"></div>
${lines.map((l, n) => `<div class="tl-row${l.laneStart ? ' lane-start' : ''}" style="top:${n * ROW}px;height:${ROW}px">${l.items.map(bar).join('')}</div>`).join('')}
${arrows ? `<svg class="tl-deps" width="${width}" height="${lines.length * ROW}"><defs><marker id="tl-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8z"/></marker><marker id="tl-arrow-late" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8z"/></marker></defs>${arrows}</svg>` : ''}</div></div>
${shown.length ? '' : `<p class="panel-empty tl-none">No records have a ${esc(startCol.label.toLowerCase())} yet.</p>`}</div></div>`;
  const sc = board.querySelector('.tl-scroll');
  sc.scrollLeft = scrollTo ?? Math.max(0, x(shown.length && shown[0].s > today - 30 ? Math.min(shown[0].s, today) : today) - 120);
}

// Controls.
document.addEventListener('change', e => {
  const s = e.target.closest?.('[data-tl]'); if (!s || !$('#board').contains(s)) return;
  cfg()[s.dataset.tl] = s.value || undefined; saveView(); renderTimeline();
});
document.addEventListener('click', e => {
  if (e.target.closest?.('[data-tl-today]')) { const sc = $('#board .tl-scroll'); const now = Math.floor(Date.now() / DAY - new Date().getTimezoneOffset() / 1440); sc.scrollTo({ left: Math.max(0, (now - Number(sc.dataset.lo)) * Number(sc.dataset.px) - sc.clientWidth / 2 + Number(getComputedStyle(sc).getPropertyValue('--tl-side').replace('px', '')) / 2), behavior: 'smooth' }); return; }
  const name = e.target.closest?.('.tl-name[data-id]'); if (name) openRecord(state.table, name.dataset.id);
});

// Drag a bar to move it, or one of its ends to make it longer or shorter; a plain click opens the record.
let tlDrag = null;
document.addEventListener('pointerdown', e => {
  const barEl = e.target.closest?.('.tl-bar'); if (!barEl || e.button !== 0) return;
  const sc = barEl.closest('.tl-scroll'), grip = e.target.closest('[data-grip]')?.dataset.grip || null;
  tlDrag = { el: barEl, grip, x: e.clientX, px: Number(sc.dataset.px), s: Number(barEl.dataset.s), e: Number(barEl.dataset.e), left: parseFloat(barEl.style.left), width: parseFloat(barEl.style.width), moved: 0, can: barEl.classList.contains('can-move') };
  barEl.setPointerCapture?.(e.pointerId); e.preventDefault();
});
document.addEventListener('pointermove', e => {
  const d = tlDrag; if (!d || !d.can) return;
  const by = Math.round((e.clientX - d.x) / d.px); d.moved = by;
  if (!d.grip) d.el.style.left = d.left + by * d.px + 'px';
  else if (d.grip === 'e') d.el.style.width = Math.max(d.px - 2, d.width + by * d.px) + 'px';
  else { const max = d.e - d.s; const b = Math.min(by, max); d.el.style.left = d.left + b * d.px + 'px'; d.el.style.width = d.width - b * d.px + 'px'; d.moved = b; }
  d.el.classList.toggle('is-dragging', by !== 0);
});
document.addEventListener('pointerup', async () => {
  const d = tlDrag; tlDrag = null; if (!d) return;
  d.el.classList.remove('is-dragging');
  const id = d.el.dataset.id, t = table();
  if (!d.moved || !d.can) { if (!d.grip) openRecord(state.table, id); return; }
  const c = cfg(), dateCols = t.columns.filter(x => TL_DATES.includes(x.kind) && !x.hidden);
  const startCol = dateCols.find(x => x.name === c.startField) || dateCols[0], endCol = dateCols.find(x => x.name === c.endField) || dateCols.find(x => x !== startCol && x.kind === 'date') || startCol;
  const row = state.rows.find(r => String(r[t.idColumn]) === String(id)); if (!row) return;
  const s = d.grip === 'e' ? d.s : d.s + d.moved, e = d.grip === 's' ? d.e : Math.max(s, d.e + d.moved);
  const changes = {}, expected = {};
  if (s !== d.s) { changes[startCol.name] = tlIso(s); expected[startCol.name] = row[startCol.name] ?? null; }
  if (endCol !== startCol && endCol.editable && endCol.kind === 'date' && (e !== d.e || row[endCol.name] == null) && (d.grip === 'e' || row[endCol.name] != null)) { changes[endCol.name] = tlIso(e); expected[endCol.name] = row[endCol.name] ?? null; }
  if (!Object.keys(changes).length) return renderTimeline();
  try {
    const updated = await api(`${rowsUrl(t.key)}/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ changes, expected }) });
    Object.assign(row, updated); saveStatus('Saved to PostgreSQL');
  } catch (err) { toast(err.message, true); }
  renderTimeline();
});
