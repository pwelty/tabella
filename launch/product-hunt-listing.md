# Tabella on Product Hunt: listing copy

Copy of the doc https://claude.ai/artifact/VUESFViENmkwbxYVKDF4zB as of 2026-12-08. The doc is the version to edit; this file is a saved copy.

Files in this folder:
- `logo-240.png`: the logo at Product Hunt's 240×240 size
- `gallery/1-title.png` to `gallery/9-access.png`: the nine gallery images at 5:3, numbered in upload order. Images 3, 5, 6 and 7 are 2880×1728; the others are 2540×1520

## Positioning

Lead with what Tabella is, never with what other tools aren't. The listing names no competitor except as an import source, and makes no "X doesn't do this" claims. It rests on four positives, in this order:

1. **Your exit strategy is your Postgres database.** Every table you build is an ordinary PostgreSQL table with readable column names, so nothing is locked in. Permissions are Postgres's own roles, grants and row-level security, so they come with your data.
2. **A small, simple, fun layer on top.** Grid, kanban, gallery, calendar, timeline, Gantt and form views; formulas, lookups and rollups; comments, history with undo and live updates; automations, buttons and AI fields. It is deliberately the simplest implementation that works, not a massive platform or framework that bogs you down: two containers (Tabella and Postgres), plain JavaScript with no build step.
3. **Made for AI agents.** An MCP server with OAuth lets Claude, ChatGPT and others work as the person who connected them, or with access of their own. There's also a REST API with personal keys and n8n nodes.
4. **Made by visually sensitive people.** Seven colour presets or your own colours, Google Fonts for text and headings, text size, compact to roomy spacing, corner shape, and colour rules for records and cells.

**The highlight: data by email, no login.** "Send by email" mails a form's questions to anyone, and their plain reply becomes a record. "Ask by email" mails a record's fields to someone, and their reply fills in or corrects only what they changed. Nobody needs an account. Answers count only from the address it was sent to, only as a reply to that email, and only while its code is live (a day by default). Feature it in the description, the maker comment and the gallery. It needs a mailbox set up in Settings, which the docs explain.

- **Who it's for:** developers, small teams and self-hosters who want a spreadsheet-style database they fully own.
- **Tone:** a maker sharing what was built in 2026 for Paul's own needs, to see if others want it: new, one maintainer, self-hosted only, lightweight on purpose.
- **Don't claim:** user or company counts, a hosted version, dashboards or interfaces, SSO, or an outside security audit.

## Name and tagline

**Name** (limit 40): `Tabella` (7 characters).

**Tagline** (limit 60). Use the first one; the others are fallbacks.

| Tagline | Characters | Why |
| --- | --- | --- |
| `Your data stays in Postgres. The fun lives on top.` | 50 | Recommended. Says points 1 and 2 in one breath, names no one else. |
| `Airtable-style tables on plain Postgres. Nothing locked in.` | 59 | Uses the word people search for as a description, not a comparison. |
| `Plain Postgres underneath, a delightful app on top` | 50 | Softer version of the first. |
| `A friendly, good-looking database on plain Postgres` | 51 | Leans on the visual point. |

## Description

Limit 500 characters; this is 488.

> Tabella is a self-hosted, open-source database with a friendly spreadsheet feel. Every table is an ordinary PostgreSQL table, so your exit strategy is your own database: nothing is locked in. On top sits a small, simple app: grid, kanban, calendar, gallery, Gantt and form views, formulas, automations and AI fields. Email a form or a record to anyone and their plain reply fills it in, no login needed. AI agents connect over MCP, and colours and fonts are yours to tune. Free, AGPL-3.0.

## Launch tags

Product Hunt allows 3. Pick these from its dropdown (the exact wording there may differ slightly):

1. **Open Source**: where self-hosters and developers browse.
2. **No-Code**: where people looking for a spreadsheet-style database look.
3. **Developer Tools**: for the Postgres, API and MCP angle.

If one isn't offered, use **Productivity** instead.

## Links, pricing and the other fields

| Field | What to enter |
| --- | --- |
| Product link | `https://github.com/pwelty/tabella` (only once the repo is public) |
| Extra links | `https://github.com/pwelty/tabella#install` labelled "Install", and `https://github.com/pwelty/tabella/blob/main/docs/FEATURES.md` labelled "Features" |
| Logo (240×240 PNG) | `logo-240.png` in this folder: the green rounded square with the italic white "t" |
| Pricing | Free |
| Open source (under company info) | Yes, with the repo link above |
| Promo code | None |
| Role | I made this |
| Makers | Just you |
| Video / demo | Leave empty unless the short screen recording from the launch plan is ready; there's no public demo by design |
| Shoutouts (optional, 20 to 2,000 characters each) | PostgreSQL: "Tabella exists because Postgres already does the hard parts: roles, grants and row-level security are the whole permission system." Add Claude here too if you want to credit the AI-assisted build. |

