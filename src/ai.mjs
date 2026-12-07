// SPDX-License-Identifier: AGPL-3.0-or-later
// AI fields. An AI field is an ordinary long-text column whose metadata carries a prompt written with {Field} names,
// like "Describe {Title} in one sentence for a catalogue". Pressing Generate fills the field for one record: the
// prompt is filled in from that record (read as the person, so row rules and hidden fields apply), sent to the
// language model an administrator set up (Admin → Settings → AI), and the answer is saved as the person, through the
// same UPDATE an edit would make. The value is then plain text: anyone who can edit the field can change it, and
// plain SQL sees it. Nothing runs by itself.
// The provider settings live in tabella.ai_settings (administrator connection only; the key sealed with the instance
// secret, like the mailbox password). Every call to the model is counted in tabella.ai_calls, by category.
import { seal, open } from './connections.mjs';
import { safeFetch } from './outbound.mjs';
import { getRow, updateRow, UserError } from './data.mjs';
import { m as metrics } from './metrics.mjs';

export const AI_SQL = `
CREATE TABLE IF NOT EXISTS tabella.ai_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id), provider text NOT NULL CHECK (provider IN ('anthropic','openai')),
  base_url text NOT NULL, model text NOT NULL, key_sealed text, key_hint text, enabled boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE tabella.ai_settings ADD COLUMN IF NOT EXISTS daily_limit integer NOT NULL DEFAULT 200 CHECK (daily_limit BETWEEN 1 AND 100000);
COMMENT ON TABLE tabella.ai_settings IS 'The language model AI fields use. Read only by the administrator connection; the key is encrypted.';
CREATE TABLE IF NOT EXISTS tabella.ai_calls (
  id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), category text NOT NULL, actor text,
  schema_name text, table_name text, column_name text, row_id text, model text,
  input_tokens integer, output_tokens integer, ok boolean NOT NULL, error text);
CREATE INDEX IF NOT EXISTS ai_calls_at ON tabella.ai_calls (at);
COMMENT ON TABLE tabella.ai_calls IS 'Every call Tabella made to a language model: when, why (category), for whom, and the tokens it used.';`;

export const AI_DEFAULTS = {
  anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-haiku-5-5' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini' }, // or any server that speaks the same API: Ollama, OpenRouter, LM Studio
};
const SYSTEM = 'You fill in one field of a record in a database. Answer with the field’s value only: no preamble, no quotation marks, no explanation. If the record doesn’t hold enough to answer, say so in a few words.';
const fail = (m, status = 422) => Object.assign(new Error(m), { status });

// {Field} names in a prompt, each replaced by that field's value in the record (by label or column name).
export function fillPrompt(template, t, row) {
  return String(template).replace(/\{([^}]+)\}/g, (m, name) => {
    const c = t.columns.find(x => x.label.toLowerCase() === name.trim().toLowerCase() || x.name === name.trim());
    if (!c) return m;
    const v = row[c.name];
    if (v == null) return '';
    if (Array.isArray(v)) return v.map(x => x?.label ?? x?.title ?? x?.name ?? x).join(', ');
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  });
}
// The {Field} names in a prompt that no field of the table answers to.
export function unknownFields(template, t) {
  return [...String(template).matchAll(/\{([^}]+)\}/g)].map(m => m[1].trim())
    .filter(n => !t.columns.some(x => x.label.toLowerCase() === n.toLowerCase() || x.name === n));
}
export function cleanPrompt(text, t) {
  const prompt = String(text || '').trim();
  if (!prompt) throw fail('Write the prompt: what the AI should write, with {Field} names for the values it works from.');
  if (prompt.length > 4000) throw fail('A prompt can be up to 4,000 characters.');
  const unknown = unknownFields(prompt, t);
  if (unknown.length) throw fail(`The prompt names ${unknown.map(n => `{${n}}`).join(', ')}, which ${unknown.length === 1 ? 'isn’t a field' : 'aren’t fields'} of ${t.label}.`);
  return prompt;
}

