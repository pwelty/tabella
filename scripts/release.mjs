// SPDX-License-Identifier: AGPL-3.0-or-later
// Cut a release: turn the changelog's Unreleased section into a version, set that version in package.json, commit, and
// tag it (vX.Y.Z). Nothing is pushed: pushing the tag (git push --follow-tags) publishes the release image once its
// tests pass, and servers on the stable channel update to it.
//   npm run release -- patch | minor | major | 1.2.3   [--no-test] [--dry-run]
// Refuses when files are uncommitted, the tag exists, the changelog has nothing under Unreleased, or tests fail.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2), want = args.find(a => !a.startsWith('--'));
const dry = args.includes('--dry-run'), skipTests = args.includes('--no-test');
const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const stop = message => { console.error('Not released: ' + message); process.exit(1); };

const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const [maj, min, pat] = pkg.version.split('.').map(Number);
const tagged = git('tag', '--list', 'v' + pkg.version) !== '';
// The very first release keeps the version already in package.json; after that, say which part to raise.
const next = !tagged && !want ? pkg.version
  : want === 'major' ? `${maj + 1}.0.0` : want === 'minor' ? `${maj}.${min + 1}.0` : want === 'patch' ? `${maj}.${min}.${pat + 1}`
  : /^\d+\.\d+\.\d+$/.test(want || '') ? want : stop('say which version: patch, minor, major, or a number like 1.2.3.');
const tag = 'v' + next;
if (git('tag', '--list', tag)) stop(`${tag} already exists.`);
if (git('status', '--porcelain', '--untracked-files=no')) stop('there are uncommitted changes. Commit them first.');

const log = fs.readFileSync('CHANGELOG.md', 'utf8');
const m = /^## Unreleased\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(log); // up to the next version, or the end of the file
if (!m) stop('CHANGELOG.md has no “## Unreleased” section.');
let notes = m[1].trim();
// A first release may already be written up under its own heading.
const own = new RegExp(`^## ${next.replace(/\./g, '\\.')}\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, 'm').exec(log);
if (!notes && own) notes = own[1].trim();
if (!notes) stop('nothing is written under “## Unreleased” in CHANGELOG.md. Say what changed first.');
if (!/^### Upgrading\s*\n\s*\S/m.test(notes)) stop('add a nonempty “### Upgrading” note (say “No special action” when appropriate).');

const today = new Date().toISOString().slice(0, 10);
const updated = own && !m[1].trim()
  ? log.replace(`## ${next}\n`, `## ${next} (${today})\n`)
  : log.replace(m[0], `## Unreleased\n\n## ${next} (${today})\n\n${m[1].trim()}\n\n`);
console.log(`Releasing ${tag}\n\n${notes}\n`);
if (dry) { console.log('Dry run: nothing was changed.'); process.exit(0); }
if (!skipTests) { console.log('Running every test suite first (about ten minutes)…'); execFileSync('npm', ['test'], { stdio: 'inherit' }); }

fs.writeFileSync('CHANGELOG.md', updated);
if (next !== pkg.version) {
  pkg.version = next; fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
  const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
  lock.version = next; if (lock.packages?.['']) lock.packages[''].version = next;
  fs.writeFileSync('package-lock.json', JSON.stringify(lock, null, 2) + '\n');
}
git('add', 'CHANGELOG.md', 'package.json', 'package-lock.json');
git('commit', '-q', '-m', `Release ${tag}`);
git('tag', '-a', tag, '-m', `Tabella ${next}\n\n${notes}`);
console.log(`Tagged ${tag}. Publish it with: git push --follow-tags`);
