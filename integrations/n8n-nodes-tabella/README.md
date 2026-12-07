# n8n-nodes-tabella

Two n8n nodes for [Tabella](../../README.md):

- **Tabella Trigger** starts a workflow when a record in a table is created, updated or deleted. Activating the
  workflow makes a webhook subscription in Tabella for you (My account → Webhooks shows it); deactivating removes
  it. Every call is checked against the subscription's signing secret. Options: run only when chosen fields change,
  skip changes made through the API (so a workflow can't trigger itself), return just the record.
- **Tabella** acts on records: Create, Create or Update (by matching fields), Update, Get, Find (filters, a saved
  view, search, sorting, all pages), Delete and Comment.

Both use one credential, **Tabella API**: the address n8n reaches Tabella at, and an API key from My account → API
keys. Everything runs as that key's owner, so the nodes see and change exactly what that person may.

## Install on your own n8n

The package is plain JavaScript with no build step and is not published to npm.

**n8n in Docker** (the usual case). Put this folder on the n8n host, mount it into the container and point n8n at it:

```yaml
services:
  n8n:
    environment:
      - N8N_CUSTOM_EXTENSIONS=/home/node/custom
    volumes:
      - /srv/n8n/custom/n8n-nodes-tabella:/home/node/custom/n8n-nodes-tabella:ro
```

Restart n8n. "Tabella" and "Tabella Trigger" then appear in the node list.

**n8n installed with npm.** Copy the folder to `~/.n8n/custom/n8n-nodes-tabella` and restart n8n.

Then add a *Tabella API* credential. If n8n and Tabella share a Docker network, the address is Tabella's name on
that network (for example `http://tabella:4318`), and Tabella must list that host in `ALLOWED_HOSTS`. Tabella calls
the trigger at n8n's webhook address, so n8n's `WEBHOOK_URL` must be an address Tabella can reach.

## Checked against

n8n 2.48.8 loads both nodes and the credential from a mounted folder. The nodes' behaviour is covered by
`tests/n8n.mjs` in the Tabella repository, which calls each node the way n8n does against a real Tabella.
