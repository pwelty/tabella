# Tabella REST API (v1)

For scripts and other apps (AI agents connect over MCP instead: [CONNECT-AGENTS.md](CONNECT-AGENTS.md)). Every request carries a personal API key and acts as the person who made it: it sees and changes exactly what they can in the app, because PostgreSQL checks every request against their own database role. Field limits, row rules and read-only access apply in the same way.

## Keys

Make a key in **My account → API keys**. It is shown once; Tabella keeps only a hash of it. Choose:

- **Read only**: every request runs in a read-only PostgreSQL transaction, so writes are refused even where you could edit in the app.
- **Read & write**: the same rights you have in the app.
- **Expires**: never, or after 30, 90 or 365 days.

Send it in the `Authorization` header:

```sh
curl -H "Authorization: Bearer tab_…" https://tabella.example.org/api/v1/tables
```

A key can make at most 600 requests a minute. Deleting a key, disabling the account, or the key expiring stops it at once. Changes made with a key show in History as coming through the API, by its owner.

## Tables

`GET /api/v1/tables` lists the tables you can read: `table` (`workspace.table`), `workspace`, `label`, number of `fields`, and `can_add`, `can_edit`, `can_delete`.

`GET /api/v1/tables/{workspace}/{table}` describes one table: `id_field`, `read_only`, and its `fields` with `name`, `label`, `type`, `editable`, `required`, plus `options` for choices, `links_to` for linked records and `formula` for formulas.

## Records

Records are JSON objects keyed by field **name** (not label). Linked records come as lists of `{id, label}`; attachments as lists of file descriptions. Numbers that need exact precision (currency, numeric) come as strings.

`GET /api/v1/records/{workspace}/{table}` lists records. Query parameters:

| Parameter | Meaning |
| --- | --- |
| `search` | Free text across text-like fields |
| `filters` | JSON list: `[{"field":"status","op":"is","value":"Sold"}]`. Operators by type: `contains`, `not_contains`, `is`, `is_not`, `gt`, `lt`, `has`, `has_not` (multiple choice), `empty`, `not_empty`, `duplicate` (the value appears in another record; no `value`). An item can also be a group with its own and/or, one level deep: `{"match":"or","filters":[…]}` |
| `match` | `and` (default) or `or` between filters |
| `sort` | `field:asc` or `field:desc`, comma-separated, up to five |
| `limit` | 1 to 1000, default 100 |
| `offset` | Where to start; use `next_offset` from the previous page |

The response is `{records, next_offset}`; `next_offset` is `null` on the last page. The first page (no offset) also carries `total` (records in the table you can see) and `matching` (records that match the search and filters).

`GET /api/v1/records/{workspace}/{table}/{id}` returns one record.

`POST /api/v1/records/{workspace}/{table}` with `{"fields": {...}}` adds a record and returns it (201).

`PATCH /api/v1/records/{workspace}/{table}/{id}` with `{"fields": {...}}` changes the given fields and returns the record.

`DELETE /api/v1/records/{workspace}/{table}/{id}` deletes the record and its links.

Values are checked the same way as in the app: dates as `YYYY-MM-DD`, multiple choice as lists of labels, checkboxes as `true`/`false`.

## Create or update (upsert)

`POST /api/v1/records/{workspace}/{table}/upsert` with `{"match": ["email"], "fields": {"email": "ada@example.org", "name": "Ada"}}`.
The record whose `match` fields equal the ones sent is updated; if there is none, one is created. The answer is
`{"action": "created" | "updated" | "unchanged", "record": {...}}`. If more than one record matches, nothing is
changed and the answer is 409, so a sync never picks the wrong one.

## Many changes at once

`POST /api/v1/records/{workspace}/{table}/batch` takes any of:

```json
{ "create": [{"fields": {...}}], "update": [{"id": 12, "fields": {...}}],
  "upsert": {"match": ["email"], "records": [{"fields": {...}}]}, "delete": [3, 4] }
```

Up to 500 changes. They run in one transaction: if any one fails, none is saved, and the error says which
(`update #2: ...`). The answer lists what was `created`, `updated`, `upserted` and `deleted`.

## Views

`GET /api/v1/views/{workspace}/{table}` lists a table's saved views. `POST` there with
`{"name": "Recent", "type": "grid", "config": {"filters": [...], "sort": [{"column": "year", "dir": "desc"}]}}`
makes one; `PATCH /api/v1/views/{id}` and `DELETE /api/v1/views/{id}` change and remove it.

