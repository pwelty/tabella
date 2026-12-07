// SPDX-License-Identifier: AGPL-3.0-or-later
// Pages around accounts: the public card pages (sign in, sign up, forgot/reset password, first-run setup) and the
// signed-in account and admin screens. Behaviour lives in public/account.js (no inline scripts under the CSP).
import { viaWords, actorName } from './src/who.mjs';
import { esc } from './views.mjs';
import { THEMES, fontLinks } from './src/themes.mjs';
// The sign-in and other card pages have no person yet: they use the default fonts, when Google Fonts are allowed.
let cardFontCss = null;
export const setCardFonts = url => { cardFontCss = url; };
import { PREFERENCES } from './src/settings.mjs';
import { versionLabel } from './src/version.mjs';

const head = (title, look, fontCss = cardFontCss) => `<!doctype html><html lang="en"${look || ''}><head>${fontLinks(fontCss)}<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Tabella</title><link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="manifest" href="/assets/manifest.webmanifest"><link rel="apple-touch-icon" href="/assets/apple-touch-icon.png"><meta name="theme-color" content="#315b47"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Tabella"><link rel="stylesheet" href="/assets/style.css"><script src="/assets/account.js" defer></script></head>`;

function card(title, body) {
  return `${head(title)}<body class="login-body"><main class="login-card"><a class="brand" href="/"><span class="brand-mark">t</span>tabella</a>${body}</main><div id="toast" class="toast" role="status" hidden></div></body></html>`;
}
const field = (label, name, type = 'text', extra = '') => `<label>${esc(label)}<input type="${type}" name="${name}" ${extra}></label>`;
const notice = '<div class="form-notice error" id="form-error" role="alert" hidden></div>';

export function loginPage({ signup, mailer }) {
  return card('Sign in', `<h1>Welcome back<span class="heading-dot">.</span></h1><p>Sign in to your workspace.</p>
<form id="login-form" data-action="sign-in">${field('Email', 'email', 'email', 'autocomplete="username" required autofocus')}${field('Password', 'password', 'password', 'autocomplete="current-password" required minlength="10"')}
${notice}<button type="submit" class="primary">Sign in <span>↗</span></button></form>
<form id="code-form" data-action="two-factor" hidden><p>Enter the six-digit code from your authenticator app.</p>${field('Code', 'code', 'text', 'inputmode="numeric" autocomplete="one-time-code" maxlength="12" pattern="[0-9A-Za-z-]+" required')}
<label class="check"><input type="checkbox" name="backup"> This is a backup code</label>
<div class="form-notice error" id="code-error" role="alert" hidden></div><button type="submit" class="primary">Continue <span>↗</span></button></form>
<p class="login-note"><a href="/forgot">Forgot your password?</a>${signup ? ' · <a href="/signup">Create an account</a>' : '<br>No account? Ask an administrator to invite you.'}</p>`);
}
export function signupPage() {
  return card('Create account', `<h1>Create your account<span class="heading-dot">.</span></h1><p>You can sign in straight after.</p>
<form data-action="sign-up">${field('Name', 'name', 'text', 'autocomplete="name" required autofocus maxlength="80"')}${field('Email', 'email', 'email', 'autocomplete="username" required')}${field('Password (10+ characters)', 'password', 'password', 'autocomplete="new-password" required minlength="10"')}
${notice}<button type="submit" class="primary">Create account <span>↗</span></button></form><p class="login-note"><a href="/login">Back to sign in</a></p>`);
}
export function forgotPage({ mailer }) {
  return card('Forgot password', mailer
    ? `<h1>Reset your password<span class="heading-dot">.</span></h1><p>We’ll email you a link to choose a new one.</p>
<form data-action="forgot">${field('Email', 'email', 'email', 'autocomplete="username" required autofocus')}${notice}<div class="form-notice success" id="form-done" hidden>If that address has an account, a link is on its way. It works for 7 days.</div><button type="submit" class="primary">Send link <span>↗</span></button></form><p class="login-note"><a href="/login">Back to sign in</a></p>`
    : `<h1>Reset your password<span class="heading-dot">.</span></h1><p>This Tabella doesn’t send email yet. Ask an administrator: they can make you a reset link from the Users screen.</p><p class="login-note"><a href="/login">Back to sign in</a></p>`);
}
export function resetPage({ token, invite, error }) {
  if (error || !token) return card('Link expired', `<h1>That link doesn’t work<span class="heading-dot">.</span></h1><p>It may have expired or already been used. Ask for a new one.</p><p class="login-note"><a href="/login">Back to sign in</a></p>`);
  return card(invite ? 'Welcome' : 'New password', `<h1>${invite ? 'Welcome to Tabella' : 'Choose a new password'}<span class="heading-dot">.</span></h1><p>${invite ? 'Choose a password to finish setting up your account.' : 'You’ll be signed out everywhere else.'}</p>
<form data-action="reset" data-token="${esc(token)}">${field('New password (10+ characters)', 'password', 'password', 'autocomplete="new-password" required minlength="10" autofocus')}${field('Same again', 'confirm', 'password', 'autocomplete="new-password" required minlength="10"')}
${notice}<button type="submit" class="primary">Save password <span>↗</span></button></form>`);
}
export function setupPage({ token, schemas }) {
  return card('Set up', `<h1>Set up Tabella<span class="heading-dot">.</span></h1><p>Create the first administrator. You can invite everyone else afterwards.</p>
<form data-action="setup" data-token="${esc(token)}">${field('Your name', 'name', 'text', 'autocomplete="name" required autofocus maxlength="80"')}${field('Email', 'email', 'email', 'autocomplete="username" required')}${field('Password (10+ characters)', 'password', 'password', 'autocomplete="new-password" required minlength="10"')}
${schemas.length ? `<label class="check"><input type="checkbox" name="everything" checked> Give me full access to the existing data (${esc(schemas.join(', '))})</label>` : ''}
<label class="check"><input type="checkbox" name="demo"${schemas.length ? '' : ' checked'}> Add a demo workspace to explore (a made-up pottery studio; delete it any time)</label>
${notice}<button type="submit" class="primary">Create administrator <span>↗</span></button></form>`);
}

