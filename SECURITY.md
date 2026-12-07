# Security policy

Tabella holds people's data and decides who may see it, so security reports are welcome and taken seriously.

## Reporting a problem

Please report vulnerabilities privately, through the repository's **Security → Report a vulnerability** form, not in a
public issue or pull request. Include what you found, how to reproduce it, and what an attacker could do with it.

You'll get an acknowledgement within a few days. Once a fix is ready we'll agree a disclosure date with you and credit
you in the release notes, unless you'd rather not be named.

## What's in scope

- Getting past access control: reading or changing records, fields or rows that a person's groups don't allow,
  through the app, the REST API, MCP, automations or public forms.
- Signing in as someone else, getting around two-step sign-in, or keeping access after an account is disabled, a key is
  deleted or an agent is disconnected.
- Cross-site request forgery, cross-site scripting, or injection (SQL or otherwise).
- Reading files or settings the server shouldn't serve.

## How Tabella is built to resist these

- Every request runs in one PostgreSQL transaction as the signed-in person's own role, so the database enforces table
  and column privileges and row-level security; the server's own login role holds no data rights.
- Writes from the browser must be same-origin; the REST API takes keys only in the `Authorization` header; pages send a
  strict Content-Security-Policy.
- API keys and backup codes are stored only as hashes; import tokens are either used once and forgotten, or saved encrypted (AES-256-GCM, key derived from the
  installation secret) and never sent back to the browser.
- Public form links are off by default, and each one can only add records, never read them.

`docs/DEPLOY.md` has the deployment notes (proxy headers, allowed hosts, backups) that matter when running it on the
internet.

## Supported versions

Security fixes go into the latest release. Run the latest version; `git pull && ./install.sh` upgrades a Docker install.