export function makeAi({ adminPool, secret }) {
  const row = async () => adminPool ? (await adminPool.query('SELECT * FROM tabella.ai_settings').catch(() => ({ rows: [] }))).rows[0] || null : null;
  const count = (call, r) => adminPool?.query(`INSERT INTO tabella.ai_calls (category, actor, schema_name, table_name, column_name, row_id, model, input_tokens, output_tokens, ok, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [call.category, call.actor || null, call.schema || null, call.table || null, call.column || null, call.rowId == null ? null : String(call.rowId), r.model || null, r.input ?? null, r.output ?? null, r.ok, r.error ? String(r.error).slice(0, 300) : null]).catch(() => {});

  // One question to the model, counted whatever comes of it. Returns the answer's text.
  async function ask(s, prompt, call) {
    const key = s.key_sealed ? open(secret, s.key_sealed) : '';
    const base = s.base_url.replace(/\/+$/, '');
    let res, body, out = { model: s.model, ok: false };
    try {
      if (s.provider === 'anthropic') {
        res = await safeFetch(`${base}/v1/messages`, { method: 'POST', signal: AbortSignal.timeout(60000), headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model: s.model, max_tokens: 1024, system: SYSTEM, messages: [{ role: 'user', content: prompt }] }) });
        body = await res.json().catch(() => ({}));
        if (!res.ok) throw fail(providerError(res.status, body), 502);
        out = { ...out, input: body.usage?.input_tokens, output: body.usage?.output_tokens };
        out.text = (body.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
      } else {
        res = await safeFetch(`${base}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(60000), headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify({ model: s.model, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }] }) });
        body = await res.json().catch(() => ({}));
        if (!res.ok) throw fail(providerError(res.status, body), 502);
        out = { ...out, input: body.usage?.prompt_tokens, output: body.usage?.completion_tokens };
        out.text = String(body.choices?.[0]?.message?.content || '').trim();
      }
      out.ok = true;
      metrics.aiCalls.inc({ category: call.category, outcome: 'ok' });
      await count(call, out);
      return out.text;
    } catch (e) {
      const message = e.status ? e.message : e.name === 'TimeoutError' ? 'The AI didn’t answer within a minute.' : `Couldn’t reach the AI (${e.cause?.code || e.message}).`;
      metrics.aiCalls.inc({ category: call.category, outcome: 'failed' });
      await count(call, { ...out, ok: false, error: message });
      throw fail(message, e.status === 422 ? 422 : 502);
    }
  }

  const ai = {
    async view() {
      const r = await row();
      const usage = adminPool ? (await adminPool.query(`SELECT count(*)::int AS calls, count(*) FILTER (WHERE NOT ok)::int AS failed, coalesce(sum(input_tokens), 0)::int AS input, coalesce(sum(output_tokens), 0)::int AS output FROM tabella.ai_calls WHERE at > now() - interval '30 days'`).catch(() => ({ rows: [{}] }))).rows[0] : {};
      return { settings: r ? { provider: r.provider, baseUrl: r.base_url, model: r.model, keyHint: r.key_hint, enabled: r.enabled, dailyLimit: r.daily_limit } : null, defaults: AI_DEFAULTS, usage };
    },
    async ready() { const r = await row(); return !!r?.enabled; },
    async save(b) {
      const before = await row();
      const provider = b.provider === 'openai' ? 'openai' : b.provider === 'anthropic' ? 'anthropic' : null;
      if (!provider) throw fail('Choose the kind of AI service.');
      const baseUrl = String(b.baseUrl || AI_DEFAULTS[provider].baseUrl).trim();
      if (!/^https?:\/\/[^\s/]+/i.test(baseUrl)) throw fail('The address starts with https:// (or http:// for a server on your own network).');
      const model = String(b.model || AI_DEFAULTS[provider].model).trim().slice(0, 120);
      const key = String(b.key || '').trim();
      if (!key && !before?.key_sealed && provider === 'anthropic') throw fail('Enter the API key. Make one in the Anthropic Console.');
      const sealed = key ? seal(secret, key) : before?.key_sealed || null, hint = key ? key.slice(-4) : before?.key_hint || null;
      const limit = Number(b.dailyLimit ?? before?.daily_limit ?? 200);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100000) throw fail('The daily limit is a whole number of calls, from 1 to 100,000.');
      await adminPool.query(`INSERT INTO tabella.ai_settings (id, provider, base_url, model, key_sealed, key_hint, enabled, daily_limit) VALUES (true, $1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (id) DO UPDATE SET provider = $1, base_url = $2, model = $3, key_sealed = $4, key_hint = $5, enabled = $6, daily_limit = $7, updated_at = now()`, [provider, baseUrl, model, sealed, hint, b.enabled !== false, limit]);
      return ai.view();
    },
    async remove() { await adminPool.query('DELETE FROM tabella.ai_settings'); },
    // A tiny question, to check the address, the key and the model.
    async test({ actor } = {}) {
      const s = await row();
      if (!s) throw fail('Save the AI settings first.');
      const answer = await ask(s, 'Reply with the single word: ready', { category: 'test', actor });
      return { answer: answer.slice(0, 200) };
    },
    // Fill one AI field of one record, as the person (db is their transaction).
    async generate({ db, cat, t, column, id, actor }) {
      const c = t.columns.find(x => x.name === column && x.ai);
      if (!c) throw new UserError('That isn’t an AI field.', 404);
      if (!c.editable || t.readOnlyReason) throw new UserError(`You can’t change ${c.label}, so the AI can’t fill it in for you.`, 403);
      const s = await row();
      if (!s?.enabled) throw new UserError('AI isn’t set up. An administrator can add it in Settings → AI.', 503);
      const record = await getRow(db, cat, t, id);
      if (!record) throw new UserError('This record no longer exists, or you can’t see it.', 404);
      const prompt = fillPrompt(c.ai.prompt, t, record);
      // A ceiling on spending: AI fields make at most daily_limit calls a day (UTC), whoever asks.
      const today = Number((await adminPool.query(`SELECT count(*) AS n FROM tabella.ai_calls WHERE category = 'field' AND at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`)).rows[0].n);
      if (today >= s.daily_limit) throw new UserError(`AI fields have made today’s ${s.daily_limit.toLocaleString('en-US')} calls, the limit set in Settings → AI. They can write again tomorrow, or an administrator can raise the limit.`, 429);
      const text = await ask(s, prompt, { category: 'field', actor, schema: t.schema, table: t.name, column, rowId: id }).catch(e => { throw new UserError(e.message, e.status || 502); });
      return updateRow(db, cat, t, id, { [column]: text.slice(0, 20000) });
    },
  };
  return ai;
}

function providerError(status, body) {
  const said = body?.error?.message || body?.error || body?.message;
  if (status === 401 || status === 403) return 'The AI service refused the key. Check it in Settings → AI.';
  if (status === 404) return `The AI service doesn’t know that model or address${said ? ` (${String(said).slice(0, 120)})` : ''}.`;
  if (status === 429) return 'The AI service is busy or the account has run out of credit. Try again later.';
  return `The AI service answered with an error (${status}${said ? `: ${String(said).slice(0, 160)}` : ''}).`;
}
