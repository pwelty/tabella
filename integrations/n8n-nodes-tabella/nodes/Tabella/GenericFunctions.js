// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared by the Tabella node and the Tabella Trigger: one authenticated call, and the lists the editor offers.
// n8n's own error classes when the package is installed inside n8n; plain errors otherwise (tests, odd installs).
let NodeApiError, NodeOperationError;
try { ({ NodeApiError, NodeOperationError } = require('n8n-workflow')); }
catch {
  NodeOperationError = class extends Error { constructor(node, message) { super(typeof message === 'string' ? message : message?.message); } };
  NodeApiError = class extends Error { constructor(node, error, options) { super(options?.message || error?.message || 'The request to Tabella failed.'); } };
}

async function tabellaRequest(method, path, { body, qs } = {}) {
  const credentials = await this.getCredentials('tabellaApi');
  const base = String(credentials.baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new NodeOperationError(this.getNode(), 'The Tabella address is missing from the credentials.');
  const options = { method, url: `${base}/api/v1${path}`, json: true, ...(body !== undefined ? { body } : {}), ...(qs ? { qs } : {}) };
  try { return await this.helpers.httpRequestWithAuthentication.call(this, 'tabellaApi', options); }
  catch (error) {
    // Tabella answers errors as { "error": "plain words" }: show those words.
    const said = error?.response?.body?.error || error?.cause?.response?.data?.error || error?.description;
    throw new NodeApiError(this.getNode(), error, said ? { message: said } : undefined);
  }
}

// "workspace.table" → "/workspace/table", safely.
function tablePath(table) {
  const [schema, ...rest] = String(table || '').split('.');
  if (!schema || !rest.length) throw new Error('Choose a table (written workspace.table).');
  return `/${encodeURIComponent(schema)}/${encodeURIComponent(rest.join('.'))}`;
}

const loadOptions = {
  async getTables() {
    const { tables } = await tabellaRequest.call(this, 'GET', '/tables');
    return tables.map(t => ({ name: `${t.workspace} › ${t.label}`, value: t.table }));
  },
  async getFields() {
    const table = this.getCurrentNodeParameter('table');
    if (!table) return [];
    const { fields } = await tabellaRequest.call(this, 'GET', `/tables${tablePath(table)}`);
    return fields.filter(f => f.type !== 'button').map(f => ({ name: f.label, value: f.name, description: f.type }));
  },
  async getEditableFields() {
    const table = this.getCurrentNodeParameter('table');
    if (!table) return [];
    const { fields } = await tabellaRequest.call(this, 'GET', `/tables${tablePath(table)}`);
    return fields.filter(f => f.editable).map(f => ({ name: f.label, value: f.name, description: f.type }));
  },
  async getViews() {
    const table = this.getCurrentNodeParameter('table');
    if (!table) return [];
    const views = await tabellaRequest.call(this, 'GET', `/views${tablePath(table)}`);
    return [{ name: '(all records)', value: '' }, ...views.filter(v => v.id).map(v => ({ name: v.name, value: String(v.id) }))];
  },
};

module.exports = { tabellaRequest, tablePath, loadOptions, NodeOperationError };
