# Roadmap

Roughly in order. Each item ships with tests and updated docs.

- **Agents are people too, the rest:** change an agent's groups later on My account (today: reconnect it), and let
  administrators see every agent with its own access in Users, beside the people.
- **The same doors for everyone:** the REST API (personal API keys already exist) and MCP offer the same actions with
  the same names (`schema`, `records`, `write`, `build`), and a `tabella` command-line tool speaks them too, signed in
  with a personal key, for people and scripts alike.
- **Check the agent tools on a small model:** a scripted run of a weak model (Haiku) through common tasks over MCP,
  to catch schemas it misreads.

Later: publishing `n8n-nodes-tabella` to npm (a public step, not yet decided); 
a hosted option (one database per customer).

Not planned: interfaces and dashboards; offline use on a phone.
