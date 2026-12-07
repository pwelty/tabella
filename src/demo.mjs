// SPDX-License-Identifier: AGPL-3.0-or-later
// The demo workspace: a small, made-up pottery studio, so a new Tabella has something real-looking to explore.
// Everything in it is invented (names, emails at example.com, numbers). It is built the ordinary way (a workspace
// made in Tabella, tables, fields, links, a formula, rollups and saved views), so it can be changed or deleted
// like anything else. The same seed always gives the same studio.
import { buildImport } from './importers.mjs';
import { discover } from './catalog.mjs';
import { addField } from './build.mjs';

function random(seed) { // mulberry32
  return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
}

export function demoSource(seed = 7) {
  const r = random(seed), pick = a => a[Math.floor(r() * a.length)], some = (a, n) => [...new Set(Array.from({ length: n }, () => pick(a)))];
  const day = (from, span) => new Date(Date.UTC(2026, 0, 1) + Math.floor(from + r() * span) * 864e5).toISOString().slice(0, 10);

  const glazes = [['Moss Celadon', 'Green', 6, true], ['Ox Blood', 'Red', 10, true], ['Tea Dust', 'Brown', 10, true], ['Shino Cream', 'White', 10, true],
    ['Midnight Tenmoku', 'Black', 10, true], ['Copper Lustre', 'Metallic', 6, false], ['Robin Egg', 'Blue', 6, true], ['Ash Rain', 'Grey', 10, true],
    ['Honey Amber', 'Brown', 6, true], ['Volcanic Crawl', 'Grey', 6, false], ['Juniper Float', 'Blue', 6, true], ['Saffron Satin', 'Yellow', 6, true]]
    .map(([name, colour, cone, safe], i) => ({ key: 'g' + i, values: { name, colour, cone, safe, supplier: `https://glazes.example.com/${name.toLowerCase().replace(/ /g, '-')}` } }));

  const first = ['Ada', 'Bram', 'Cleo', 'Dev', 'Esme', 'Felix', 'Greta', 'Hugo', 'Iris', 'Jonah', 'Kit', 'Lena', 'Milo', 'Nia', 'Otto', 'Pia', 'Quinn', 'Rosa', 'Sami', 'Theo', 'Uma', 'Vik', 'Wren', 'Yara', 'Zed'];
  const last = ['Ashdown', 'Birchley', 'Copperfield', 'Dunmore', 'Ellery', 'Fairweather', 'Glenholm', 'Hartwell', 'Inchley', 'Juniper', 'Kettering', 'Larkspur', 'Marlowe'];
  const cities = ['Ferngrove', 'Ferngrove', 'Ferngrove', 'Millbrook', 'Ashby Cross', 'Port Wren', 'Hollow Oak'];
  const customers = first.map((f, i) => { const l = pick(last); return { key: 'c' + i, values: { name: `${f} ${l}`, email: `${f}.${l}`.toLowerCase() + '@example.com', city: pick(cities), newsletter: r() < 0.55 } }; });

  const forms = ['Mug', 'Bowl', 'Vase', 'Plate', 'Planter', 'Teapot', 'Jar'];
  const adjectives = ['Wobbly', 'Tall', 'Speckled', 'Lopsided', 'Tiny', 'Fat', 'Fluted', 'Crackled', 'Squat', 'Leaning', 'Gentle', 'Moonlit', 'Rough', 'Quiet'];
  const statuses = ['Idea', 'Thrown', 'Bisqued', 'Glazed', 'Fired', 'Sold'];
  const notes = ['Handle came off in the bisque. Reattached with slip.', 'Glaze ran onto the shelf; ground the foot.', 'Commission: needs to match the 2025 set.',
    'Best one of the batch.', 'Hairline crack near the rim, seconds pile.', 'Try a thinner wall next time.', '', '', '', ''];
  const pieces = Array.from({ length: 64 }, (_, i) => {
    const form = pick(forms), status = statuses[Math.min(5, Math.floor(r() * 6.4))];
    const price = { Mug: 28, Bowl: 36, Vase: 70, Plate: 32, Planter: 45, Teapot: 120, Jar: 55 }[form] + Math.floor(r() * 6) * 5;
    return { key: 'p' + i, values: {
      name: `${pick(adjectives)} ${form.toLowerCase()} no. ${i + 1}`, status, form: [form, ...(r() < 0.2 ? [pick(forms)] : [])].filter((v, j, a) => a.indexOf(v) === j),
      clay: pick(['Stoneware', 'Porcelain', 'Earthenware', 'Speckled buff']), price, made: day(0, 320), for_sale: status === 'Fired' ? r() < 0.8 : false,
      notes: pick(notes), glazes: status === 'Idea' || status === 'Thrown' ? [] : some(glazes.map(g => g.key), 1 + Math.floor(r() * 2)),
      customer: status === 'Sold' ? [pick(customers).key] : [] } };
  });

  const results = ['Good', 'Good', 'Good', 'Mixed', 'Disaster'];
  const firings = Array.from({ length: 16 }, (_, i) => {
    const date = day(i * 20, 12), cone = pick([6, 6, 10, 4]);
    return { key: 'f' + i, values: { name: `Firing ${String(i + 1).padStart(2, '0')}`, date, kiln: pick(['Big Bertha', 'Little Kiln']), cone, result: pick(results),
      notes: pick(['Even heat all round.', 'Top shelf underfired.', 'A plate exploded. Dry things longer.', 'Lovely reds from the back corner.', '']),
      pieces: some(pieces.filter(p => !['Idea', 'Thrown'].includes(p.values.status)).map(p => p.key), 3 + Math.floor(r() * 5)) } };
  });

  const opt = (...v) => v.map(value => ({ value }));
  return { name: 'Ferngrove Studio (demo)', tables: [
    { key: 'pieces', name: 'Pieces', primary: 'name', rows: pieces, fields: [
      { key: 'name', name: 'Piece', type: 'text' },
      { key: 'status', name: 'Status', type: 'single_select', options: [{ value: 'Idea', color: 'light-gray' }, { value: 'Thrown', color: 'light-brown' }, { value: 'Bisqued', color: 'light-orange' }, { value: 'Glazed', color: 'light-purple' }, { value: 'Fired', color: 'light-blue' }, { value: 'Sold', color: 'light-green' }] },
      { key: 'form', name: 'Form', type: 'multiple_select', options: opt(...forms) },
      { key: 'clay', name: 'Clay', type: 'single_select', options: opt('Stoneware', 'Porcelain', 'Earthenware', 'Speckled buff') },
      { key: 'price', name: 'Price', type: 'currency' }, { key: 'made', name: 'Made on', type: 'date' },
      { key: 'for_sale', name: 'In the shop', type: 'checkbox' }, { key: 'notes', name: 'Notes', type: 'long_text' },
      { key: 'glazes', name: 'Glazes', type: 'link', linkTo: 'glazes', inverse: 'g_pieces' },
      { key: 'customer', name: 'Bought by', type: 'link', linkTo: 'customers', inverse: 'c_pieces' }] },
    { key: 'glazes', name: 'Glazes', primary: 'name', rows: glazes, fields: [
      { key: 'name', name: 'Glaze', type: 'text' }, { key: 'colour', name: 'Colour', type: 'single_select', options: opt('Green', 'Red', 'Brown', 'White', 'Black', 'Metallic', 'Blue', 'Grey', 'Yellow') },
      { key: 'cone', name: 'Cone', type: 'number' }, { key: 'safe', name: 'Food safe', type: 'checkbox' }, { key: 'supplier', name: 'Recipe', type: 'url' },
      { key: 'g_pieces', name: 'Pieces', type: 'link', linkTo: 'pieces', inverse: 'glazes' }] },
    { key: 'customers', name: 'Customers', primary: 'name', rows: customers, fields: [
      { key: 'name', name: 'Name', type: 'text' }, { key: 'email', name: 'Email', type: 'email' }, { key: 'city', name: 'Town', type: 'single_select', options: opt(...new Set(cities)) },
      { key: 'newsletter', name: 'Newsletter', type: 'checkbox' }, { key: 'c_pieces', name: 'Bought', type: 'link', linkTo: 'pieces', inverse: 'customer' }] },
    { key: 'firings', name: 'Kiln firings', primary: 'name', rows: firings, fields: [
      { key: 'name', name: 'Firing', type: 'text' }, { key: 'date', name: 'Date', type: 'date' }, { key: 'kiln', name: 'Kiln', type: 'single_select', options: opt('Big Bertha', 'Little Kiln') },
      { key: 'cone', name: 'Cone', type: 'number' }, { key: 'result', name: 'Result', type: 'single_select', options: [{ value: 'Good', color: 'light-green' }, { value: 'Mixed', color: 'light-yellow' }, { value: 'Disaster', color: 'light-red' }] },
      { key: 'notes', name: 'Notes', type: 'long_text' }, { key: 'pieces', name: 'Pieces in the kiln', type: 'link', linkTo: 'pieces' }] },
  ] };
}

