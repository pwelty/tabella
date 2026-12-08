# Contributing to Tabella

Thanks for helping. Comments, questions, bug reports and feature requests are as welcome as code, and need nothing
but an issue. Your agent, bot or model is welcome to file them for you; we're not precious about who does the typing. Tabella is a spreadsheet-style database on plain PostgreSQL: every table is a real table, every
person has a real database role, and PostgreSQL decides what anyone can see or change. Contributions that keep it that
way are the ones most likely to land.

## Before you start

- Read `README.md` for running it locally, and `docs/ARCHITECTURE.md`, `docs/PERMISSIONS.md` and `docs/API.md` for how
  it fits together.
- For anything bigger than a fix, open an issue first and describe the problem from the point of view of someone using
  Tabella. A short conversation saves a long review.
- Security problems go through `SECURITY.md`, not public issues.
- Everyone here follows `CODE_OF_CONDUCT.md`.

## The house rules

- **PostgreSQL decides.** Access is GRANTs, column privileges and row-level security on the person's own role, never a
  check written only in JavaScript. If a feature needs a new kind of access, it needs a database mechanism.
- **Real data stays real.** Structure built in Tabella is ordinary PostgreSQL that `psql` and other tools understand.
  Display settings (labels, colours, widths, views) live in the `tabella` schema, never in the data.
- **Plain words.** Error messages and labels are written for the person using the app, and say what happened and what
  to do next.
- **Small dependencies, pinned.** Add a dependency only when it earns its place; pin an exact version at least two weeks
  old.
- **Tests with the change.** `npm test` runs every suite against a throwaway `tabella_test` database and must stay
  green. New behaviour gets a check in the suite that covers it (or a new suite in `tests/`), driven through the browser
  or the API the way a person or a script would.
- **One suite at a time** while you work: `node --env-file=.env tests/forms.mjs` runs just the forms checks (each file in
  `tests/` is one suite, and every one resets `tabella_test` first). Run `npm test` before you open the pull request.

## AI-assisted contributions are welcome

Much of Tabella was written with an AI coding assistant, and contributions made the same way are welcome on the same
terms as any other:

- A person stands behind every pull request: you, not your agent, sign the CLA and answer for the change.
- You are the author. Read and understand every line you submit, and be ready to explain and change it in review.
- Run the tests yourself and say in the pull request what you checked by hand.
- Say in the pull request that an assistant helped (a line such as "Written with help from Claude" is enough). It
  changes nothing about review; it helps reviewers know where to look harder.
- Don't submit code or text copied from sources whose licence doesn't allow it, whatever produced it.

## Pull requests

- One change per pull request, with a description of what a person using Tabella will notice.
- Keep commits focused; the message says what changed and why.
- Update the docs your change makes untrue (`README.md`, `docs/`), and add a line under “Unreleased” in
  `CHANGELOG.md` saying what a person using Tabella will notice.

## Licence

Tabella is licensed under the GNU Affero General Public License, version 3 or later (see `LICENSE`), and there are no
plans for a paid version.

Issues, comments and ideas need no agreement. Before your first pull request is merged, you sign the contributor licence agreement in `CLA.md`, once: a bot comments
on the pull request with the sentence to post. You keep the copyright in your work. The agreement lets the maintainer
also license contributions under other terms, so Tabella's licensing options stay open, and it includes the usual
promises that the work is yours to give.
