// SPDX-License-Identifier: AGPL-3.0-or-later
// Attachments in the grid and the record panel, on the disposable tabella_test database: a picture is a real link
// (right-click can save it, with its own name), one click opens it in the viewer with a download button, Escape closes
// it, and a file that isn't a picture downloads.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 17, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-attachments-'));
fs.cpSync(path.join(root, 'tests/fixtures/files'), filesDir, { recursive: true, filter: src => !/_fixture-heron\.png$/.test(src) });
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const p = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(alice.email); await p.locator('[name=password]').fill(alice.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  // A second picture and a text file on the same record, added the ordinary way.
  const png = fs.readFileSync(path.join(root, 'tests/fixtures/files/original/fixture-heron.png'));
  const added = await p.evaluate(async bytes => {
    const fd = new FormData();
    fd.append('file', new File([new Uint8Array(bytes)], 'second picture.png', { type: 'image/png' }));
    fd.append('file', new File(['plain words'], 'notes.txt', { type: 'text/plain' }));
    return (await fetch('/api/files/gallery/paintings/10/image', { method: 'POST', body: fd })).status;
  }, [...png]);
  expect(added).toBe(201);

  await p.goto(url + '/#/gallery/paintings'); await expect(p.locator('#record-count')).toHaveText('3 records');
  const row = p.locator('#grid .tabulator-table .tabulator-row', { hasText: 'Heron at dusk' });
  const links = row.locator('.thumbs a[data-file-name]');
  await expect(links).toHaveCount(3);
  const first = links.first();
  expect(await first.getAttribute('href')).toBe('/files/original/fixture-heron.png'); // a real link: right-click → save works
  expect(await first.getAttribute('download')).toBe('heron.png'); // saved under its own name
  await expect(row.locator('.thumbs a[data-file-image]')).toHaveCount(2); await expect(row.locator('.thumbs a:not([data-file-image])')).toHaveCount(1);
  check('In the grid each attachment is a link to the file, named as the person named it');

  // One click on a picture: the viewer, not the record panel and not cell editing.
  await first.click();
  const viewer = p.locator('#file-viewer');
  await expect(viewer).toBeVisible(); await expect(p.locator('#drawer')).toBeHidden(); await expect(p.locator('.tabulator-editing')).toHaveCount(0);
  await expect(p.locator('#viewer-image')).toHaveAttribute('src', '/files/original/fixture-heron.png');
  expect(await p.locator('#viewer-image').evaluate(img => new Promise(r => (img.complete ? r(img.naturalWidth) : (img.onload = () => r(img.naturalWidth)))))).toBeGreaterThan(0); // it really loaded
  await expect(p.locator('#viewer-name')).toHaveText(/heron\.png\s+·\s+1 of 2/);
  await p.locator('#viewer-next').click(); await expect(p.locator('#viewer-name')).toHaveText(/second picture\.png\s+·\s+2 of 2/);
  await p.keyboard.press('ArrowLeft'); await expect(p.locator('#viewer-name')).toHaveText(/heron\.png/);
  const [download] = await Promise.all([p.waitForEvent('download'), p.locator('#viewer-download').click()]);
  expect(download.suggestedFilename()).toBe('heron.png'); expect(fs.statSync(await download.path()).size).toBe(png.length);
  await p.keyboard.press('Escape'); await expect(viewer).toBeHidden();
  await first.click(); await expect(viewer).toBeVisible(); await p.locator('#viewer-close').click(); await expect(viewer).toBeHidden();
  check('One click on a picture opens it in a viewer: next and previous, arrow keys, a download button that saves the file under its name, Escape or the close button to leave');

  // A file that isn't a picture downloads.
  const [textFile] = await Promise.all([p.waitForEvent('download'), row.locator('.thumbs a:not([data-file-image])').click()]);
  expect(textFile.suggestedFilename()).toBe('notes.txt'); expect(fs.readFileSync(await textFile.path(), 'utf8')).toBe('plain words');
  await expect(viewer).toBeHidden(); await expect(p.locator('#drawer')).toBeHidden();
  // In the record panel too.
  await row.locator('.tabulator-cell').first().click(); await expect(p.locator('#record-form')).toBeVisible();
  await p.locator('#drawer a[data-file-image]').first().click();
  await expect(viewer).toBeVisible(); await expect(p.locator('#viewer-image')).toHaveAttribute('src', '/files/original/fixture-heron.png');
  await p.keyboard.press('Escape'); await expect(viewer).toBeHidden(); await expect(p.locator('#record-form')).toBeVisible(); // only the viewer closed
  expect(errors).toEqual([]);
  check('Other files download when clicked, and the record panel’s pictures open in the same viewer');
} catch (e) { failure = e; console.error(e); console.error(log.slice(-2000)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
