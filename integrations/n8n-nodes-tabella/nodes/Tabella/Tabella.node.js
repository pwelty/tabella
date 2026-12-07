// SPDX-License-Identifier: AGPL-3.0-or-later
// Tabella: read and change records from an n8n workflow, as the person whose API key the credentials hold.
const { tabellaRequest, tablePath, loadOptions, NodeOperationError } = require('./GenericFunctions');

const show = (...operation) => ({ show: { operation } });
const OPS = [
  { name: 'Create', value: 'create', action: 'Create a record', description: 'Add a record to a table' },
  { name: 'Create or Update', value: 'upsert', action: 'Create or update a record', description: 'Update the record whose matching fields equal the values given, or create it' },
  { name: 'Update', value: 'update', action: 'Update a record', description: 'Change fields of a record by its ID' },
  { name: 'Get', value: 'get', action: 'Get a record', description: 'Read one record by its ID' },
  { name: 'Find', value: 'find', action: 'Find records', description: 'List records, with filters, a saved view, search and sorting' },
  { name: 'Delete', value: 'delete', action: 'Delete a record', description: 'Delete a record by its ID' },
  { name: 'Comment', value: 'comment', action: 'Comment on a record', description: 'Add a comment to a record' },
];

class Tabella {
  constructor() {
    this.description = {
      displayName: 'Tabella', name: 'tabella', icon: 'file:tabella.svg', group: ['transform'], version: 1,
      subtitle: '={{$parameter["operation"] + ": " + $parameter["table"]}}',
      description: 'Read and change records in Tabella', defaults: { name: 'Tabella' },
      inputs: ['main'], outputs: ['main'], credentials: [{ name: 'tabellaApi', required: true }],
      properties: [
        { displayName: 'Operation', name: 'operation', type: 'options', noDataExpression: true, options: OPS, default: 'find' },
        { displayName: 'Table Name or ID', name: 'table', type: 'options', typeOptions: { loadOptionsMethod: 'getTables' }, default: '', required: true, description: 'Choose from the list, or specify an ID (workspace.table) using an <a href="https://docs.n8n.io/code/expressions/">expression</a>' },
        { displayName: 'Record ID', name: 'id', type: 'string', default: '', required: true, displayOptions: show('update', 'get', 'delete', 'comment'), description: 'The value of the record’s ID field' },
        { displayName: 'Match On Names or IDs', name: 'match', type: 'multiOptions', typeOptions: { loadOptionsMethod: 'getFields', loadOptionsDependsOn: ['table'] }, default: [], required: true, displayOptions: show('upsert'), description: 'The fields that identify the record, for example Email. Their values come from the fields below. Choose from the list, or specify IDs using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.' },
        { displayName: 'Fields', name: 'fieldsMode', type: 'options', noDataExpression: true, displayOptions: show('create', 'update', 'upsert'), default: 'pairs',
          options: [{ name: 'Set Below', value: 'pairs' }, { name: 'From JSON', value: 'json', description: 'An object of field names and values' }, { name: 'From the Incoming Item', value: 'item', description: 'Every property of the incoming item whose name is a field of the table' }] },
        { displayName: 'Values', name: 'pairs', type: 'fixedCollection', typeOptions: { multipleValues: true }, placeholder: 'Add Field', default: {}, displayOptions: { show: { operation: ['create', 'update', 'upsert'], fieldsMode: ['pairs'] } },
          options: [{ displayName: 'Field', name: 'field', values: [
            { displayName: 'Field Name or ID', name: 'name', type: 'options', typeOptions: { loadOptionsMethod: 'getEditableFields', loadOptionsDependsOn: ['table'] }, default: '', description: 'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>' },
            { displayName: 'Value', name: 'value', type: 'string', default: '', description: 'Dates as YYYY-MM-DD; several choices or people separated by commas; true or false for a checkbox' }] }] },
        { displayName: 'Fields (JSON)', name: 'json', type: 'json', default: '{}', displayOptions: { show: { operation: ['create', 'update', 'upsert'], fieldsMode: ['json'] } }, description: 'For example {"name": "Ada", "stage": "New"}' },
        { displayName: 'Comment', name: 'body', type: 'string', typeOptions: { rows: 3 }, default: '', required: true, displayOptions: show('comment') },
        // ---- Find ----
        { displayName: 'View Name or ID', name: 'view', type: 'options', typeOptions: { loadOptionsMethod: 'getViews', loadOptionsDependsOn: ['table'] }, default: '', displayOptions: show('find'), description: 'Only the records a saved view shows, in its order. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.' },
        { displayName: 'Filters', name: 'filters', type: 'fixedCollection', typeOptions: { multipleValues: true }, placeholder: 'Add Filter', default: {}, displayOptions: show('find'),
          options: [{ displayName: 'Filter', name: 'filter', values: [
            { displayName: 'Field Name or ID', name: 'field', type: 'options', typeOptions: { loadOptionsMethod: 'getFields', loadOptionsDependsOn: ['table'] }, default: '', description: 'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>' },
            { displayName: 'Condition', name: 'op', type: 'options', default: 'is', options: [
              { name: 'Contains', value: 'contains' }, { name: 'Does Not Contain', value: 'not_contains' }, { name: 'Has (Choices, People)', value: 'has' }, { name: 'Is', value: 'is' }, { name: 'Is Empty', value: 'empty' },
              { name: 'Is Less Than / Before', value: 'lt' }, { name: 'Is More Than / After', value: 'gt' }, { name: 'Is Not', value: 'is_not' }, { name: 'Is Not Empty', value: 'not_empty' }] },
            { displayName: 'Value', name: 'value', type: 'string', default: '', displayOptions: { hide: { op: ['empty', 'not_empty'] } } }] }] },
        { displayName: 'Match', name: 'matchMode', type: 'options', default: 'and', displayOptions: show('find'), options: [{ name: 'All Filters', value: 'and' }, { name: 'Any Filter', value: 'or' }] },
        { displayName: 'Return All', name: 'returnAll', type: 'boolean', default: false, displayOptions: show('find'), description: 'Whether to return all results or only up to a given limit' },
        { displayName: 'Limit', name: 'limit', type: 'number', typeOptions: { minValue: 1 }, default: 50, displayOptions: { show: { operation: ['find'], returnAll: [false] } }, description: 'Max number of results to return' },
        { displayName: 'Options', name: 'options', type: 'collection', placeholder: 'Add Option', default: {}, displayOptions: show('find'), options: [
          { displayName: 'Search', name: 'search', type: 'string', default: '', description: 'Words to look for across the table’s text fields' },
          { displayName: 'Sort', name: 'sort', type: 'string', default: '', placeholder: 'year:desc,title', description: 'Field names, each optionally followed by :desc, separated by commas' }] },
      ],
    };
    this.methods = { loadOptions };
  }

