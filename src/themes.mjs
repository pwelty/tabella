// SPDX-License-Identifier: AGPL-3.0-or-later
// How Tabella looks for one person. A colour theme is three colours (ink, surface, accent): style.css mixes every
// other shade from them (see :root there). On top of the colours each person picks a text font, a heading font, a
// text size, row height and corner shape. Everything is stored in the person's own settings (src/settings.mjs) and drawn by the server as
// attributes on <html>, so pages arrive already looking right.
export const THEMES = [
  { id: 'sage', label: 'Sage', note: 'The original: calm greens', ink: '#25312c', surface: '#ffffff', accent: '#315b47' },
  { id: 'paper', label: 'Paper', note: 'Warm cream, terracotta', ink: '#2f2a24', surface: '#fffdf8', accent: '#b4572d' },
  { id: 'ocean', label: 'Ocean', note: 'Crisp white, blue', ink: '#1f2b3a', surface: '#ffffff', accent: '#2a62b8' },
  { id: 'lilac', label: 'Lilac', note: 'Soft, violet', ink: '#2d2638', surface: '#fdfbff', accent: '#7a4fc0' },
  { id: 'contrast', label: 'High contrast', note: 'Black on white', ink: '#000000', surface: '#ffffff', accent: '#0047c2' },
  { id: 'night', label: 'Night', note: 'Dark, green', ink: '#e3ebe4', surface: '#151b18', accent: '#7fb894' },
  { id: 'midnight', label: 'Midnight', note: 'Dark, blue', ink: '#e2e6f3', surface: '#121522', accent: '#8aa6ff' },
];
export const THEME_IDS = [...THEMES.map(t => t.id), 'custom'];

