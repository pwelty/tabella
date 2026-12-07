// SPDX-License-Identifier: AGPL-3.0-or-later
// Draws the home-screen icons from the logo (run once, when the logo changes): node scripts/icons.mjs
// The outputs in public/ are committed, so nothing needs this at install time.
import sharp from 'sharp';
const logo = (size, { bleed = false } = {}) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}">
<rect width="64" height="64" rx="${bleed ? 0 : 16}" fill="#315b47"/><g transform="${bleed ? 'translate(32 32) scale(.74) translate(-32 -32)' : ''}">
<text x="23" y="48" font-family="Georgia, 'Times New Roman', serif" font-style="italic" font-size="54" fill="white">t</text></g></svg>`);
for (const [file, size, opts] of [['icon-192.png', 192], ['icon-512.png', 512], ['icon-maskable-512.png', 512, { bleed: true }], ['apple-touch-icon.png', 180, { bleed: true }]])
  await sharp(logo(size, opts)).png().toFile(`public/${file}`);
console.log('icons written to public/');