// ---- signed-in pages ----
function shell(user, active, title, body) {
  const nav = [['/', '◈ Tables'], ['/account', '◉ My account'], ...(user.role === 'admin' ? [['/admin', '♧ Users'], ['/admin/workspaces', '▣ Workspaces'], ['/admin/groups', '◫ Groups & access'], ['/admin/history', '↺ History'], ['/admin/automations', '⚡ Automations'], ['/import', '⇪ Import'], ['/admin/settings', '⚙ Settings']] : [])];
  return `${head(title, user.look, user.fontCss)}<body class="page-body"><aside class="sidebar"><a class="brand" href="/"><span class="brand-mark">t</span>tabella</a><div class="nav-label">${user.role === 'admin' ? 'ADMIN' : 'ACCOUNT'}</div><nav>${nav.map(([href, label]) => `<a class="nav-item${href === active ? ' active' : ''}" href="${href}">${esc(label)}</a>`).join('')}</nav>
<div class="sidebar-footer"><span class="avatar">${esc(initials(user))}</span><div id="whoami">${esc(user.name)}<small>${esc(user.email)}</small></div><button class="sign-out" id="sign-out" title="Sign out" aria-label="Sign out">⎋</button></div></aside>
<main><header class="topbar"><div><span class="breadcrumb">${user.role === 'admin' && active.startsWith('/admin') ? 'Admin' : 'Account'}</span><span class="slash">/</span><span>${esc(title)}</span></div></header>${body}</main><div id="toast" class="toast" role="status" hidden></div></body></html>`;
}
export const initials = u => (u.name || u.email || '?').split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
const heading = (eyebrow, title, sub) => `<section class="page-heading"><div><div class="eyebrow">${esc(eyebrow)}</div><h1>${esc(title)}<span class="heading-dot">.</span></h1>${sub ? `<p>${sub}</p>` : ''}</div></section>`;
const when = d => d ? new Date(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '—';

export function accountPage(user, sessions, agents = [], keys = [], origin = '', prefs = {}) {
  const pick = group => Object.entries(PREFERENCES).filter(([, p]) => p.group === group).map(([key, p]) => `<label>${esc(p.label)}<select data-pref="${key}">${Object.entries(p.values).map(([v, l]) => `<option value="${v}"${(prefs[key] || p.default) === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`).join('');
  return shell(user, '/account', 'My account', `${heading('ACCOUNT', 'My account', 'Your name, password and where you’re signed in.')}
<div class="panel-grid"><section class="panel"><h2>Profile</h2><form data-action="profile">${field('Name', 'name', 'text', `value="${esc(user.name)}" required maxlength="80"`)}<label>Email<input value="${esc(user.email)}" disabled></label><div class="form-actions"><button class="primary" type="submit">Save</button></div></form></section>
<section class="panel"><h2>Password</h2><form data-action="password">${field('Current password', 'current', 'password', 'autocomplete="current-password" required')}${field('New password (10+ characters)', 'password', 'password', 'autocomplete="new-password" required minlength="10"')}<p class="panel-note">Changing it signs you out on your other devices.</p><div class="form-actions"><button class="primary" type="submit">Change password</button></div></form></section>
<section class="panel wide" id="two-factor"><h2>Two-step sign-in</h2>${user.twoFactorEnabled
  ? `<p class="panel-note"><span class="opt c-green">On</span> Signing in asks for a code from your authenticator app. Keep your backup codes somewhere safe.</p>
<form data-action="tfa-disable" class="inline-form">${field('Password', 'password', 'password', 'autocomplete="current-password" required')}<div class="form-actions"><button type="button" class="tool-button" data-click="tfa-codes">New backup codes</button><button class="danger" type="submit">Turn off</button></div></form>`
  : `<p class="panel-note">Off. Turn it on and signing in also needs a six-digit code from an authenticator app on your phone (1Password, Google Authenticator, Authy…).</p>
<form data-action="tfa-enable" class="inline-form">${field('Password', 'password', 'password', 'autocomplete="current-password" required')}<div class="form-actions"><button class="primary" type="submit">Turn on</button></div></form>`}
<div id="tfa-setup" hidden></div></section>
<section class="panel wide" id="appearance"><h2>Appearance</h2><h3>Colours</h3><div class="theme-grid">${THEMES.map(t => `<button class="theme-option" data-theme-pick="${t.id}" aria-pressed="${(prefs.theme || 'sage') === t.id}"><span class="theme-swatch"><span style="background:${t.surface}"></span><span style="background:${t.accent}"></span><span style="background:${t.ink}"></span></span><b>${esc(t.label)}</b><small>${esc(t.note)}</small></button>`).join('')}
<div class="theme-option theme-custom" data-custom aria-pressed="${prefs.theme === 'custom'}"><span class="theme-swatch custom-pickers">${[['custom_surface', 'Background', '#ffffff'], ['custom_accent', 'Accent', '#315b47'], ['custom_ink', 'Text', '#25312c']].map(([k, l, d]) => `<input type="color" data-colour="${k}" value="${esc(prefs[k] || d)}" title="${l}" aria-label="${l} colour">`).join('')}</span><b>Your own</b><small>Pick background, accent and text</small><span class="custom-actions"><button type="button" class="tool-button" data-click="palette-random" title="A random palette, checked for readable contrast">⚄ Surprise me</button><button type="button" class="subtle" data-click="palette-back" hidden>Back</button></span></div></div>
<h3>Type and shape</h3><div class="inline-form look-form">${pick('look')}</div>
<p class="panel-note">Only for you; everyone picks their own. The fonts are open ones from Google Fonts, so they look the same on every device. Saved as you choose.</p></section>
<section class="panel wide" id="preferences"><h2>Preferences</h2><div class="inline-form">${pick(undefined)}</div>
<p class="panel-note">Yours alone, on every device you sign in on. Tabella also remembers the table and view you used last. Saved as you choose.</p></section>
<section class="panel wide"><h2>Connected agents</h2>${agents.length ? `<table class="admin-table"><thead><tr><th>Agent</th><th>Access</th><th>Connected</th><th></th></tr></thead><tbody>${agents.map(a => `<tr><td>${esc(a.name || a.client_id)}</td><td>${a.agent_role ? `<span class="opt c-green">Its own</span><small>${esc(a.groups.join(', ') || 'no groups')}</small>` : a.read_only ? '<span class="opt c-blue">Read only</span>' : '<span class="opt c-purple">As you</span>'}</td><td>${when(a.since)}</td><td class="row-actions"><button class="tool-button" data-click="disconnect-agent" data-client="${esc(a.client_id)}">Disconnect</button></td></tr>`).join('')}</tbody></table>` : '<p class="panel-empty">None. Agents such as ChatGPT or Claude can connect to this Tabella’s MCP address and act as you, once you approve them.</p>'}</section>
<section class="panel wide" id="api-keys"><h2>API keys</h2><p class="panel-note">For scripts and other apps. A key acts as you: it sees and changes only what you can. A read-only key can’t change anything. Reference: docs/API.md, starting at <code class="raw">${esc(origin)}/api/v1/tables</code>.</p>
${keys.length ? `<table class="admin-table"><thead><tr><th>Key</th><th>Access</th><th>Made</th><th>Last used</th><th></th></tr></thead><tbody>${keys.map(k => `<tr><td><b>${esc(k.name)}</b><small><code class="raw">${esc(k.start)}…</code></small></td><td>${k.read_only ? '<span class="opt c-blue">Read only</span>' : '<span class="opt c-purple">Read & write</span>'}${k.expires_at ? `<small>until ${when(k.expires_at)}</small>` : ''}</td><td>${when(k.created_at)}</td><td>${k.last_used ? when(k.last_used) : 'Never'}</td><td class="row-actions"><button class="tool-button" data-click="key-delete" data-key="${esc(k.id)}">Delete</button></td></tr>`).join('')}</tbody></table>` : ''}
<form data-action="key-new" class="inline-form">${field('Name', 'name', 'text', 'required maxlength="80" placeholder="e.g. Nightly export"')}<label>Access<select name="read_only"><option value="1">Read only</option><option value="">Read & write</option></select></label><label>Expires<select name="days"><option value="">Never</option><option value="30">In 30 days</option><option value="90">In 90 days</option><option value="365">In a year</option></select></label><div class="form-actions"><button class="primary" type="submit">Make a key</button></div></form>
<div id="key-box" class="link-box" hidden></div></section>
<section class="panel wide" id="webhooks-panel"><h2>Webhooks</h2><p class="panel-note">Tell another service (n8n, a script) whenever records in a table are created, updated or deleted. A webhook sends only what you can see, and each call is signed with its secret (<code class="raw">X-Tabella-Signature</code>). Also managed through the API at <code class="raw">/api/v1/webhooks</code>.</p>
<div id="webhooks-list"></div>
<form id="webhook-new" class="inline-form"><label>Table<select name="table" required></select></label><label>When a record is<select name="events"><option value="created,updated,deleted">created, updated or deleted</option><option value="created">created</option><option value="updated">updated</option><option value="created,updated">created or updated</option><option value="deleted">deleted</option></select></label><label class="grow">Send to<input name="url" type="url" required placeholder="https://n8n.example.com/webhook/…"></label><div class="form-actions"><button class="primary" type="submit">Add webhook</button></div></form>
<div id="webhook-box" class="link-box" hidden></div></section>
<section class="panel wide"><h2>Where you’re signed in</h2><table class="admin-table"><thead><tr><th>Device</th><th>Last active</th><th></th></tr></thead><tbody>${sessions.map(s => `<tr><td>${esc(device(s.userAgent))}${s.current ? ' <span class="opt c-green">this one</span>' : ''}</td><td>${when(s.updatedAt)}</td><td></td></tr>`).join('')}</tbody></table>
${sessions.length > 1 ? '<div class="form-actions"><button class="tool-button" data-click="revoke-others">Sign out everywhere else</button></div>' : ''}</section></div>`);
}
function device(ua = '') {
  const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const o = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return o ? `${b} on ${o}` : b;
}

export function usersPage(user, { users, groups, groupsByUser, mailer, adminReady }) {
  const groupLabel = Object.fromEntries(groups.map(g => [g.role, g.label]));
  const status = u => u.banned ? '<span class="opt c-red">Disabled</span>' : !u.hasSignedIn ? '<span class="opt c-yellow">Invited</span>' : '<span class="opt c-green">Active</span>';
  return shell(user, '/admin', 'Users', `${heading('ADMIN', 'Users', `${users.length} account${users.length === 1 ? '' : 's'}. Each person has their own PostgreSQL role; groups decide what they can see and change.`)}
${adminReady ? '' : '<div class="readonly-note">Account changes need ADMIN_DATABASE_URL so the server can create database roles.</div>'}
<section class="panel wide"><h2>Invite someone</h2><form data-action="invite" class="inline-form">${field('Name', 'name', 'text', 'required maxlength="80"')}${field('Email', 'email', 'email', 'required')}
<label>Role<select name="role"><option value="user">Member</option><option value="admin">Administrator</option></select></label>
${groups.length ? `<fieldset class="group-picks"><legend>Groups</legend>${groups.map(g => `<label class="check"><input type="checkbox" name="groups" value="${esc(g.role)}">${esc(g.label)}</label>`).join('')}</fieldset>` : ''}
<div class="form-actions"><button class="primary" type="submit">Invite <span>↗</span></button></div></form>
<p class="panel-note">${mailer ? 'They get an email with a link to choose a password (valid 7 days).' : 'Email isn’t set up, so you’ll get a link to send them yourself (valid 7 days).'}</p><div id="link-box" class="link-box" hidden></div></section>
<section class="panel wide"><table class="admin-table users"><thead><tr><th>Person</th><th>Role</th><th>Groups</th><th>Status</th><th>Last active</th><th></th></tr></thead><tbody>
${users.map(u => `<tr data-user="${esc(u.id)}"><td><span class="avatar small">${esc(initials(u))}</span><b>${esc(u.name)}</b><small>${esc(u.email)}</small></td>
<td>${u.role === 'admin' ? '<span class="opt c-purple">Admin</span>' : '<span class="opt c-gray">Member</span>'}</td>
<td>${(groupsByUser[u.id] || []).map(g => `<span class="link-chip">${esc(groupLabel[g] || g)}</span>`).join(' ') || '<span class="empty">None</span>'}</td>
<td>${status(u)}${u.twoFactor ? ' <span class="opt c-blue" title="Two-step sign-in is on">2-step</span>' : ''}</td><td>${when(u.lastActive)}</td>
<td class="row-actions">${u.id === user.id ? '<span class="empty">You</span>' : `<details class="menu"><summary aria-label="Actions for ${esc(u.name)}">⋯</summary><div class="menu-panel">
<button data-click="groups" data-groups="${esc(JSON.stringify(groupsByUser[u.id] || []))}">Change groups…</button>
<button data-click="link">${u.hasSignedIn ? 'Make a password reset link' : 'Make a new invitation link'}</button>
<button data-click="role" data-role="${u.role === 'admin' ? 'user' : 'admin'}">${u.role === 'admin' ? 'Make member' : 'Make administrator'}</button>
${u.twoFactor ? '<button data-click="tfa-reset">Turn off two-step sign-in</button>' : ''}
<button data-click="${u.banned ? 'enable' : 'disable'}">${u.banned ? 'Enable account' : 'Disable account'}</button>
<button data-click="remove" class="danger-text">Delete account…</button></div></details>`}</td></tr>`).join('')}
</tbody></table></section>
<dialog id="groups-dialog" class="dialog"><form method="dialog" data-action="set-groups"><h2>Groups</h2><div class="group-picks">${groups.map(g => `<label class="check"><input type="checkbox" name="groups" value="${esc(g.role)}">${esc(g.label)}</label>`).join('') || '<p class="panel-empty">No groups yet. Make one under Groups &amp; access.</p>'}</div><div class="form-actions"><button value="cancel" class="tool-button" formnovalidate>Cancel</button><button class="primary" value="save">Save</button></div></form></dialog>`);
}

export function groupsPage(user, { groups }) {
  return shell(user, '/admin/groups', 'Groups & access', `${heading('ADMIN', 'Groups & access', 'A group is a PostgreSQL role. Give it access table by table; put people in groups on the Users screen.')}
<section class="panel wide"><h2>New group</h2><form data-action="new-group" class="inline-form">${field('Name', 'label', 'text', 'required maxlength="60" placeholder="e.g. Studio team"')}<div class="form-actions"><button class="primary" type="submit">Create group</button></div></form></section>
<section class="panel wide"><table class="admin-table"><thead><tr><th>Group</th><th>People</th><th>Database role</th><th></th></tr></thead><tbody>
${groups.map(g => `<tr><td><a href="/admin/groups/${esc(g.role)}"><b>${esc(g.label)}</b></a></td><td>${g.members}</td><td><code class="raw">${esc(g.role)}</code></td><td class="row-actions"><a class="tool-button" href="/admin/groups/${esc(g.role)}">Access →</a></td></tr>`).join('') || '<tr><td colspan="4" class="empty">No groups yet.</td></tr>'}
</tbody></table></section>`);
}

const limitLabel = t => [t.fieldLimits ? `${t.fieldLimits} field limit${t.fieldLimits > 1 ? 's' : ''}` : '', t.rowRule ? 'some rows' : ''].filter(Boolean).join(' · ') || 'All fields, all rows';
const LEVEL_LABELS = { none: 'No access', read: 'Read', edit: 'Read & edit', full: 'Read, edit, add & delete' };
export function groupPage(user, { group, access, members }) {
  const bySchema = {};
  for (const a of access) (bySchema[a.schema] ||= []).push(a);
  const opts = cur => Object.entries(LEVEL_LABELS).map(([v, l]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${l}</option>`).join('');
  return shell(user, '/admin/groups', group.label, `${heading('GROUP', group.label, `${members.length ? `People: ${members.map(m => esc(m.name)).join(', ')}.` : 'No one is in this group yet.'} Changes apply on their next click.`)}
<section class="panel wide" data-group="${esc(group.role)}">${Object.entries(bySchema).map(([schema, tables]) => `<div class="access-schema"><div class="access-head"><h2>${esc(tables[0].workspace || schema)}</h2><label>Whole workspace <select data-schema-level="${esc(schema)}"><option value="">Set all…</option>${opts('')}</select></label></div>
<table class="admin-table access"><tbody>${tables.map(t => `<tr data-row="${esc(schema)}.${esc(t.name)}"${t.hidden ? ' hidden' : ''}><td>${esc(t.label)}${t.label !== t.name ? ` <small><code class="raw">${esc(t.name)}</code></small>` : ''}</td><td><select data-table="${esc(t.name)}" data-schema="${esc(schema)}" aria-label="Access to ${esc(schema)}.${esc(t.name)}">${opts(t.level)}</select></td><td class="row-actions"><button type="button" class="tool-button" data-limits data-schema="${esc(schema)}" data-table="${esc(t.name)}"${t.level === 'none' ? ' hidden' : ''}>${limitLabel(t)}</button></td></tr>`).join('')}</tbody></table></div>`).join('') || '<p class="panel-empty">No tables in this database yet.</p>'}</section>
<section class="panel wide"><h2>Delete group</h2><p class="panel-note">Members lose what this group gave them. Tables and data are not touched.</p><button class="danger" data-click="delete-group" data-group="${esc(group.role)}">Delete “${esc(group.label)}”</button></section>`);
}

export function settingsPage(user, { settings, groups, mailer, tracking = [] }) {
  const dg = new Set(settings.default_groups || []);
  return shell(user, '/admin/settings', 'Settings', `${heading('ADMIN', 'Settings', 'How people join this Tabella.')}
<section class="panel wide"><form data-action="settings"><h2>Sign-up</h2>
<label class="check"><input type="radio" name="signup" value="closed"${settings.signup !== 'open' ? ' checked' : ''}> Invite only: administrators invite people</label>
<label class="check"><input type="radio" name="signup" value="open"${settings.signup === 'open' ? ' checked' : ''}> Anyone who can reach this address can create an account</label>
<h2>New accounts join</h2>${groups.length ? `<div class="group-picks">${groups.map(g => `<label class="check"><input type="checkbox" name="default_groups" value="${esc(g.role)}"${dg.has(g.role) ? ' checked' : ''}>${esc(g.label)}</label>`).join('')}</div>` : '<p class="panel-empty">No groups yet; new accounts see nothing until you add them to one.</p>'}
<h2>Public forms</h2><label class="check"><input type="checkbox" name="public_forms"${settings.public_forms === true ? ' checked' : ''}> Allow administrators to share form views as public links</label><p class="panel-note">Anyone with such a link can add records through that form, without an account. Each link may only add records with the form’s fields; it cannot read anything. Turning this off stops every link at once.</p>
<h2>Fonts</h2><label class="check"><input type="checkbox" name="google_fonts"${settings.google_fonts !== false ? ' checked' : ''}> Load fonts from Google Fonts</label><p class="panel-note">The fonts people choose in Appearance are open ones served by Google, so everyone’s browser fetches them from Google’s servers. Turn this off for a private or offline installation: Tabella then uses the nearest font already on each device.</p>
<h2>History</h2><p class="panel-note">Keep a record of every change in a workspace, from any source. Tables made in Tabella are tracked automatically.</p><div class="group-picks">${tracking.map(w => `<label class="check"><input type="checkbox" data-history="${esc(w.name)}"${w.on ? ' checked' : ''}${w.partial ? ' data-partial="1"' : ''}>${esc(w.label)}${w.partial ? ' <small class="panel-note">(some tables)</small>' : ''}</label>`).join('')}</div>
<h2>Email</h2><p class="panel-note">${mailer ? 'Invitations and password resets are emailed (SMTP_URL is set).' : 'Not configured. Set SMTP_URL (and MAIL_FROM) to email invitations and resets; until then you copy links from the Users screen.'}</p>
<div class="form-actions"><button class="primary" type="submit">Save settings</button></div></form></section>
<section class="panel wide" id="mailbox-panel"><h2>Mailbox</h2><p class="panel-note">One address Tabella sends from and reads replies at. With it, a form can be emailed to someone who can’t open Tabella: they reply with their answers, and the reply becomes a record. Use an app password if the provider offers one; it is stored encrypted and never shown again.</p>
<form id="mailbox-form" class="mailbox-form"><div class="auto-row"><label>Address<input name="address" type="email" required placeholder="tabella@example.org" autocomplete="off"></label><label>Shown as<input name="name" maxlength="60" placeholder="Tabella"></label><label>Password<input name="password" type="password" autocomplete="new-password" placeholder="app password"></label></div>
<div class="auto-row"><label>Outgoing server (SMTP)<input name="smtpHost" required placeholder="smtp.fastmail.com"></label><label>Port<input name="smtpPort" inputmode="numeric" placeholder="465"></label><label>Incoming server (IMAP)<input name="imapHost" required placeholder="imap.fastmail.com"></label><label>Port<input name="imapPort" inputmode="numeric" placeholder="993"></label></div>
<div class="auto-row"><label>Certificate name<input name="tlsName" placeholder="only if it differs from the server’s name" autocomplete="off"></label><label>Trust sender checks only from<input name="authServer" placeholder="the receiving server’s name, e.g. mail.example.org" autocomplete="off"></label></div>
<p class="panel-note">With “Trust sender checks only from” filled in, a reply counts only when that mail server’s own check says the sender’s address is genuine (SPF or DKIM passed, DMARC didn’t fail). Anything else is ignored, whatever its headers claim. Servers named on the tailnet (…ts.net) are reached through Tabella’s tailnet connection.</p>
<div class="auto-row"><label>An emailed form takes answers for<select name="formHours"><option value="1">1 hour</option><option value="24">1 day</option><option value="72">3 days</option><option value="168">1 week</option><option value="720">30 days</option></select></label></div>
<label class="check"><input type="checkbox" name="enabled" checked> Send and read mail</label>
<div class="form-notice" id="mailbox-status" hidden></div>
<div class="form-actions"><button class="primary" type="submit">Save mailbox</button><button type="button" class="tool-button" data-mailbox="test">Test sign-in</button><button type="button" class="tool-button" data-mailbox="check">Read new mail now</button><button type="button" class="subtle danger-text" data-mailbox="remove">Remove</button></div></form>
<details class="mailbox-more"><summary>Or let a workflow tool read the mailbox</summary><p class="panel-note">If something else (n8n, say) reads the mailbox, it can hand each reply to Tabella: POST JSON with <code class="raw">from</code>, <code class="raw">subject</code>, <code class="raw">text</code>, <code class="raw">messageId</code> and <code class="raw">inReplyTo</code> (or <code class="raw">references</code>) to the address below, with the header <code class="raw">Authorization: Bearer</code> and this key.</p><label>Address<input readonly id="mail-ingest-url"></label><label>Key<input readonly id="mail-ingest-key"></label></details></section>
<section class="panel wide" id="ai-panel"><h2>AI</h2><p class="panel-note">The language model behind AI fields. An AI field writes its value from a record’s other fields when someone presses Generate; nothing runs by itself. Anthropic needs an API key from its Console. “OpenAI-compatible” covers OpenAI and anything that speaks the same language, including Ollama or LM Studio on your own network (no key needed there). The key is stored encrypted and never shown again.</p>
<form id="ai-form" class="mailbox-form"><div class="auto-row"><label>Service<select name="provider"><option value="anthropic">Anthropic (Claude)</option><option value="openai">OpenAI-compatible</option></select></label><label>Model<input name="model" autocomplete="off"></label><label>API key<input name="key" type="password" autocomplete="new-password"></label></div>
<div class="auto-row"><label>Address<input name="baseUrl" autocomplete="off"></label><label>Calls a day, at most<input name="dailyLimit" inputmode="numeric" placeholder="200"></label></div>
<label class="check"><input type="checkbox" name="enabled" checked> AI fields may use it</label>
<div class="form-notice" id="ai-status" hidden></div><p class="panel-note" id="ai-usage"></p>
<div class="form-actions"><button class="primary" type="submit">Save AI settings</button><button type="button" class="tool-button" data-ai="test">Test</button><button type="button" class="subtle danger-text" data-ai="remove">Remove</button></div></form></section>
<section class="panel wide" id="mailkeys-panel"><h2>Email keys</h2><p class="panel-note">Narrow access for someone who only has email. A key lets one address see, add to or correct a few tables by replying to Tabella’s emails (“list Devices”, “add Devices”, “change Devices 12”). It can never delete, reaches nothing else, stops on its date, and is taken back here in one click. What a person changed is in History under their address, where each change can be undone.</p>
<div id="mailkeys-list"></div>
<form id="mailkeys-form" class="mailbox-form"><div class="auto-row"><label>Email address<input name="to" type="email" required placeholder="mum@example.org" autocomplete="off"></label><label>Works for<select name="days"><option value="7">1 week</option><option value="30" selected>30 days</option><option value="90">90 days</option><option value="365">1 year</option></select></label><label>A note for them (optional)<input name="note" maxlength="300"></label></div>
<div id="mailkeys-tables" class="key-tables"></div>
<div class="form-notice" id="mailkeys-status" hidden></div>
<div class="form-actions"><button class="primary" type="submit">Email the key</button></div></form></section>
<p class="panel-note version-note" id="version">${esc(versionLabel)} · what changed in each version is in CHANGELOG.md</p>`);
}

// ---- history (admin) ----
const val = v => v == null ? '∅' : typeof v === 'object' ? JSON.stringify(v).slice(0, 80) : String(v).slice(0, 80);
export function whoLabel(row, names) {
  const n = names[row.db_role];
  return `${n ? n.name : actorName(row)}${viaWords(row)}`;
}
export function changeSummary(r) {
  if (r.op === 'INSERT') return 'Added the record';
  if (r.op === 'DELETE') return 'Deleted the record';
  return (r.changed || []).map(k => `<span class="chg"><b>${esc(k)}</b> ${esc(val(r.old?.[k]))} → ${esc(val(r.new?.[k]))}</span>`).join(' ');
}
export function historyPage(user, { tab, rows, filters, names, schemas }) {
  const time = d => new Date(d).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const more = rows.length === 100 ? `<a class="tool-button" href="?${new URLSearchParams({ ...filters, tab, before: rows.at(-1).id })}">Older →</a>` : '';
  const filterForm = tab === 'admin'
    ? `<form class="inline-form history-filters" method="get"><input type="hidden" name="tab" value="admin"><label>Person<input name="who" value="${esc(filters.who)}" placeholder="email"></label><div class="form-actions"><button class="tool-button">Filter</button></div></form>`
    : `<form class="inline-form history-filters" method="get"><label>Workspace<select name="schema"><option value="">All</option>${schemas.map(s => `<option${s === filters.schema ? ' selected' : ''}>${esc(s)}</option>`).join('')}</select></label>
<label>Table<input name="table" value="${esc(filters.table)}" placeholder="any"></label><label>Person<input name="who" value="${esc(filters.who)}" placeholder="name, email or role"></label>
<label>Change<select name="op"><option value="">Any</option>${['INSERT', 'UPDATE', 'DELETE'].map(o => `<option value="${o}"${o === filters.op ? ' selected' : ''}>${{ INSERT: 'Added', UPDATE: 'Edited', DELETE: 'Deleted' }[o]}</option>`).join('')}</select></label><div class="form-actions"><button class="tool-button">Filter</button></div></form>`;
  const body = tab === 'admin'
    ? `<table class="admin-table"><thead><tr><th>When</th><th>Who</th><th>What</th><th>On</th></tr></thead><tbody>${rows.map(r => `<tr><td>${time(r.at)}</td><td>${esc(r.actor)}</td><td>${esc(r.action)}</td><td><code class="raw">${esc(r.target || '')}</code></td></tr>`).join('') || '<tr><td colspan="4" class="empty">Nothing yet.</td></tr>'}</tbody></table>`
    : `<table class="admin-table history"><thead><tr><th>When</th><th>Who</th><th>Where</th><th>Change</th></tr></thead><tbody>${rows.map(r => `<tr><td>${time(r.at)}</td><td>${esc(whoLabel(r, names))}</td><td>${esc(r.schema_name)}.${esc(r.table_name)} <small>#${esc(r.row_id)}</small></td><td>${changeSummary(r)}${r.op === 'DELETE' ? ` <button type="button" class="tool-button" data-click="restore-record" data-change="${esc(r.id)}">Restore…</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">No changes recorded yet. History is kept for workspaces where it is switched on (Settings).</td></tr>'}</tbody></table>`;
  return shell(user, '/admin/history', 'History', `${heading('ADMIN', 'History', 'Every change to tracked tables, written by PostgreSQL itself, whether it came from Tabella, an agent, a script or plain SQL.')}
<div class="view-tabs history-tabs"><a class="view-tab${tab === 'changes' ? ' selected' : ''}" href="/admin/history">Record changes</a><a class="view-tab${tab === 'admin' ? ' selected' : ''}" href="/admin/history?tab=admin">Admin actions</a></div>
<section class="panel wide">${filterForm}${body}<div class="form-actions">${more}</div></section>`);
}

// ---- OAuth consent for agents ----
export function consentPage({ user, client, scope, error, groups = [] }) {
  if (error) return card('Connect an agent', `<h1>Can’t connect<span class="heading-dot">.</span></h1><p>${esc(error)}</p><p class="login-note"><a href="/">Back to Tabella</a></p>`);
  const site = /^https:\/\//.test(client.client_uri || '') ? ` <a href="${esc(client.client_uri)}" target="_blank" rel="noopener noreferrer">(${esc(new URL(client.client_uri).host)})</a>` : '';
  return card('Connect an agent', `<h1>Connect ${esc(client.client_name || 'this agent')}?</h1>
<p><b>${esc(client.client_name || 'An agent')}</b>${site} <small class="panel-note">(the name it gives itself)</small> wants to use Tabella as <b>${esc(user.name)}</b> (${esc(user.email)}).</p>
<fieldset class="consent-modes"><legend>What may it do?</legend>
<label class="check"><input type="radio" name="agent-mode" value="me" checked> <span><b>What you can do</b><small>It sees and changes the tables you can.</small></span></label>
<label class="check"><input type="radio" name="agent-mode" value="read"> <span><b>Only read</b><small>It sees the tables you can, and can’t change, add or delete anything.</small></span></label>
${groups.length ? `<label class="check"><input type="radio" name="agent-mode" value="own"> <span><b>Access of its own</b><small>Like a person in the groups you tick, and nothing more.</small></span></label>
<div class="consent-groups" hidden>${groups.map(g => `<label class="check"><input type="checkbox" name="agent-group" value="${esc(g.role)}"> ${esc(g.label)}</label>`).join('')}</div>` : ''}
</fieldset>
<p class="consent-note">Whatever it does shows in History as coming through this agent.</p>
${notice}<div class="form-actions consent-actions"><button class="tool-button" data-consent="deny">Don’t allow</button><button class="primary" data-consent="allow">Allow <span>↗</span></button></div>
<p class="login-note">You can disconnect it later from My account.</p>`);
}

// ---- automations (admin) ----
const WHEN = { created: 'a record is created', updated: 'a record is updated', field_changed: 'a field changes', matches: 'a record starts to match', deleted: 'a record is deleted', button: 'someone presses its button', schedule: 'on a schedule', webhook: 'a webhook is received' };
const OP_WORDS = { is: 'is', is_not: 'is not', contains: 'contains', not_contains: 'doesn’t contain', gt: 'is more than', lt: 'is less than', empty: 'is empty', not_empty: 'is not empty' };
function describeAutomation(a, cat) {
  const t = a.schema_name ? cat.tables[`${a.schema_name}.${a.table_name}`] : null;
  const label = n => t?.columns.find(c => c.name === n)?.label || n;
  const rules = a.condition?.rules || (a.condition?.field ? [a.condition] : []);
  const conds = rules.map(r => `“${label(r.field)}” ${OP_WORDS[r.op] || r.op}${['empty', 'not_empty'].includes(r.op) ? '' : ` “${r.value}”`}`).join(a.condition?.match === 'or' ? ' or ' : ' and ');
  const tr = a.trigger, where = ` in ${t?.label || a.table_name}`;
  const when = tr.type === 'schedule' ? `On a schedule (${tr.every === 'custom' ? `cron ${tr.cron}` : `${tr.every}, ${tr.cron}`})`
    : tr.type === 'webhook' ? 'When its webhook is called'
    : tr.type === 'button' ? `When someone presses “${tr.label || a.name}” on a record${where}`
    : tr.type === 'matches' ? `When a record${where} starts to match ${conds}`
    : `When ${tr.type === 'field_changed' ? `${(tr.fields || [tr.field]).map(f => `“${label(f)}”`).join(' or ')} changes` : WHEN[tr.type]}${where}`;
  const cond = conds && tr.type !== 'matches' ? `, only if ${conds}` : '';
  const acts = a.actions.map(x => x.type === 'update_record' ? `set ${Object.entries(x.values).map(([k, v]) => `${label(k)} to “${v}”`).join(', ')}`
    : x.type === 'create_record' ? `add a record to ${cat.tables[x.table]?.label || x.table}` : x.type === 'webhook' ? `call ${x.url}` : `email ${x.to}`).join('; then ');
  return `${when}${cond}: ${acts}.`;
}
const runTime = d => new Date(d).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const runRows = runs => (runs || []).map(r => `<tr><td>${runTime(r.at)}</td><td>${r.status === 'ok' ? '<span class="opt c-green">Done</span>' : `<span class="opt c-red">Failed${r.attempt > 1 ? ` (try ${r.attempt})` : ''}</span>`}</td><td>${esc(r.detail?.error || (r.detail?.actions || []).map(x => x.type.replace('_', ' ')).join(', '))}${r.detail?.by ? ` <small>pressed by ${esc(r.detail.by)}</small>` : ''}</td></tr>`).join('') || '<tr><td class="empty">No runs yet.</td></tr>';
export function automationsPage(user, { autos, cat, groups, groupsByAuto }) {
  const glabel = Object.fromEntries(groups.map(g => [g.role, g.label]));
  return shell(user, '/admin/automations', 'Automations', `${heading('ADMIN', 'Automations', 'When something happens in a table, on a schedule, at the press of a button or when a webhook arrives, do something. Changes from anywhere count: Tabella, agents, scripts or plain SQL.')}
<section class="panel wide"><div class="form-actions auto-new"><a class="primary" href="/admin/automations/new" id="new-automation">＋ New automation</a></div>${autos.length ? '' : '<p class="panel-empty">No automations yet. A good first one: when a record starts to match a condition, call a webhook.</p>'}</section>
${autos.map(a => `<section class="panel wide auto-card${a.enabled ? '' : ' is-off'}" data-auto="${a.id}"><div class="auto-head"><h2><a href="/admin/automations/${a.id}">${esc(a.name)}</a></h2><label class="check"><input type="checkbox" data-auto-toggle${a.enabled ? ' checked' : ''}> On</label>
${a.trigger.type === 'schedule' ? '<button class="tool-button" data-click="auto-run">Run now</button>' : ''}<a class="tool-button" href="/admin/automations/${a.id}">Edit and test</a><button class="tool-button danger-text" data-click="auto-delete">Delete</button></div>
<p class="auto-desc">${esc(describeAutomation(a, cat))}</p><p class="panel-note">Runs as ${(groupsByAuto[a.id] || []).map(g => esc(glabel[g] || g)).join(', ') || 'nobody (no groups)'} · role <code class="raw">${esc(a.run_role || '')}</code></p>
<table class="admin-table"><tbody>${runRows(a.runs)}</tbody></table></section>`).join('')}`);
}
// One automation, to make or change: the form is drawn in the browser from this page's JSON (public/automations.js).
export function automationEditorPage(user, { a, runs, cat, groups, chosen, mailer, publicURL }) {
  const tables = Object.values(cat.tables).filter(t => !t.isJunction);
  const workspace = Object.fromEntries(cat.workspaces.map(w => [w.name, w.label]));
  const data = { automation: a, chosen, mailer, publicURL, groups: groups.map(g => ({ role: g.role, label: g.label })),
    tables: Object.fromEntries(tables.map(t => [t.key, { label: t.label, workspace: workspace[t.schema] || t.schema, fields: t.columns.filter(c => c.kind !== 'link' && !c.hidden && c.name !== t.idColumn).map(c => ({ name: c.name, label: c.label, editable: !!c.editable })) }])) };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return shell(user, '/admin/automations', a ? a.name : 'New automation', `${heading('ADMIN · AUTOMATIONS', a ? a.name : 'New automation', a ? esc(describeAutomation(a, cat)) : 'Say when it runs, what must be true, and what it does.')}
<script type="application/json" id="auto-data">${json}</script><div id="auto-editor"></div>
${a ? `<section class="panel wide auto-panel"><h2>Try it</h2><form id="auto-test" class="inline-form">${a.schema_name ? '<label>On record<input name="record" placeholder="its id, or leave empty for the newest"></label>' : ''}${a.trigger.type === 'webhook' ? '<label class="grow">With this body (JSON)<textarea name="payload" rows="3" placeholder=\'{"name": "Example"}\'></textarea></label>' : ''}
<div class="form-actions"><button class="tool-button" id="auto-test-run">Test the saved automation</button></div></form><p class="panel-note">Works out what the saved automation would do right now and shows it. Nothing is changed, and no webhook or email is sent.</p><div id="auto-test-result"></div></section>
<section class="panel wide auto-panel"><h2>Runs</h2><table class="admin-table" id="auto-runs"><tbody>${runRows(runs)}</tbody></table></section>` : ''}
<script src="/assets/automations.js" defer></script>`);
}

// ---- import ----
export function importPage(user, { workspaces, selected, types, connections = [] }) {
  const made = workspaces.filter(w => w.made);
  return shell(user, '/import', 'Import', `${heading('IMPORT', 'Import a CSV file', 'Each column becomes a field and each row a record, in a new table. You check the field types before anything is created.')}
<section class="panel wide" id="import-step1"><h2>1. Choose the file</h2><form data-action="import-upload" class="inline-form"><label class="grow">CSV file<input type="file" name="file" accept=".csv,text/csv" required></label><div class="form-actions"><button class="primary" type="submit">Read file</button></div></form>${notice}
<p class="panel-note">Up to 20 MB and 100,000 rows. The first row should hold the column names. Exports from Airtable, Baserow, NocoDB, Excel and Google Sheets work.</p></section>
<section class="panel wide" id="connections"><h2>Or bring a whole base from another app</h2>
<p class="panel-note">Save a connection to Airtable, Baserow or NocoDB once, then import (or import again) whenever you like. A connection is one token; what it can reach is decided there, not here: an Airtable token lists the bases it was given, a NocoDB token sees the bases of the person who made it, and a Baserow database token sees one workspace’s databases. Test shows everything the token can see, and Import lets you choose which bases to bring over, each as its own workspace. Tabella only reads from them. Tokens are encrypted here and never shown again; only their last four characters are.</p>
${connections.length ? `<table class="admin-table"><thead><tr><th>Connection</th><th>Token</th><th>Last used</th><th></th></tr></thead><tbody>${connections.map(k => `<tr data-connection="${k.id}" data-kind="${k.kind}" data-base="${esc(k.baseId || k.databaseId || '')}"><td><b>${esc(k.name)}</b><small>${esc(k.label)} · ${esc(k.url || k.baseId || '')}${k.databaseId ? ` · database ${esc(k.databaseId)}` : ''}</small></td><td><code class="raw">••••${esc(k.tokenHint)}</code></td><td>${k.lastUsed ? `${when(k.lastUsed)}<small>${esc(k.lastResult || '')}</small>` : 'Never'}</td>
<td class="row-actions"><button class="tool-button" data-click="conn-test">Test</button><button class="tool-button" data-click="conn-import">Import…</button><details class="menu"><summary aria-label="More for ${esc(k.name)}">⋯</summary><div class="menu-panel"><button data-click="conn-base">${k.kind === 'baserow' ? 'Change the database id…' : 'Change the base id…'}</button><button data-click="conn-token">Replace the token…</button><button data-click="conn-delete" class="danger-text">Delete connection</button></div></details></td></tr>`).join('')}</tbody></table><div class="form-notice" id="conn-result" hidden></div>` : ''}
<form data-action="import-source" class="import-source"><h3>${connections.length ? 'Add another connection' : 'Add a connection'}</h3>
<div class="inline-form"><label>From<select name="kind"><option value="baserow">Baserow</option><option value="airtable">Airtable</option><option value="nocodb">NocoDB</option></select></label>
<label class="grow">Name<input name="name" maxlength="80" placeholder="e.g. Studio Airtable"></label>
<label class="grow" data-src="baserow nocodb">Address<input name="url" placeholder="https://baserow.example.com"></label>
<label data-src="airtable nocodb" hidden>Base id (optional)<input name="baseId" placeholder="leave empty to choose from a list"></label>
<label data-src="baserow">Database id (optional)<input name="databaseId" inputmode="numeric"></label></div>
<div class="inline-form"><label class="grow">Token<input name="token" type="password" autocomplete="off" required></label><label class="grow">New workspace name<input name="label" placeholder="defaults to the base’s name"></label></div>
<p class="panel-note" id="source-help"></p>
${notice}<div class="form-notice" id="source-progress" hidden></div><div class="form-actions"><button class="subtle" type="submit" name="mode" value="once">Import once, don’t save</button><button class="primary" type="submit" name="mode" value="save">Save connection</button></div></form></section>
<dialog id="bases-dialog" class="dialog"><form method="dialog"><h2 id="bases-title">Choose what to import</h2><p class="panel-note" id="bases-note"></p><div class="group-picks" id="bases-list"></div>
<div class="form-actions"><button value="cancel" class="tool-button" formnovalidate>Cancel</button><button class="primary" value="save">Import</button></div></form></dialog>
<section class="panel wide"><h2>Or start from the demo</h2><p class="panel-note">A made-up pottery studio: pieces, glazes, customers and kiln firings, with links, a formula, rollups, a board, a calendar and a form. Everything in it is invented. Delete it any time from its workspace menu.</p><div class="form-actions"><button class="tool-button" data-click="add-demo">Add the demo workspace</button></div></section>
<section class="panel wide" id="import-step2" hidden data-types="${esc(JSON.stringify(types))}"><h2>2. Check the fields</h2>
<div class="inline-form"><label>Put the rows<select id="import-mode"><option value="new">in a new table</option><option value="into">into a table that exists</option></select></label>
<label data-import="into" hidden class="grow">Table<select id="import-into"></select></label><label data-import="into" hidden>Update records that match on<select id="import-match"><option value="">(nothing: add every row)</option></select></label></div>
<p class="panel-note" data-import="into" hidden>Match each column of the file to a field. Rows are added as you, so the table’s own rules apply; with a match field, a row whose value is already in the table updates that record. One bad value stops the whole import.</p>
<div class="inline-form" data-import="new"><label>Into workspace<select name="schema" id="import-schema">${made.map(w => `<option value="${esc(w.name)}"${w.name === selected ? ' selected' : ''}>${esc(w.label)}</option>`).join('')}</select></label><label class="grow">New table name<input id="import-label"></label></div>
${made.length ? '' : '<p class="form-notice error">Make a workspace first: imports go into workspaces made in Tabella.</p>'}
<div class="import-scroll"><table class="admin-table import-table" id="import-table"></table></div>
<div class="form-notice error" id="import-error" hidden></div><div class="form-actions"><span class="panel-note" id="import-summary"></span><button class="primary" id="import-go">Import</button></div></section>`);
}

// ---- public form (no account) ----
export function publicFormPage(link, { missing, closed, done, error, values = {} } = {}) {
  if (missing) return card('Form', `<h1>No form here<span class="heading-dot">.</span></h1><p>This link doesn’t lead to a form. It may have been switched off.</p>`);
  if (closed) return card(link.title, `<h1>${esc(link.title)}<span class="heading-dot">.</span></h1><p>This form isn’t taking submissions right now.</p>`);
  if (done) return card(link.title, `<h1>Thank you<span class="heading-dot">.</span></h1><p>Your answers were saved.</p><p class="login-note"><a href="">Send another</a></p>`);
  const val = n => values[n] ?? '';
  const input = f => {
    const n = `name="${esc(f.name)}"${f.notNull ? ' required' : ''}`;
    if (f.kind === 'file') return `<input type="file" ${n} multiple><small class="pf-hint">Up to 5 files, 10 MB each.</small>`;
    if (f.kind === 'long_text') return `<textarea ${n} rows="4">${esc(val(f.name))}</textarea>`;
    if (f.kind === 'boolean') return `<input type="checkbox" ${n}${val(f.name) ? ' checked' : ''}>`;
    if (f.kind === 'date') return `<input type="date" ${n} value="${esc(val(f.name))}">`;
    if (['number', 'currency'].includes(f.kind)) return `<input inputmode="decimal" ${n} value="${esc(val(f.name))}">`;
    if (f.kind === 'email') return `<input type="email" ${n} value="${esc(val(f.name))}" autocomplete="email">`;
    if (f.kind === 'url') return `<input type="url" ${n} value="${esc(val(f.name))}" placeholder="https://">`;
    if (f.kind === 'single_select') return `<select ${n}><option value="">—</option>${f.options.map(o => `<option${o.value === val(f.name) ? ' selected' : ''}>${esc(o.value)}</option>`).join('')}</select>`;
    if (f.kind === 'multiple_select') { const picked = new Set([].concat(values[f.name] ?? [])); return `<span class="pf-checks">${f.options.map(o => `<label class="check"><input type="checkbox" name="${esc(f.name)}" value="${esc(o.value)}"${picked.has(o.value) ? ' checked' : ''}>${esc(o.value)}</label>`).join('')}</span>`; }
    return `<input ${n} value="${esc(val(f.name))}">`;
  };
  return card(link.title, `<h1>${esc(link.title)}<span class="heading-dot">.</span></h1>${link.intro ? `<p>${esc(link.intro)}</p>` : ''}
<form method="post" class="public-form"${link.fields.some(f => f.kind === 'file') ? ' enctype="multipart/form-data"' : ''}>${link.fields.map(f => f.kind === 'boolean' ? `<label class="check">${input(f)} ${esc(f.label)}</label>` : `<label>${esc(f.label)}${f.notNull ? ' <span class="req">*</span>' : ''}${input(f)}</label>`).join('')}
<label class="pf-trap" aria-hidden="true">Leave this empty<input name="website" tabindex="-1" autocomplete="off"></label>
${error ? `<div class="form-notice error" role="alert">${esc(error)}</div>` : ''}<button type="submit" class="primary">Submit <span>↗</span></button></form>
<p class="login-note">Sent with Tabella. Only the people who run it can see your answers.</p>`);
}

// ---- workspaces (admin) ----
export function workspacesPage(user, { workspaces, people }) {
  const n = (x, word) => `${Number(x).toLocaleString('en-US')} ${word}${Number(x) === 1 ? '' : 's'}`;
  return shell(user, '/admin/workspaces', 'Workspaces', `${heading('ADMIN', 'Workspaces', `${n(workspaces.length, 'workspace')} in this database, including ones you are not a member of. A workspace is a PostgreSQL schema; its members can read and change every table in it.`)}
<section class="panel wide"><table class="admin-table workspaces"><thead><tr><th>Workspace</th><th>Size</th><th>Members</th><th></th></tr></thead><tbody>
${workspaces.map(w => `<tr data-workspace="${esc(w.schema)}" data-label="${esc(w.label)}" data-members="${esc(JSON.stringify((w.members || []).map(m => m.id)))}" data-builders="${esc(JSON.stringify(w.builders.map(m => m.id)))}"><td><a href="/#/${encodeURIComponent(w.schema)}"><b>${esc(w.label)}</b></a><small><code class="raw">${esc(w.schema)}</code>${w.made ? '' : ' · existing schema'}</small></td>
<td>${n(w.tables, 'table')}<small>about ${n(w.records, 'record')}</small></td>
<td>${w.members ? (w.members.map(m => `<span class="link-chip"${m.id === user.id ? ' title="You"' : ''}>${esc(m.name)}</span>`).join(' ') || '<span class="empty">No one</span>') : '<span class="empty">Set per group</span>'}${w.builders.length ? `<small>Builders: ${w.builders.map(m => esc(m.name)).join(', ')}</small>` : ''}</td>
<td class="row-actions">${w.members ? `<button class="tool-button" data-click="ws-members">Members…</button>` : `<a class="tool-button" href="/admin/groups">Groups & access →</a>`}<details class="menu"><summary aria-label="More for ${esc(w.label)}">⋯</summary><div class="menu-panel">
<button data-click="ws-builders">Builders…</button><button data-click="ws-rename">Rename…</button>${w.made ? '<button data-click="ws-delete" class="danger-text">Delete workspace…</button>' : ''}</div></details></td></tr>`).join('') || '<tr><td colspan="4" class="empty">No workspaces yet. Make one from the Tables screen.</td></tr>'}
</tbody></table><p class="panel-note">Being an administrator lets you manage a workspace without seeing its records. To see them, add yourself as a member. A builder can add and change the tables and fields of that one workspace without being an administrator. Workspaces that existed before Tabella get their access table by table in Groups & access, and can't be deleted here.</p></section>
<dialog id="members-dialog" class="dialog"><form method="dialog"><h2 id="members-title">Members</h2><p class="panel-note" id="members-note" hidden>Builders can make tables and add, change and delete fields in this workspace. They need to be members too, to open it.</p><div class="group-picks">${people.map(u => `<label class="check"><input type="checkbox" name="users" value="${esc(u.id)}">${esc(u.name)} <small>${esc(u.email)}</small></label>`).join('')}</div>
<div class="form-actions"><button value="cancel" class="tool-button" formnovalidate>Cancel</button><button class="primary" value="save" id="members-save">Save members</button></div></form></dialog>`);
}