// Fonts are open ones from Google Fonts, referred to from CSS: `google` is the family and weights to ask for, `stack`
// is what the browser falls back to if Google can't be reached or the installation has turned Google Fonts off.
const SANS = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`, SERIF = `Georgia, 'Times New Roman', serif`, MONO = `ui-monospace, 'SF Mono', Menlo, Consolas, monospace`;
const W = ':wght@400;500;600;700';
const font = (label, family, weights, fallback) => ({ label, family, google: family && family.replace(/ /g, '+') + weights, stack: family ? `'${family}', ${fallback}` : fallback });
export const TEXT_FONTS = {
  inter: font('Inter (default)', 'Inter', W, SANS),
  source_sans: font('Source Sans', 'Source Sans 3', W, SANS),
  plex_sans: font('IBM Plex Sans', 'IBM Plex Sans', W, SANS),
  work_sans: font('Work Sans', 'Work Sans', W, SANS),
  lato: font('Lato', 'Lato', ':wght@400;700', SANS),
  montserrat: font('Montserrat (geometric)', 'Montserrat', W, SANS),
  nunito: font('Nunito (rounded)', 'Nunito', W, SANS),
  atkinson: font('Atkinson Hyperlegible (easy to read)', 'Atkinson Hyperlegible', ':wght@400;700', SANS),
  source_serif: font('Source Serif', 'Source Serif 4', W, SERIF),
  lora: font('Lora (serif)', 'Lora', W, SERIF),
  merriweather: font('Merriweather (serif)', 'Merriweather', ':wght@400;700', SERIF),
  jetbrains_mono: font('JetBrains Mono', 'JetBrains Mono', W, MONO),
  plex_mono: font('IBM Plex Mono', 'IBM Plex Mono', W, MONO),
  system: font('Your device’s own font', null, '', `system-ui, ${SANS}`),
};
export const HEADING_FONTS = {
  gelasio: font('Gelasio (default)', 'Gelasio', W, SERIF),
  same: { label: 'Same as the text', family: null, google: null, stack: null },
  playfair: font('Playfair Display', 'Playfair Display', W, SERIF),
  garamond: font('EB Garamond', 'EB Garamond', W, SERIF),
  cormorant: font('Cormorant Garamond', 'Cormorant Garamond', W, SERIF),
  fraunces: font('Fraunces', 'Fraunces', W, SERIF),
  dm_serif: font('DM Serif Display', 'DM Serif Display', '', SERIF),
  roboto_slab: font('Roboto Slab', 'Roboto Slab', W, SERIF),
  bitter: font('Bitter (slab)', 'Bitter', W, SERIF),
  space_grotesk: font('Space Grotesk', 'Space Grotesk', W, SANS),
  oswald: font('Oswald (condensed)', 'Oswald', W, SANS),
  barlow_condensed: font('Barlow Condensed', 'Barlow Condensed', W, SANS),
  special_elite: font('Special Elite (typewriter)', 'Special Elite', '', `'Courier New', Courier, monospace`),
  caveat: font('Caveat (handwritten)', 'Caveat', W, `'Bradley Hand', cursive`),
};
export const TEXT_SIZES = { small: ['Small', 0.92], medium: ['Standard', 1], large: ['Large', 1.12], larger: ['Larger', 1.25] };
export const CORNERS = { square: ['Square', 0], soft: ['Soft', 1], round: ['Round', 1.9] };

const HEX = /^#[0-9a-f]{6}$/i;
const luminance = hex => { const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); }; // WCAG ratio, 1 to 21
function hsl(h, s, l) { // degrees, 0-100, 0-100 -> #rrggbb
  s /= 100; l /= 100; const k = n => (n + h / 30) % 12, a = s * Math.min(l, 1 - l);
  return '#' + [0, 8, 4].map(n => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1)))).toString(16).padStart(2, '0')).join('');
}
// A random palette that stays readable: text on background at 10:1 or better, the accent on the background at 4.5:1
// or better (WCAG AA), light about two times in three. The accent's hue sits near, opposite or beside the base hue.
export function randomPalette(rand = Math.random) {
  const pick = (lo, hi) => lo + rand() * (hi - lo), h = Math.floor(pick(0, 360)), dark = rand() < 0.34;
  const surface = dark ? hsl(h, pick(12, 30), pick(7, 12)) : hsl(h, pick(15, 60), pick(96, 99));
  let inkL = dark ? pick(88, 94) : pick(12, 18), ink = hsl(h, pick(8, 25), inkL);
  while (contrast(ink, surface) < 10) ink = hsl(h, 10, inkL = dark ? Math.min(100, inkL + 2) : Math.max(0, inkL - 2));
  const ah = (h + [0, 25, -25, 150, 180, 210][Math.floor(rand() * 6)] + 360) % 360, as = pick(45, 80);
  let al = dark ? pick(62, 72) : pick(34, 46), accent = hsl(ah, as, al);
  while (contrast(accent, surface) < 4.5) accent = hsl(ah, as, al = dark ? Math.min(100, al + 2) : Math.max(0, al - 2));
  return { custom_ink: ink, custom_surface: surface, custom_accent: accent };
}
export const validHex = v => typeof v === 'string' && HEX.test(v);

// What the pages need to draw one person's look: attributes for <html> and the CSS variables to set on it.
export function appearance(prefs = {}, { googleFonts = true } = {}) {
  const preset = THEMES.find(t => t.id === prefs.theme);
  const custom = prefs.theme === 'custom' && [prefs.custom_ink, prefs.custom_surface, prefs.custom_accent].every(validHex);
  const vars = {};
  let dark = ['night', 'midnight'].includes(prefs.theme);
  if (custom) {
    Object.assign(vars, { '--ink': prefs.custom_ink, '--surface': prefs.custom_surface, '--accent': prefs.custom_accent });
    dark = luminance(prefs.custom_surface) < 0.3;
    vars['--on-accent'] = contrast(prefs.custom_accent, '#111111') > contrast(prefs.custom_accent, '#ffffff') ? '#111111' : '#ffffff'; // text on buttons stays readable
  }
  const text = TEXT_FONTS[prefs.font_text] || TEXT_FONTS.inter, heading = HEADING_FONTS[prefs.font_heading] || HEADING_FONTS.gelasio;
  vars['--font-text'] = text.stack;
  vars['--font-display'] = heading.stack || text.stack;
  if (TEXT_SIZES[prefs.text_size] && prefs.text_size !== 'medium') vars['--text-scale'] = String(TEXT_SIZES[prefs.text_size][1]);
  if (CORNERS[prefs.corners] && prefs.corners !== 'soft') vars['--round'] = String(CORNERS[prefs.corners][1]);
  return {
    theme: custom ? 'custom' : preset && preset.id !== 'sage' ? preset.id : null, dark,
    density: ['compact', 'roomy'].includes(prefs.density) ? prefs.density : null,
    style: Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(';'),
    // One stylesheet from Google Fonts with just this person's two fonts; null when it isn't wanted or needed.
    fontCss: googleFonts ? fontCssUrl([text.google, heading.google]) : null,
  };
}
export function fontCssUrl(specs) {
  const wanted = [...new Set(specs.filter(Boolean))];
  return wanted.length ? `https://fonts.googleapis.com/css2?${wanted.map(f => 'family=' + f).join('&')}&display=swap` : null;
}
export const defaultFontCss = () => fontCssUrl([TEXT_FONTS.inter.google, HEADING_FONTS.gelasio.google]);
// The <link> tags for <head>: loaded from Google, never blocking the page (display=swap), with the stacks as fallback.
export const fontLinks = url => url ? `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" id="font-css" href="${escAttr(url)}">` : '';
const escAttr = v => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
// The same, as the attribute text that goes inside the <html> tag.
export function appearanceAttrs(prefs, opts) {
  const a = appearance(prefs, opts);
  return `${a.theme ? ` data-theme="${a.theme}"` : ''}${a.dark ? ' data-dark' : ''}${a.density ? ` data-density="${a.density}"` : ''}${a.style ? ` style="${escAttr(a.style)}"` : ''}`;
}