// Builds the demo as a new workspace for the person adding it (they join its members group). Returns { schema }.
export async function addDemo(adminPool, { prefix, creatorRole, creatorId, actor }) {
  const r = await buildImport(adminPool, { source: demoSource(), label: 'Ferngrove Studio (demo)', prefix, creatorRole, creatorId, actor, filesDir: null });
  const c = await adminPool.connect();
  let cat;
  try { await c.query('BEGIN READ ONLY'); cat = await discover(c, { schemas: [r.schema] }); await c.query('COMMIT'); } finally { c.release(); }
  const T = label => Object.values(cat.tables).find(t => t.label === label);
  const link = (t, label) => t.columns.find(x => x.kind === 'link' && x.label === label)?.name;
  const pieces = T('Pieces'), customers = T('Customers'), firings = T('Kiln firings'), glazes = T('Glazes');
  await addField(adminPool, { t: pieces, label: 'Price with tax', type: 'formula', options: { formula: 'ROUND({Price} * 1.08, 2)' } });
  await addField(adminPool, { t: customers, cat, label: 'Spent', type: 'rollup', calc: { link: link(customers, 'Bought'), field: pieces.columns.find(x => x.label === 'Price').name, fn: 'sum' } });
  await addField(adminPool, { t: firings, cat, label: 'How many pieces', type: 'count', calc: { link: link(firings, 'Pieces in the kiln') } });
  await addField(adminPool, { t: glazes, cat, label: 'Used on', type: 'count', calc: { link: link(glazes, 'Pieces') } });
  const col = (t, label) => t.columns.find(x => x.label === label)?.name;
  const views = [
    [pieces, 'All pieces', 'grid', 1, {}], [pieces, 'Studio board', 'kanban', 2, { groupBy: col(pieces, 'Status') }],
    [pieces, 'In the shop', 'grid', 3, { filters: [{ column: col(pieces, 'In the shop'), op: 'is', value: true }], groupBy: col(pieces, 'Clay') }],
    [firings, 'All firings', 'grid', 1, {}], [firings, 'Calendar', 'calendar', 2, { dateField: col(firings, 'Date'), month: '2026-03' }],
    [customers, 'All customers', 'grid', 1, {}], [customers, 'Join the mailing list', 'form', 2, { hidden: [link(customers, 'Bought')], intro: 'Hear about kiln openings and seconds sales. No spam.' }],
  ];
  for (const [t, name, type, position, config] of views)
    await adminPool.query(`INSERT INTO tabella.views (schema_name, table_name, name, type, position, config, source) VALUES ($1, $2, $3, $4, $5, $6, 'demo')`, [t.schema, t.name, name, type, position, config]);
  return { schema: r.schema, tables: r.tables, records: r.records };
}
