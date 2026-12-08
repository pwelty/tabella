# Roadmap

What I plan to build next, roughly in order. Each item ships with tests and updated docs, and
[CHANGELOG.md](../CHANGELOG.md) says when it lands. Ideas and requests are welcome as
[issues](https://github.com/pwelty/tabella/issues): what you'd like it to do, and why.

Already there, and worth knowing about: **collecting data by email with no login.** "Send by email" mails a form to
anyone and each reply becomes a record; "Ask by email" mails a record to someone to fill in or correct. See
[FEATURES.md](FEATURES.md#sharing-api-and-agents).

## Next

- **A web-form link in the same emails:** Send by email and Ask by email also carry a personal, expiring link to a
  web form, for people outside your network who'd rather click than reply. Only the form pages would be reachable from
  the internet, never the rest of Tabella.

- **Agents, the rest:** change an agent's groups later on My account (today you reconnect it), and let administrators
  see every agent with its own access in Users, beside the people.
- **The same doors for everyone:** the REST API and MCP offer the same actions with the same names (`schema`,
  `records`, `write`, `build`), and a `tabella` command-line tool speaks them too, signed in with a personal key, for
  people and scripts alike.
- **Agent tools that small models get right:** a scripted run of a small, fast model through common tasks over MCP,
  to catch tool descriptions it misreads.

## Later

- The n8n node published on npm, so it installs from n8n's community nodes screen.
- A hosted option, with one database per customer.

## Not planned

- Interfaces and dashboards built inside Tabella. Your data is plain PostgreSQL, so any BI or dashboard tool can read
  it directly, under the same permissions.
- Offline use on a phone.

What exists today, and the smaller gaps, are in [FEATURES.md](FEATURES.md).
