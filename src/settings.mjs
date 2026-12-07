// SPDX-License-Identifier: AGPL-3.0-or-later
// Per-person settings, in tabella.user_settings: one row per person and key, keyed by the person's own PostgreSQL
// role. Row-level security lets each role read and write only its own rows, so this is enforced by the database like
// everything else. Preferences (theme, dates, week start, density, start page) are chosen in My account; the app also
// remembers where each person was (last table, last view per table) so it follows them between devices.
import { THEME_IDS, TEXT_FONTS, HEADING_FONTS, TEXT_SIZES, CORNERS, validHex, appearance } from './themes.mjs';
const labels = (o, pick = v => v.label) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, pick(v)]));
// group 'look' is drawn in My account → Appearance (src/themes.mjs turns it into CSS); the rest in Preferences.
export const PREFERENCES = {
  font_text: { label: 'Text font', default: 'inter', values: labels(TEXT_FONTS), group: 'look' },
  font_heading: { label: 'Heading font', default: 'gelasio', values: labels(HEADING_FONTS), group: 'look' },
  text_size: { label: 'Text size', default: 'medium', values: labels(TEXT_SIZES, v => v[0]), group: 'look' },
  density: { label: 'Spacing', default: 'comfortable', values: { compact: 'Compact', comfortable: 'Comfortable', roomy: 'Roomy' }, group: 'look' },
  corners: { label: 'Corners', default: 'soft', values: labels(CORNERS, v => v[0]), group: 'look' },
  date_format: { label: 'Dates', default: 'iso', values: { iso: '2026-11-22', long: '22 Nov 2026', us: '11/22/2026', eu: '22/11/2026' } },
  week_start: { label: 'Week starts on', default: 'monday', values: { monday: 'Monday', sunday: 'Sunday' } },
  notify_email: { label: 'Email me', default: 'mentions', values: { mentions: 'When I’m mentioned, replied to or given a record, or a record I follow changes', off: 'Never' } },
  start: { label: 'Open Tabella on', default: 'last', values: { last: 'The table I used last', first: 'The first table' } },
};
const MEMORY = /^(last_table|view:[A-Za-z0-9_$. -]{1,130})$/; // where the person was; values are short strings
const MAX_KEYS = 400;

export const SETTINGS_SQL = `
CREATE TABLE IF NOT EXISTS tabella.user_settings (
  role name NOT NULL DEFAULT current_user, key text NOT NULL CHECK (length(key) BETWEEN 1 AND 140),
  value jsonb NOT NULL CHECK (pg_column_size(value) <= 2048), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (role, key));
COMMENT ON TABLE tabella.user_settings IS 'Per-person settings (preferences and where they were), keyed by the person''s PostgreSQL role. Row-level security: each role sees and changes only its own rows.';
ALTER TABLE tabella.user_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS own_settings ON tabella.user_settings;
CREATE POLICY own_settings ON tabella.user_settings USING (role = current_user) WITH CHECK (role = current_user);
-- Font choices from before the fonts became Google Fonts keep their nearest equivalent.
UPDATE tabella.user_settings SET value = to_jsonb(m.new) FROM (VALUES ('font_text','humanist','source_sans'), ('font_text','geometric','montserrat'),
  ('font_text','rounded','nunito'), ('font_text','serif','source_serif'), ('font_text','mono','jetbrains_mono'), ('font_heading','georgia','gelasio'),
  ('font_heading','elegant','garamond'), ('font_heading','didone','playfair'), ('font_heading','slab','roboto_slab'),
  ('font_heading','typewriter','special_elite'), ('font_heading','condensed','barlow_condensed')) AS m(key, old, new)
  WHERE user_settings.key = m.key AND user_settings.value = to_jsonb(m.old);`;

const fail = message => Object.assign(new Error(message), { status: 422 });
function check(key, value) {
  if (key === 'theme') { if (!THEME_IDS.includes(value)) throw fail('Unknown theme.'); return value; }
  if (['custom_ink', 'custom_surface', 'custom_accent'].includes(key)) { if (!validHex(value)) throw fail('Colours are written like #315b47.'); return value.toLowerCase(); }
  const p = PREFERENCES[key];
  if (p) { if (!Object.hasOwn(p.values, value)) throw fail(`${p.label}: choose one of the options.`); return value; }
  if (MEMORY.test(key)) { if (value !== null && (typeof value !== 'string' || value.length > 200)) throw fail('That value is too long to remember.'); return value; }
  throw fail(`Unknown setting “${String(key).slice(0, 40)}”.`);
}

// db: the request's connection, already acting as the person. Returns every setting with defaults filled in.
export async function readSettings(db) {
  const rows = (await db.query('SELECT key, value FROM tabella.user_settings WHERE role = current_user')).rows;
  const out = Object.fromEntries(Object.entries(PREFERENCES).map(([k, p]) => [k, p.default]));
  out.theme = 'sage';
  for (const r of rows) out[r.key] = r.value;
  return out;
}
export async function writeSettings(db, changes, lookOptions) {
  const entries = Object.entries(changes || {});
  if (!entries.length || entries.length > 20) throw fail('Send between 1 and 20 settings.');
  for (const [key, raw] of entries) {
    const value = check(key, raw);
    if (value === null) { await db.query('DELETE FROM tabella.user_settings WHERE role = current_user AND key = $1', [key]); continue; }
    await db.query(`INSERT INTO tabella.user_settings (key, value) VALUES ($1, $2::jsonb)
      ON CONFLICT (role, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [key, JSON.stringify(value)]);
  }
  // Remembered places are trimmed to the most recent, so the table can't grow without bound.
  await db.query(`DELETE FROM tabella.user_settings WHERE role = current_user AND key IN (
    SELECT key FROM tabella.user_settings WHERE role = current_user ORDER BY updated_at DESC OFFSET $1)`, [MAX_KEYS]);
  const all = await readSettings(db);
  return { ...all, _look: appearance(all, lookOptions) }; // so the page can redraw itself at once
}

// A date value ('2026-11-22', possibly with a time after it) shown the way the person chose. Storage stays ISO.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function formatDate(v, format = 'iso') {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? ''));
  if (!m || format === 'iso') return String(v ?? '');
  const [, y, mo, d] = m;
  return format === 'us' ? `${Number(mo)}/${Number(d)}/${y}` : format === 'eu' ? `${d}/${mo}/${y}` : `${Number(d)} ${MONTHS[Number(mo) - 1]} ${y}`;
}