  async execute() {
    const items = this.getInputData(), out = [];
    for (let i = 0; i < items.length; i++) {
      try {
        const operation = this.getNodeParameter('operation', i), table = this.getNodeParameter('table', i), path = tablePath(table);
        const fields = async () => {
          const mode = this.getNodeParameter('fieldsMode', i);
          if (mode === 'json') { const raw = this.getNodeParameter('json', i); const v = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw; if (!v || typeof v !== 'object' || Array.isArray(v)) throw new NodeOperationError(this.getNode(), 'Fields (JSON) must be an object of field names and values.', { itemIndex: i }); return v; }
          const known = (await tabellaRequest.call(this, 'GET', `/tables${path}`)).fields;
          if (mode === 'item') { const names = new Set(known.filter(f => f.editable).map(f => f.name)); return Object.fromEntries(Object.entries(items[i].json).filter(([k]) => names.has(k))); }
          const types = Object.fromEntries(known.map(f => [f.name, f.type]));
          return Object.fromEntries((this.getNodeParameter('pairs.field', i, []) || []).filter(p => p.name).map(p => [p.name, shape(types[p.name], p.value)]));
        };
        let result;
        if (operation === 'create') result = await tabellaRequest.call(this, 'POST', `/records${path}`, { body: { fields: await fields() } });
        else if (operation === 'upsert') result = flatten(await tabellaRequest.call(this, 'POST', `/records${path}/upsert`, { body: { match: this.getNodeParameter('match', i), fields: await fields() } }));
        else if (operation === 'update') result = await tabellaRequest.call(this, 'PATCH', `/records${path}/${encodeURIComponent(this.getNodeParameter('id', i))}`, { body: { fields: await fields() } });
        else if (operation === 'get') result = await tabellaRequest.call(this, 'GET', `/records${path}/${encodeURIComponent(this.getNodeParameter('id', i))}`);
        else if (operation === 'delete') result = { ...(await tabellaRequest.call(this, 'DELETE', `/records${path}/${encodeURIComponent(this.getNodeParameter('id', i))}`)), id: this.getNodeParameter('id', i) };
        else if (operation === 'comment') result = { id: (await tabellaRequest.call(this, 'POST', `/records${path}/${encodeURIComponent(this.getNodeParameter('id', i))}/comments`, { body: { body: this.getNodeParameter('body', i) } })).id, record: this.getNodeParameter('id', i), commented: true };
        else if (operation === 'find') {
          const all = this.getNodeParameter('returnAll', i), limit = all ? Infinity : this.getNodeParameter('limit', i), options = this.getNodeParameter('options', i, {});
          const filters = (this.getNodeParameter('filters.filter', i, []) || []).filter(f => f.field).map(f => ({ field: f.field, op: f.op, value: f.value ?? '' }));
          const qs = { match: this.getNodeParameter('matchMode', i), ...(filters.length ? { filters: JSON.stringify(filters) } : {}), ...(this.getNodeParameter('view', i, '') ? { view: this.getNodeParameter('view', i) } : {}),
            ...(options.search ? { search: options.search } : {}), ...(options.sort ? { sort: options.sort } : {}) };
          const found = [];
          for (let offset = 0; offset !== null && found.length < limit;) { // follow next_offset until the table (or the limit) is done
            const page = await tabellaRequest.call(this, 'GET', `/records${path}`, { qs: { ...qs, offset, limit: Math.min(1000, limit - found.length) } });
            found.push(...page.records); offset = page.next_offset;
          }
          result = found.slice(0, limit);
        } else throw new NodeOperationError(this.getNode(), `Unknown operation “${operation}”.`, { itemIndex: i });
        for (const json of [].concat(result)) out.push({ json, pairedItem: { item: i } });
      } catch (error) {
        if (this.continueOnFail()) { out.push({ json: { error: error.message }, pairedItem: { item: i } }); continue; }
        throw error;
      }
    }
    return [out];
  }
}
// What a person types in a "Value" box, as the type the field takes.
function shape(type, value) {
  if (typeof value !== 'string') return value;
  if (type === 'boolean') return /^(true|yes|1|on)$/i.test(value.trim());
  if (type === 'multiple_select' || type === 'people') return value.split(',').map(s => s.trim()).filter(Boolean);
  if (value === '' && type !== 'text' && type !== 'long_text') return null;
  return value;
}
// An upsert answers { action, record }: give the record's fields at the top, with what happened beside them.
const flatten = r => ({ ...r.record, _action: r.action });

module.exports = { Tabella };
