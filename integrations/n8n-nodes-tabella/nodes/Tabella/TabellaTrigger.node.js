// SPDX-License-Identifier: AGPL-3.0-or-later
// Tabella Trigger: starts a workflow when a record in a table is created, updated or deleted.
// When the workflow is activated the node makes a webhook subscription in Tabella pointing at this workflow's own
// address (and keeps its signing secret); when it is deactivated the subscription is removed. Each call is checked
// against that secret, so only the Tabella it subscribed to can start the workflow.
const crypto = require('crypto');
const { tabellaRequest, loadOptions } = require('./GenericFunctions');

class TabellaTrigger {
  constructor() {
    this.description = {
      displayName: 'Tabella Trigger', name: 'tabellaTrigger', icon: 'file:tabella.svg', group: ['trigger'], version: 1,
      subtitle: '={{$parameter["events"].join(", ") + ": " + $parameter["table"]}}',
      description: 'Starts the workflow when records in a Tabella table are created, updated or deleted', defaults: { name: 'Tabella Trigger' },
      inputs: [], outputs: ['main'], credentials: [{ name: 'tabellaApi', required: true }],
      webhooks: [{ name: 'default', httpMethod: 'POST', responseMode: 'onReceived', path: 'webhook' }],
      properties: [
        { displayName: 'Table Name or ID', name: 'table', type: 'options', typeOptions: { loadOptionsMethod: 'getTables' }, default: '', required: true, description: 'Choose from the list, or specify an ID (workspace.table) using an <a href="https://docs.n8n.io/code/expressions/">expression</a>' },
        { displayName: 'When a Record Is', name: 'events', type: 'multiOptions', default: ['created', 'updated'], required: true, options: [{ name: 'Created', value: 'created' }, { name: 'Updated', value: 'updated' }, { name: 'Deleted', value: 'deleted' }] },
        { displayName: 'Options', name: 'options', type: 'collection', placeholder: 'Add Option', default: {}, options: [
          { displayName: 'Ignore Changes Made Through the API', name: 'ignoreApi', type: 'boolean', default: false, description: 'Whether to skip changes that came through Tabella’s API, such as this workflow’s own writes, so it can’t trigger itself' },
          { displayName: 'Only When These Fields Change', name: 'onlyFields', type: 'multiOptions', typeOptions: { loadOptionsMethod: 'getFields', loadOptionsDependsOn: ['table'] }, default: [], description: 'For updates: run only if one of these fields changed. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.' },
          { displayName: 'Simplify', name: 'simplify', type: 'boolean', default: false, description: 'Whether to return just the record, instead of the event with the record, what changed and the previous values' }] },
      ],
    };
    this.methods = { loadOptions };
    this.webhookMethods = { default: {
      async checkExists() {
        const data = this.getWorkflowStaticData('node');
        if (!data.webhookId) return false;
        const { webhooks } = await tabellaRequest.call(this, 'GET', '/webhooks');
        const mine = webhooks.find(w => w.id === data.webhookId);
        if (mine && mine.url === this.getNodeWebhookUrl('default') && mine.table === this.getNodeParameter('table') && mine.enabled) return true;
        if (mine) await tabellaRequest.call(this, 'DELETE', `/webhooks/${data.webhookId}`).catch(() => {}); // out of date: made again by create()
        delete data.webhookId; delete data.secret;
        return false;
      },
      async create() {
        const data = this.getWorkflowStaticData('node');
        const made = await tabellaRequest.call(this, 'POST', '/webhooks', { body: { table: this.getNodeParameter('table'), events: this.getNodeParameter('events'), url: this.getNodeWebhookUrl('default') } });
        data.webhookId = made.id; data.secret = made.secret;
        return true;
      },
      async delete() {
        const data = this.getWorkflowStaticData('node');
        if (data.webhookId) await tabellaRequest.call(this, 'DELETE', `/webhooks/${data.webhookId}`).catch(() => {});
        delete data.webhookId; delete data.secret;
        return true;
      },
    } };
  }

  async webhook() {
    const req = this.getRequestObject(), body = this.getBodyData(), data = this.getWorkflowStaticData('node'), options = this.getNodeParameter('options', {});
    // Only the Tabella this node subscribed to knows the secret.
    if (data.secret) {
      const raw = req.rawBody ? Buffer.from(req.rawBody) : Buffer.from(JSON.stringify(body));
      const expected = 'sha256=' + crypto.createHmac('sha256', data.secret).update(raw).digest('hex'), got = String(req.headers['x-tabella-signature'] || '');
      if (got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) { this.getResponseObject().status(401).json({ error: 'Signature does not match.' }); return { noWebhookResponse: true }; }
    }
    const event = body.event || {};
    if (event.type === 'ping') return { webhookResponse: { ok: true } }; // "Send a test" in Tabella: answered, not run
    if (!this.getNodeParameter('events', []).includes(event.type)) return { webhookResponse: { ok: true, skipped: 'event' } };
    if (options.ignoreApi && event.source === 'api') return { webhookResponse: { ok: true, skipped: 'api' } };
    if (event.type === 'updated' && options.onlyFields?.length && !(event.changed || []).some(f => options.onlyFields.includes(f))) return { webhookResponse: { ok: true, skipped: 'fields' } };
    const json = options.simplify ? { ...(body.record || {}) } : { event, record: body.record || null, previous: body.previous || null };
    return { webhookResponse: { ok: true }, workflowData: [this.helpers.returnJsonArray([json])] };
  }
}

module.exports = { TabellaTrigger };
