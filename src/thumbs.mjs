// SPDX-License-Identifier: AGPL-3.0-or-later
// Smaller copies of uploaded pictures, so a grid of thumbnails or a gallery doesn't download every original.
// FILES_DIR/small (grid and record thumbnails) and FILES_DIR/card_cover (gallery cards) sit beside FILES_DIR/original
// under the same file name. Made when a picture is uploaded, and on first request for pictures that arrived earlier.
// Only PNG, JPEG, GIF and WebP are read (never SVG or anything a browser wouldn't show inline), with a cap on pixels
// so a tiny file that unpacks to a huge picture is refused; anything that can't be read simply keeps its original.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';

export const THUMB_SIZES = { small: 240, card_cover: 900 }; // longest side, in pixels (enough for sharp screens)
const MAX_PIXELS = 60_000_000;

export function sniff(b) {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.subarray(0, 4).toString() === 'GIF8') return 'image/gif';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}
// Writes the copies that are missing. Returns the sizes that now exist besides the original.
export async function makeThumbs(filesDir, name, bytes) {
  const made = [];
  if (!sniff(bytes)) return made;
  for (const [size, side] of Object.entries(THUMB_SIZES)) {
    const out = path.join(filesDir, size, name);
    if (fs.existsSync(out)) { made.push(size); continue; }
    try {
      const png = sniff(bytes) === 'image/png';
      const img = sharp(bytes, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate().resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true });
      const data = await (png ? img.png() : img.jpeg({ quality: 82, mozjpeg: true })).toBuffer(); // PNG keeps transparency
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const tmp = `${out}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, data, { mode: 0o600 }); fs.renameSync(tmp, out);
      made.push(size);
    } catch { /* not a picture we can read: the original is served instead */ }
  }
  return made;
}
// For a picture that was uploaded before thumbnails were made: make them from the original, once.
const pending = new Map();
export function ensureThumbs(filesDir, name) {
  const original = path.join(filesDir, 'original', name);
  if (!fs.existsSync(original) || Object.keys(THUMB_SIZES).every(s => fs.existsSync(path.join(filesDir, s, name)))) return Promise.resolve();
  if (!pending.has(name)) pending.set(name, (async () => { try { if (fs.statSync(original).size <= 25 * 1024 * 1024) await makeThumbs(filesDir, name, fs.readFileSync(original)); } catch {} finally { pending.delete(name); } })());
  return pending.get(name);
}
