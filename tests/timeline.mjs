// SPDX-License-Identifier: AGPL-3.0-or-later
// Timeline and Gantt views on the disposable tabella_test database: bars from a start date to an end date, lanes
// by a choice field, dragging a bar to move it and its end to stretch it (saved like any edit), zoom, and a Gantt
// chart with one line per record and arrows from what each depends on.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 26, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { alice, bob } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const day = n => { const d = new Date(Date.now() + n * 86400000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
await db.query(`CREATE TABLE public.jobs (id serial PRIMARY KEY, name text NOT NULL, starts date, ends date, stage text, CHECK (ends IS NULL OR starts IS NULL OR ends >= starts));
  CREATE TABLE public.job_needs (job_id integer NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE, needs_id integer NOT NULL REFERENCES public.jobs(id) ON DELETE CASCADE, PRIMARY KEY (job_id, needs_id));
  INSERT INTO public.jobs (name, starts, ends, stage) VALUES ('Sketch', '${day(-3)}', '${day(1)}', 'Doing'), ('Stretch canvas', '${day(2)}', '${day(2)}', 'To do'), ('Paint', '${day(3)}', '${day(12)}', 'To do'), ('Varnish', '${day(10)}', '${day(13)}', 'To do'), ('Someday', NULL, NULL, NULL);
  INSERT INTO public.job_needs VALUES (3, 1), (3, 2), (4, 3);
  INSERT INTO tabella.column_meta (schema_name, table_name, column_name, label, kind, options) VALUES ('public','jobs','stage','Stage','single_select','[{"value":"To do"},{"value":"Doing"},{"value":"Done"}]');
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.jobs, public.job_needs TO ${PREFIX}g_public_editor; GRANT USAGE ON SEQUENCE public.jobs_id_seq TO ${PREFIX}g_public_editor;
  GRANT SELECT ON public.jobs, public.job_needs TO ${PREFIX}g_public_reader;`);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-timeline-'));
