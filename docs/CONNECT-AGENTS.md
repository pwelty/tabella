# Connecting an AI agent or a script

Tabella has two doors for software, and they lead to the same place: your data, with exactly the rights you have in
the app, because PostgreSQL checks every request against your own database role.

| | **MCP, with OAuth sign-in** | **REST API, with a key** |
| --- | --- | --- |
| For | AI agents: Claude Code, Claude, ChatGPT, Hermes Agent, any MCP client | Scripts, n8n, other apps |
| Address | `https://<your-tabella>/mcp` | `https://<your-tabella>/api/v1/…` |
| How it gets in | The agent opens a browser page; you sign in and approve it once | You make a key in **My account → API keys** and paste it into the tool |
| Shown in History as | the agent's name, for you (source `mcp`) | you, through the API |
| Stop it | **My account → Connected agents → Disconnect** | **My account → API keys → Delete** |

The MCP endpoint takes OAuth tokens only, not API keys. That way every agent is approved by a person on a page they
can see, and each one is named in History.

## Before you start: can the agent reach Tabella?

The agent's computer must be able to open your Tabella address.

- **Tabella on a public HTTPS address:** anything can reach it.
- **Tabella on a private network or a tailnet:** an agent running on a machine on that network can reach it (Claude
  Code, Hermes Agent or a script on your laptop or server). A connector added in a hosted app, such as ChatGPT or a
  Claude app connector, may call from the provider's own servers instead, which can't see your private network. For
  those, Tabella needs a public address (see [DEPLOY.md](DEPLOY.md), “Reaching it from other machines”).
- `BETTER_AUTH_URL` must be the address the agent uses, and that host must be in `ALLOWED_HOSTS`. If not, sign-in
  links point to the wrong place or requests get “Host not allowed”.

## What the agent may do: you choose when you approve it

The approval page offers three choices:

- **What you can do:** the agent can read and change what you can.
- **Only read:** the agent gets only the reading tools, whatever you yourself may do.
- **Access of its own:** the agent gets a database role of its own, in only the groups you pick from yours. It can never
  have more than you, and History names it separately. Useful for an agent that should see one or two tables only.

You can change your mind at any time: disconnect it in **My account → Connected agents** (its token stops working at once) and connect
it again with a different choice.

## Claude Code

```sh
claude mcp add --transport http tabella https://tabella.example.org/mcp
```

Then type `/mcp` in Claude Code, pick `tabella` and sign in. A browser page opens; approve it there.

## Hermes Agent

In `~/.hermes/config.yaml`:

```yaml
mcp_servers:
  tabella:
    url: https://tabella.example.org/mcp
    auth: oauth
```

Hermes finds Tabella's sign-in pages by itself (from `/.well-known/oauth-protected-resource`) and opens a browser the
first time it connects; approve it there. Reload its MCP servers afterwards (`/reload-mcp`). Hermes keeps the token
in its own folder, not in the config. Check your Hermes version's documentation for the exact commands.

## Claude and ChatGPT apps

Add a custom connector with the address `https://tabella.example.org/mcp`, then follow the sign-in it opens. If the
app says it can't connect and your Tabella is on a private network, that is the reachability limit above.

## Any other MCP client

Point it at `https://<your-tabella>/mcp` (Streamable HTTP, POST). A client that supports MCP's OAuth flow discovers
everything else: the protected-resource document, the authorization server, dynamic client registration and PKCE.
A client without OAuth support can't use the MCP endpoint; use the REST API with a key instead.

## Scripts and n8n: an API key

1. **My account → API keys → Make a key.** Choose **Read only** unless the script must write, and an expiry.
2. Copy the key (`tab_…`). It is shown once; Tabella keeps only a hash.
3. Send it as a header:

```sh
curl -H "Authorization: Bearer tab_…" https://tabella.example.org/api/v1/tables
```

Everything the API can do is in [API.md](API.md); the n8n node is in [N8N.md](N8N.md).

## What the agent can do once connected

Four MCP tools, each with an action: find and read records (filters, views, paging, links), write (create, update,
upsert, and an all-or-nothing list of changes), comments (written as you), and, for administrators and builders only,
tables and fields. An agent approved as read only sees only the reading tools.

## When something goes wrong

- **401 on `/mcp`:** the agent has no token, or it was disconnected. Connect it again.
- **403 “Host not allowed”:** the address the agent uses isn't in `ALLOWED_HOSTS`.
- **The approval page says the link expired:** start connecting again from the agent; approval links are short-lived.
- **The agent can't see a table:** it sees what you (or the groups you gave it) can. Check access in Groups & access.
- **Writes are refused:** the agent was approved as read only, or the key is read only.
