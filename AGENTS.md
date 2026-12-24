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

## Where things are

- **The product:** `README.md` (what it is, install, develop), `docs/FEATURES.md` (what exists and what doesn't),
  `docs/ROADMAP.md` (what's next, in order), `CHANGELOG.md` (what each version changed).
- **The code:** `docs/ARCHITECTURE.md`, request by request. Permissions: `docs/PERMISSIONS.md`. Security review and
  what is still open: `docs/SECURITY-REVIEW.md`.
- **Doors for software:** `docs/API.md` (REST, keys), `docs/CONNECT-AGENTS.md` (MCP with OAuth, and which to use),
  `docs/N8N.md`.
- **Running it:** `compose.yaml` and `install.sh` are the whole supported deployment. `docs/DEPLOY.md` has neutral
  tips and, under "How I run it", the maintainer's own setup; its files are in `deploy/examples/`, off by default.
  A deployer's own additions go in `compose.override.yaml` and `deploy/local/` (git-ignored).
- **Monitoring:** `/health` (public) and `/metrics` (token); `docs/MONITORING.md` explains every number.

## How work ships

- One maintainer, one branch: commit and push to `main` after every piece of work. No pull requests unless asked.
  Outside contributions come as pull requests and need the CLA (`CLA.md`, checked by `.github/workflows/cla.yml`).
- GitHub Actions run every test suite on each push (`app-tests.yml`). Only a commit whose tests passed gets an image
  (`image.yml`): `ghcr.io/pwelty/tabella:edge` for `main`, and `:X.Y.Z`, `:X.Y`, `:stable`, `:latest` for a tag.
- **A release:** write what changed under "Unreleased" in `CHANGELOG.md`, with a `### Upgrading` note (say "No special
  action" when that's true), commit, then `npm run release -- patch|minor|major` (runs every suite locally, dates the
  notes, bumps `package.json`, commits and tags) and `git push --follow-tags`. Then publish the GitHub Release with the
  same notes: `gh release create vX.Y.Z --verify-tag --notes-file <that section>`.
- When the maintainer asks how to do something, answer, and also write the answer into the docs for other people.
- Answer and document in plain words: the maintainer judges the screens and doesn't read code.