const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];
async function signedIn(a) {
  const p = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(a.email); await p.locator('[name=password]').fill(a.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  return p;
}
const job = async name => (await db.query('SELECT starts::text, ends::text FROM public.jobs WHERE name = $1', [name])).rows[0];
const shots = process.env.SHOTS_DIR;

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const p = await signedIn(alice);
  await p.goto(url + '/#/public/jobs'); await expect(p.locator('#record-count')).toHaveText('5 records');
  const newView = async (action, name) => { await p.locator('#view-new').click();  p.once('dialog', d => d.accept(name)); await p.locator(`#view-menu-panel [data-action=${action}]`).click(); await expect(p.locator('.view-tab.selected')).toContainText(name); };

  // ---- timeline ----
  await newView('new-timeline', 'Plan');
  await expect(p.locator('.tl-bar')).toHaveCount(4); await expect(p.locator('.tl-controls')).toContainText('1 without a starts');
  await expect(p.locator('.tl-lane')).toHaveText([/To do\s*3/, /Doing\s*1/, /Done\s*0/]); // lanes by the choice field, in its order
  const box = async name => p.locator('.tl-bar', { hasText: name }).boundingBox();
  const paint = await box('Paint'), stretch = await box('Stretch canvas'), px = stretch.width + 2; // one day
  expect(Math.round((paint.width + 2) / px)).toBe(10); // ten days long
  expect(Math.round((paint.x - stretch.x) / px)).toBe(1); // starts the day after
  expect((await box('Varnish')).y).toBeGreaterThan(paint.y); // overlaps Paint in the same lane: its own line
  expect((await box('Stretch canvas')).y).toBe(paint.y); // doesn't overlap: shares a line
  await expect(p.locator('.tl-today')).toHaveCount(1);
  if (shots) await p.screenshot({ path: path.join(shots, 'timeline.png') });
  check('A timeline draws each record from its start to its end date, in lanes by a choice field, packing bars that don’t overlap onto one line');

  // Drag a bar three days later: both dates move. Stretch its end two more days: only the end moves.
  const drag = async (locator, dx, at = 0.5) => { const b = await locator.boundingBox(); await p.mouse.move(b.x + b.width * at, b.y + b.height / 2); await p.mouse.down(); await p.mouse.move(b.x + b.width * at + dx / 2, b.y + b.height / 2, { steps: 4 }); await p.mouse.move(b.x + b.width * at + dx, b.y + b.height / 2, { steps: 4 }); };
  await drag(p.locator('.tl-bar', { hasText: 'Stretch canvas' }), px * 3, 0.3);
  await Promise.all([p.waitForResponse(r => r.url().includes('/api/rows/public/jobs/2') && r.request().method() === 'PATCH'), p.mouse.up()]);
  expect(await job('Stretch canvas')).toEqual({ starts: day(5), ends: day(5) });
  await drag(p.locator('.tl-bar', { hasText: 'Stretch canvas' }).locator('[data-grip=e]'), px * 2);
  await Promise.all([p.waitForResponse(r => r.url().includes('/api/rows/public/jobs/2') && r.request().method() === 'PATCH'), p.mouse.up()]);
  expect(await job('Stretch canvas')).toEqual({ starts: day(5), ends: day(7) });
  await expect(p.locator('#save-status')).toContainText('Saved');
  // A plain click opens the record; the database's own rule (ends >= starts) still decides.
  await p.locator('.tl-bar', { hasText: 'Sketch' }).locator('span').click(); await expect(p.locator('#record-form')).toBeVisible(); await p.keyboard.press('Escape');
  check('Dragging a bar moves both dates, dragging its end changes the end only, each saved as an ordinary edit; a click opens the record');

  // Zoom and lanes are remembered with the view.
  await p.locator('[data-tl=zoom]').selectOption('day');
  expect(Math.round((await box('Paint')).width)).toBeGreaterThan(Math.round(paint.width * 2));
  await p.locator('[data-tl=groupBy]').selectOption(''); await expect(p.locator('.tl-lane')).toHaveCount(0);
  await expect.poll(async () => (await db.query(`SELECT config FROM tabella.views WHERE name = 'Plan'`)).rows[0]?.config).toMatchObject({ startField: 'starts', endField: 'ends', zoom: 'day' });
  await p.reload(); await expect(p.locator('.view-tab.selected')).toContainText('Plan'); await expect(p.locator('[data-tl=zoom]')).toHaveValue('day'); await expect(p.locator('.tl-bar')).toHaveCount(4);
  check('Zoom, lanes and the date fields are saved with the view');

  // ---- Gantt ----
  await newView('new-gantt', 'Schedule');
  await expect(p.locator('.tl-name')).toHaveText(['Sketch', 'Paint', 'Stretch canvas', 'Varnish']); // one line each, by start date
  const needs = await p.locator('[data-tl=dependsOn] option').allTextContents();
  expect(needs.length).toBeGreaterThanOrEqual(2); // "nothing" and the table's link(s) to itself
  const link = (await p.evaluate(() => table().columns.filter(c => c.kind === 'link' && c.ref === 'public.jobs').map(c => ({ name: c.name, label: c.label }))));
  const depends = link.find(l => /job_id$/.test(l.name)) || link[0];
  await p.locator('[data-tl=dependsOn]').selectOption(depends.name);
  await expect(p.locator('.tl-dep')).toHaveCount(3);
  await expect(p.locator('.tl-dep.is-late')).toHaveCount(2); // Paint starts before Stretch canvas ends (it was dragged later), and Varnish before Paint ends
  if (shots) await p.screenshot({ path: path.join(shots, 'gantt.png') });
  await p.locator('.tl-name', { hasText: 'Varnish' }).click(); await expect(p.locator('#record-form')).toBeVisible(); await p.keyboard.press('Escape');
  expect(errors).toEqual([]);
  check('A Gantt chart gives each record its own line with its name, and draws arrows from what it depends on, in red where the order is broken');

  // Someone who can only read: the same picture, nothing moves.
  const r = await signedIn(bob);
  await r.goto(url + '/#/public/jobs'); await r.locator('.view-tab', { hasText: 'Plan' }).click();
  await expect(r.locator('.tl-bar')).toHaveCount(4); await expect(r.locator('.tl-bar.can-move')).toHaveCount(0); await expect(r.locator('.tl-grip')).toHaveCount(0);
  const before = await job('Paint'), bar = await r.locator('.tl-bar', { hasText: 'Paint' }).boundingBox();
  await r.mouse.move(bar.x + 20, bar.y + 8); await r.mouse.down(); await r.mouse.move(bar.x + 200, bar.y + 8, { steps: 5 }); await r.mouse.up();
  await expect(r.locator('#record-form')).toBeVisible(); // it only opened the record
  expect(await job('Paint')).toEqual(before);
  check('For someone who can only read the table the bars don’t move');
} catch (e) { failure = e; console.error(e); console.error('ERRS', JSON.stringify(errors), await browser.contexts()[0]?.pages()[0]?.locator('#toast').innerText().catch(() => ''), JSON.stringify((await db.query('SELECT name, type FROM tabella.views')).rows)); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
