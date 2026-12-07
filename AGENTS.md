# Tabella: instructions for coding agents

Make PostgreSQL pleasant to use: an Airtable-like interface on conventional plumbing. Don't build another database, a
permissions language of our own, or a framework the project doesn't need.

If `LOCAL.md` exists (git-ignored), read it first: it holds the facts about this machine, its running instance and its
data that don't belong in the repository.

## House rules

- **PostgreSQL decides.** Every request runs in one transaction as the person's own role (`SET LOCAL ROLE`). Access is
  GRANTs, column privileges and row-level security, never a check that exists only in JavaScript.
- **Real data stays real.** What Tabella builds is ordinary PostgreSQL. Display settings live in schema `tabella`,
  accounts in `tabella_auth`, the job queue in `tabella_jobs`.
- **Identifiers come from the catalog and are quoted; values are parameters**, cast by PostgreSQL to the column's type.
- **Honest controls.** A button does what it says or isn't there. Errors are plain words for the person using the app.
- **Small, pinned dependencies** (exact versions, at least two weeks old). No CDN; assets are served locally.
- **Tests with every change.** `npm test` runs every suite on a throwaway `tabella_test` database and must stay green.
  New behaviour gets checks driven through the browser or the API, with PostgreSQL read back directly.
- Never commit `.env`, `.runtime/`, `storage/`, `deploy/tabella.env`, `LOCAL.md`, credentials or `node_modules/`.

## Commands

```sh
npm start            # the server, http://127.0.0.1:4318
npm test             # every suite
npm run migrate      # Tabella's own schemas (the server also does this at start-up)
npm run users        # accounts from a shell: add | password | disable | enable | list
```

`docs/ARCHITECTURE.md` maps the code. Keep `docs/FEATURES.md` and `tests/README.md` true when behaviour changes. Contributors: see `CONTRIBUTING.md`.
