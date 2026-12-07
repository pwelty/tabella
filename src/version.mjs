// SPDX-License-Identifier: AGPL-3.0-or-later
// Which Tabella this is: the version from package.json and the build it was deployed from (the DEPLOYED file that
// the image build writes, or the git commit when running from a checkout).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const root = new URL('..', import.meta.url);
const read = name => { try { return fs.readFileSync(new URL(name, root), 'utf8').trim(); } catch { return null; } };
export const VERSION = JSON.parse(read('package.json')).version;
export const BUILD = read('DEPLOYED') || (() => { try { return execFileSync('git', ['describe', '--tags', '--always', '--dirty'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } })();
export const versionLabel = `Tabella ${VERSION}${BUILD && BUILD !== 'v' + VERSION ? ` (build ${BUILD})` : ''}`;