`GET /api/v1/records/{workspace}/{table}?view={id}` returns the records that view shows, in its order. Your own
`filters`, `search`, `sort` and paging narrow it further.

## Links, comments, attachments

- `POST` / `DELETE /api/v1/records/{workspace}/{table}/{id}/links` with `{"link": "<link field name>", "target": <id>}` adds or removes a link.
- `GET /api/v1/records/{workspace}/{table}/{id}/comments` lists comments; `POST` there with `{"body": "…"}` adds one
  (`"mentions": ["<person id>"]` to notify people; ids from `GET /api/v1/people/{workspace}/{table}`).
- `POST /api/v1/records/{workspace}/{table}/{id}/files/{field}` uploads files (multipart, part name `file`, 25 MB each);
  `DELETE` there with `{"name": "<stored name>"}` takes one off the record. `GET /api/v1/files/original/{name}`
  downloads one (`small` and `card_cover` give the smaller copies of pictures).
- `PUT` / `DELETE /api/v1/records/{workspace}/{table}/{id}/follow` follows or unfollows a record;
  `GET /api/v1/notifications` reads your bell.

## Structure

For administrators, and for a workspace's builders in their workspace:

- `POST /api/v1/workspaces/{workspace}/tables` with `{"label": "People"}` makes a table.
- `POST /api/v1/tables/{workspace}/{table}/fields` with `{"label": "Stage", "type": "single_select", "options": ["New", "Won"]}`
  adds a field (`GET /api/v1/field-types` lists the types; a link takes `"target": "workspace.table"`, a formula `"formula": "{Price} * 2"`).
- `PATCH /api/v1/tables/{workspace}/{table}/fields/{field}` renames (`label`), changes `type` or `options`; `DELETE` removes it.
- `PATCH` / `DELETE /api/v1/tables/{workspace}/{table}` renames or deletes a table (deleting needs `{"confirm": "<its name>"}`).

## Webhooks

A webhook tells an address of yours whenever a record in one table is created, updated or deleted. It sends only
the fields and records you can see.

- `POST /api/v1/webhooks` with `{"table": "workspace.table", "events": ["created", "updated", "deleted"], "url": "https://…"}`.
  The answer includes its `secret`, this once.
- `GET /api/v1/webhooks` lists yours with the last delivery's status; `PATCH /api/v1/webhooks/{id}` changes
  `enabled`, `events` or `url`; `DELETE` removes it; `POST /api/v1/webhooks/{id}/test` sends a `ping` now.

Each delivery is a POST with JSON:

```json
{ "webhook": {"id": 3},
  "event": {"type": "updated", "table": "gallery.paintings", "id": "10", "changed": ["status"],
            "at": "2026-11-23 15:21:25-05", "by": "ada@example.org", "source": "app"},
  "record": { ...the record as it is now... },
  "previous": {"status": "Available"} }
```

`source` says where the change came from: `app`, `api`, `agent`, `automation`, `form`, `import` or `sql`.
The header `X-Tabella-Signature` is `sha256=` followed by the HMAC-SHA256 of the exact body with the webhook's
secret; `X-Tabella-Event` repeats the event type. Answer with any 2xx. Anything else is retried five times with
growing pauses; after twenty deliveries in a row have failed for good, the webhook is switched off. A record that
is deleted before its "created" delivery goes out is not announced.

`POST /api/v1/records/{workspace}/{table}/{id}/buttons/{field}` presses a button field on a record: the answer is
`{"open": "<link>"}`, `{"started": "<automation>"}` or `{"sent": 200}`.

`GET /api/v1/me` says whose key this is and whether it is read-only.

## Errors

Errors are JSON `{"error": "plain words"}` with the HTTP status: 400 (badly formed request), 401 (missing, wrong, expired or deleted key), 403 (your role may not do that, or the key is read-only), 404 (no such table or record that you can see), 409 (conflict), 422 (PostgreSQL refused the value), 429 (too many requests).

## Example

```sh
KEY=tab_…
BASE=https://tabella.example.org/api/v1
curl -s -H "Authorization: Bearer $KEY" "$BASE/records/gallery/paintings?filters=%5B%7B%22field%22%3A%22status%22%2C%22op%22%3A%22is%22%2C%22value%22%3A%22Available%22%7D%5D&sort=title:asc"
curl -s -X PATCH -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{"fields":{"status":"Sold"}}' "$BASE/records/gallery/paintings/10"
```
