# Tabella with n8n

Tabella keeps its own automations small on purpose. Anything with branches, loops, other services or long waits
belongs in a workflow tool, and Tabella is built to sit beside one. This page uses n8n; the same calls work from
any tool that can send and receive HTTP.

If n8n runs next to Tabella (another container on the same host or network), use the address n8n sees Tabella at,
for example `http://tabella:4318`, and give Tabella n8n's address the same way. Private addresses are allowed
unless `OUTBOUND_BLOCK_PRIVATE=1` is set.

## The n8n nodes

`integrations/n8n-nodes-tabella` holds two nodes for n8n: **Tabella Trigger** (a record is created, updated or
deleted) and **Tabella** (create, create or update, update, get, find, delete, comment). They do everything below
without HTTP Request nodes; its README says how to install the folder on your own n8n. The rest of this page is what
the nodes do underneath, and what to use when there is no node for it.

## 1. Tabella tells n8n (a trigger)

**Every change in a table.** In n8n add a *Webhook* node (POST) and copy its production URL. In Tabella open
My account → Webhooks, pick the table and the kinds of change, and paste the URL. Keep the secret it shows.
n8n receives the record, the fields that changed, their previous values, who did it and where the change came from.
The webhook sends only what you can see in Tabella.

**Only when something specific happens.** Use an automation instead (Admin → Automations → New): *when a record
starts to match conditions* (say Status is Sold), *then call a webhook*. It fires once, at the moment the record
first matches, so n8n doesn't have to filter.

**When a person asks.** Give the automation the trigger *someone presses a button on a record*. The button appears
in the record panel; pressing it sends that record to n8n, with who pressed it.

**Checking the signature** (optional, in an n8n Code node after the Webhook node, with "Raw body" switched on):

```js
const crypto = require('crypto');
const expected = 'sha256=' + crypto.createHmac('sha256', $env.TABELLA_WEBHOOK_SECRET).update($binary.data ? Buffer.from($binary.data.data, 'base64') : JSON.stringify($json.body)).digest('hex');
if ($json.headers['x-tabella-signature'] !== expected) throw new Error('Not from Tabella');
return $input.all();
```

## 2. n8n changes Tabella (an action)

Make an API key in My account (read & write) and, in n8n, a *Header Auth* credential: name `Authorization`, value
`Bearer tab_…`. Then use *HTTP Request* nodes. The whole API is in [API.md](API.md); the calls a workflow needs most:

| To | Call |
| --- | --- |
| Find records | `GET /api/v1/records/{workspace}/{table}?filters=[{"field":"status","op":"is","value":"Sold"}]` |
| The records of a saved view | `GET /api/v1/records/{workspace}/{table}?view={id}` |
| Create or update by a key field | `POST /api/v1/records/{workspace}/{table}/upsert` with `{"match":["email"],"fields":{…}}` |
| Many at once, all or nothing | `POST /api/v1/records/{workspace}/{table}/batch` |
| Add a comment | `POST /api/v1/records/{workspace}/{table}/{id}/comments` with `{"body":"…"}` |
| Attach a file | `POST /api/v1/records/{workspace}/{table}/{id}/files/{field}` (multipart, part `file`) |

Lists come in pages: follow `next_offset` until it is `null` (n8n's pagination option "update a parameter in each
request" with `offset`).

**Start a Tabella automation from n8n.** Give an automation the trigger *a webhook is received*; Tabella shows its
address (`/hooks/…`). POST JSON to it from n8n and the automation's steps can use `{payload.name}`. Useful when the
change should be made with the automation's access and show in its run history rather than under a person's key.

## 3. Loops to avoid

A workflow that reacts to a change and writes back to the same record will trigger itself. Either subscribe to
`created` only, use an automation with *starts to match* (it fires once), or have the workflow ignore events whose
`event.source` is `api`.
