// SPDX-License-Identifier: AGPL-3.0-or-later
// AI fields on the disposable tabella_test database, against a stand-in language model (no real AI service is
// called): the AI settings (key sealed, never sent back), the test button, adding an AI field with a prompt, a prompt
// that names a field that isn't there, Generate in a record and for every empty record, the value saved as an
// ordinary edit, every call counted, the service's refusals in plain words, and an OpenAI-compatible server.
import { chromium, expect } from '@playwright/test';
import pg from 'pg';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { resetTestDatabase, guard, PREFIX } from './testdb.mjs';

const root = process.cwd();
const port = Number(process.env.TEST_PORT || 4319) + 35, url = `http://127.0.0.1:${port}`;
const check = name => console.log('PASS', name);
const urls = await resetTestDatabase();
const { olive } = urls.accounts;
const db = new pg.Client({ connectionString: urls.admin }); await db.connect(); await guard(db);
const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabella-ai-'));
const KEY = 'sk-ant-test-key-7731';

// The stand-in: Anthropic's Messages API and the OpenAI chat API, answering from the prompt it was sent.
const calls = [];
const model = http.createServer((req, res) => {
  let body = ''; req.on('data', d => body += d); req.on('end', () => {
    const b = JSON.parse(body || '{}'); calls.push({ path: req.url, headers: req.headers, body: b });
    const reply = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    if (req.url === '/v1/messages') {
      if (req.headers['x-api-key'] !== KEY) return reply(401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } });
      const text = b.messages[0].content;
      return reply(200, { content: [{ type: 'text', text: /ready/.test(text) ? 'ready' : `A note on: ${text}` }], usage: { input_tokens: 12, output_tokens: 7 } });
    }
    if (req.url === '/oai/chat/completions') return reply(200, { choices: [{ message: { content: `OAI: ${b.messages[1].content}` } }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
    reply(404, { error: { message: 'no such model' } });
  });
});
await new Promise(r => model.listen(0, '127.0.0.1', r));
const modelUrl = `http://127.0.0.1:${model.address().port}`;

const server = spawn(process.execPath, ['server.mjs'], { cwd: root, env: { ...process.env, DATABASE_URL: urls.app, ADMIN_DATABASE_URL: urls.admin, TABELLA_ROLE_PREFIX: PREFIX, SMTP_URL: '', BETTER_AUTH_SECRET: urls.secret, BETTER_AUTH_URL: url, PORT: String(port), FILES_DIR: filesDir }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; server.stdout.on('data', d => log += d); server.stderr.on('data', d => log += d);
const browser = await chromium.launch(); const errors = [];
const one = async (sql, a) => (await db.query(sql, a)).rows[0];

let failure;
try {
  for (let i = 0; i < 100 && !/http:\/\/127/.test(log); i++) await new Promise(r => setTimeout(r, 150));
  const p = await (await browser.newContext({ viewport: { width: 1400, height: 900 } })).newPage(); p.on('pageerror', e => errors.push(e.message));
  await p.goto(url + '/login'); await p.locator('[name=email]').fill(olive.email); await p.locator('[name=password]').fill(olive.password);
  await Promise.all([p.waitForResponse(r => r.url().endsWith('/api/auth/sign-in/email')), p.locator('#login-form button').click()]); await p.waitForURL(url + '/');
  const raw = (method, u, data) => p.request[method](url + u, { headers: { Origin: url }, data });
  const api = async (method, u, data) => { const r = await raw(method, u, data); if (r.status() >= 400) throw new Error(`${method} ${u} ${r.status()} ${await r.text()}`); return r.json(); };

  // ---- the AI settings ----
  await p.goto(url + '/admin/settings');
  const f = p.locator('#ai-form');
  await expect(f.locator('[name=model]')).toHaveAttribute('placeholder', 'claude-haiku-5-5');
  await expect(f.locator('[data-ai=test]')).toBeDisabled(); // nothing saved yet
  await f.locator('[name=baseUrl]').fill(modelUrl); await f.locator('[name=key]').fill(KEY);
  await f.locator('button[type=submit]').click(); await expect(p.locator('#ai-status')).toContainText('Saved');
  await f.locator('[data-ai=test]').click(); await expect(p.locator('#ai-status')).toContainText('It answered: “ready”');
  const saved = await one('SELECT provider, base_url, model, key_sealed, key_hint FROM tabella.ai_settings');
  expect([saved.provider, saved.base_url, saved.model, saved.key_hint]).toEqual(['anthropic', modelUrl, 'claude-haiku-5-5', '7731']);
  expect(saved.key_sealed).not.toContain(KEY);
  expect(JSON.stringify(await api('get', '/api/admin/ai'))).not.toContain(KEY);
  expect(calls.at(-1).headers['x-api-key']).toBe(KEY); expect(calls.at(-1).body.model).toBe('claude-haiku-5-5');
  await expect(f.locator('[name=key]')).toHaveAttribute('placeholder', /ends 7731/);
  await expect(p.locator('#ai-usage')).toContainText('1 call');
  check('An administrator sets up the AI service; the key is sealed, never sent back, and the test asks the model a tiny question');

  // ---- an AI field ----
  const ws = await api('post', '/api/workspaces', { label: 'Studio' }), s = ws.schema;
  const t = (await api('post', `/api/workspaces/${s}/tables`, { label: 'Works' })).table;
  await api('post', `/api/tables/${s}/${t}/fields`, { label: 'Medium', type: 'text' });
  const bad = await raw('post', `/api/tables/${s}/${t}/fields`, { label: 'Blurb', type: 'ai', prompt: 'Describe {Name} in {Colour}' });
  expect(bad.status()).toBe(422); expect(await bad.text()).toContain('{Colour}, which isn’t a field of Works');
  expect((await one(`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'blurb'`, [s, t])).n).toBe(0); // nothing was made
  const add = values => api('post', `/api/rows/${s}/${t}`, { values });
  const heron = await add({ name: 'Heron', medium: 'Oil' }); await add({ name: 'Fox', medium: 'Ink' }); await add({ name: 'Owl' });
  await p.goto(url + `/#/${s}/${t}`); await p.reload(); await expect(p.locator('#record-count')).toHaveText('3 records');
  await p.locator('#add-field').click();
  await p.locator('#field-form [name=label]').fill('Blurb'); await p.locator('#field-type').selectOption('ai');
  await expect(p.locator('#field-prompt')).toBeVisible(); await expect(p.locator('#field-note')).toContainText('✨ Generate');
  await p.locator('#field-form [name=prompt]').fill('Describe {Name} ({Medium}) in one line.');
  await p.locator('#field-add').click(); await expect(p.locator('#toast')).toContainText('Field “Blurb” added');
  expect((await one(`SELECT kind, config FROM tabella.column_meta WHERE schema_name = $1 AND table_name = $2 AND column_name = 'blurb'`, [s, t]))).toEqual({ kind: 'long_text', config: { ai: { prompt: 'Describe {Name} ({Medium}) in one line.' } } });
  expect((await one(`SELECT data_type FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'blurb'`, [s, t])).data_type).toBe('text');
  await expect(p.locator('.tabulator-col[tabulator-field=blurb] .field-icon')).toHaveText('✨');
  check('An AI field is a plain text column with a prompt naming other fields; a prompt naming a field that isn’t there is refused before anything is made');

  // ---- Generate in a record ----
  const id = heron.row?.id ?? heron.id;
  await p.locator('#grid .tabulator-row', { hasText: 'Heron' }).locator('.row-open').click();
  await p.locator('[data-ai-generate=blurb]').click();
  await expect(p.locator('#toast')).toContainText('Blurb written');
  await expect(p.locator('#record-form [name=blurb]')).toHaveValue('A note on: Describe Heron (Oil) in one line.');
  expect((await one(`SELECT blurb FROM ${pg.escapeIdentifier(s)}.${pg.escapeIdentifier(t)} WHERE id = $1`, [id])).blurb).toBe('A note on: Describe Heron (Oil) in one line.');
  const change = await one(`SELECT actor, source FROM tabella.changes WHERE table_name = $1 AND op = 'UPDATE' ORDER BY id DESC LIMIT 1`, [t]);
  expect(change.actor).toBe(olive.email);
  await p.keyboard.press('Escape');
  check('Generate fills the field for one record, saved as an ordinary edit by the person who pressed it');

  // ---- every empty record ----
  await p.locator('.tabulator-col[tabulator-field=blurb]').click({ button: 'right' });
  await p.locator('.tabulator-menu-item', { hasText: 'Generate for empty records' }).click();
  await expect(p.locator('#toast')).toContainText('Wrote Blurb for 2 records');
  const blurbs = (await db.query(`SELECT name, blurb FROM ${pg.escapeIdentifier(s)}.${pg.escapeIdentifier(t)} ORDER BY id`)).rows;
  expect(blurbs.map(r => r.blurb)).toEqual(['A note on: Describe Heron (Oil) in one line.', 'A note on: Describe Fox (Ink) in one line.', 'A note on: Describe Owl () in one line.']);
  const counted = (await db.query(`SELECT category, actor, table_name, column_name, input_tokens, output_tokens, ok FROM tabella.ai_calls ORDER BY id`)).rows;
  expect(counted.map(r => r.category)).toEqual(['test', 'field', 'field', 'field']);
  expect(counted.slice(1).every(r => r.actor === olive.email && r.table_name === t && r.column_name === 'blurb' && r.input_tokens === 12 && r.output_tokens === 7 && r.ok)).toBe(true);
  check('“Generate for empty records” fills only the empty ones; every call is counted with its reason, person, field and tokens');

  // ---- a daily ceiling on AI calls ----
  await api('put', '/api/admin/ai', { provider: 'anthropic', baseUrl: modelUrl, model: 'claude-haiku-5-5', dailyLimit: 3 }); // 3 already made today
  const capped = await raw('post', `/api/ai/${s}/${t}/${id}/blurb`);
  expect(capped.status()).toBe(429); expect(await capped.text()).toContain('today’s 3 calls');
  expect((await one(`SELECT count(*)::int n FROM tabella.ai_calls WHERE category = 'field'`)).n).toBe(3); // the model wasn't asked
  expect((await raw('put', '/api/admin/ai', { provider: 'anthropic', baseUrl: modelUrl, dailyLimit: 0 })).status()).toBe(422);
  await api('put', '/api/admin/ai', { provider: 'anthropic', baseUrl: modelUrl, model: 'claude-haiku-5-5', dailyLimit: 200 });
  check('AI fields stop at the daily number of calls set in Settings, before asking the model');

  // ---- edit the prompt; refusals ----
  await p.locator('.tabulator-col[tabulator-field=blurb] .tabulator-header-popup-button').click();
  p.once('dialog', d => d.accept('Name {Name} in French.'));
  await p.locator('.tabulator-menu-item', { hasText: 'Edit prompt' }).click(); await expect(p.locator('#toast')).toContainText('Field updated');
  expect((await one(`SELECT config FROM tabella.column_meta WHERE schema_name = $1 AND table_name = $2 AND column_name = 'blurb'`, [s, t])).config.ai.prompt).toBe('Name {Name} in French.');
  await api('put', '/api/admin/ai', { provider: 'anthropic', baseUrl: modelUrl, model: 'claude-haiku-5-5', key: 'sk-wrong' });
  const refused = await raw('post', `/api/ai/${s}/${t}/${id}/blurb`);
  expect(refused.status()).toBe(502); expect(await refused.text()).toContain('The AI service refused the key');
  expect((await one(`SELECT ok, error FROM tabella.ai_calls ORDER BY id DESC LIMIT 1`))).toEqual({ ok: false, error: 'The AI service refused the key. Check it in Settings → AI.' });
  expect((await one(`SELECT blurb FROM ${pg.escapeIdentifier(s)}.${pg.escapeIdentifier(t)} WHERE id = $1`, [id])).blurb).toContain('Heron (Oil)'); // untouched
  const notAi = await raw('post', `/api/ai/${s}/${t}/${id}/medium`); expect(notAi.status()).toBe(404);
  await api('delete', '/api/admin/ai');
  const off = await raw('post', `/api/ai/${s}/${t}/${id}/blurb`); expect(off.status()).toBe(503); expect(await off.text()).toContain('AI isn’t set up');
  check('The prompt can be changed; a refused key, a field that isn’t an AI field and a missing AI service are plain refusals that change nothing');

  // ---- an OpenAI-compatible server, no key ----
  await api('put', '/api/admin/ai', { provider: 'openai', baseUrl: modelUrl + '/oai', model: 'llama3' });
  const r = await api('post', `/api/ai/${s}/${t}/${id}/blurb`);
  expect(r.blurb).toBe('OAI: Name Heron in French.');
  expect(calls.at(-1).headers.authorization).toBeUndefined(); expect(calls.at(-1).body.model).toBe('llama3');
  expect(errors).toEqual([]);
  check('An OpenAI-compatible server (Ollama, LM Studio, OpenRouter) works too, without a key when it needs none');
} catch (e) { failure = e; console.error(e); console.error('ERRS', JSON.stringify(errors)); console.error(log.slice(-2500)); }
finally { await browser.close(); server.kill(); model.close(); await db.end(); fs.rmSync(filesDir, { recursive: true, force: true }); }
process.exit(failure ? 1 : 0);