## First maker comment

Limit 5,000 characters; this is about 2,700. Post it the moment the launch goes live, then reply to every comment that day.

> Hi Product Hunt! I'm Paul, and I built Tabella this year, 2026, for my own needs, around the things I actually had to get done. I'm sharing it to see whether it's useful to anyone else.
>
> I love working in a spreadsheet-style database, but I wanted my data to be mine in the plainest possible way. So Tabella is built around four ideas:
>
> **1. Your exit strategy is your Postgres database.** Every table you build is an ordinary PostgreSQL table with your own column names. Point psql, a BI tool or your backups at it and it just makes sense, or point Tabella at a Postgres database you already have. Even the permissions are Postgres's own roles, grants and row-level security. Nothing is locked in.
>
> **2. A small, simple, fun layer on top.** Grid, kanban, gallery, calendar, timeline, Gantt and form views. Linked records, formulas, lookups and rollups. Comments, live updates, and history with undo. Automations, buttons, webhooks and AI fields that write with a prompt. And it stays small on purpose: two containers, Tabella and Postgres, with no massive platform or framework to bog you down.
>
> **3. Made for AI agents.** The built-in MCP server signs agents in with OAuth, so Claude, ChatGPT and others work as you, read-only, or with access of their own, and History shows what they did. There's a REST API and n8n nodes too.
>
> **4. Made by visually sensitive people.** Pick a colour preset or your own colours, any Google Font for text and headings, compact to roomy spacing, and corner shape. Colour records and cells by rules. It should look the way you like.
>
> **And the feature I'm proudest of: data by email, no login.** Click "Send by email" on a form and Tabella mails its questions to anyone; their plain email reply becomes a record. Click "Ask by email" on a record and they can fill in or correct it just by replying, and only the lines they changed are updated. They never need an account or a password. Replies only count from the address it was sent to, as a reply to that very email, while its code is live. It's how I collect answers from people who will never open a database.
>
> You can bring a whole base over from Airtable, Baserow or NocoDB, or start from CSV. Install is one Docker command, with a demo workspace to play in.
>
> To be upfront: it's brand new, a first public release with one maintainer, it's self-hosted only, and there are no dashboards or SSO yet. The README lists what's still to come.
>
> It's free and open source under AGPL-3.0, and contributions are welcome, including ones written with AI coding assistants. Much of Tabella was built that way.
>
> If it fits how you work too, I'd love to hear what you'd use it for and what you'd want next. Thanks for looking!

## Gallery and thumbnail

Product Hunt's thumbnail is the logo (above). The gallery needs at least one image at 1270×760; this plan uses 9. All are 5:3 and at least twice that size. Use only the demo pottery studio, never real data.

| # | Image | Caption | Status |
| --- | --- | --- | --- |
| 1 | `gallery/1-title.png` | Your data stays in Postgres. The fun lives on top. | Ready |
| 2 | `gallery/2-grid.png` | A friendly spreadsheet feel, on real PostgreSQL tables. | Ready |
| 3 | `gallery/3-psql.png` | Your exit strategy is your database. Nothing locked in. | Ready |
| 4 | `gallery/4-board.png` | Kanban, gallery, calendar, timeline, Gantt and form views. | Ready |
| 5 | `gallery/5-mcp.png` | Made for AI agents: MCP with OAuth, a REST API and n8n. | Ready |
| 6 | `gallery/6-appearance.png` | Your colours, your fonts, your spacing. | Ready |
| 7 | `gallery/7-email.png` | Email a form or a record to anyone. Their reply fills it in. No login. | Ready |
| 8 | `gallery/8-record.png` | Linked records, comments and full history with undo. | Ready |
| 9 | `gallery/9-access.png` | Groups and row rules, enforced by Postgres itself. | Ready |

Images 2 to 7 follow the four points and the email highlight, since people decide in the first few images.

## Before you launch

The listing points at the public repo, so it can only be scheduled once that repo is live. Launches go live at midnight Pacific and run the whole day; you can schedule up to 30 days ahead, and "Create draft" saves everything without sending it for review.

- [x] `pwelty/tabella` is public, and the README's install link and screenshots work from it
- [x] A tagged release with the ready-made image exists, so the install instructions match
- [x] Gallery images 1, 3, 5, 6 and 7 are captured from the demo workspace
- [ ] Your Product Hunt account is a personal one and can post (new accounts sometimes need a few days)
- [ ] Pick a launch day: Tuesday to Thursday draws the most traffic and the most competition; a weekend is quieter and easier to place on
- [ ] Keep the day free to answer comments

## Sources

- [Product Hunt: build your product page](https://help.producthunt.com/en/articles/17834537-4-build-your-product-page) (field limits and image sizes)
- [Product Hunt: how to post a product](https://help.producthunt.com/posting/how-to-post-a-product)
- The Tabella README, CONTRIBUTING.md and CHANGELOG.md as of commit d9c4b8b
