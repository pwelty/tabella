// SPDX-License-Identifier: AGPL-3.0-or-later
// Slows down password guessing against one account, whatever addresses the guesses come from. After five wrong
// passwords in a row for an email address, sign-in for that address pauses for a minute; each further wrong password
// doubles the pause, up to fifteen minutes. A correct password, or an hour without attempts, clears it. The same
// happens for addresses that have no account, so the pause reveals nothing about who has one.
// Kept in memory: a restart clears it, which is acceptable because the per-address rate limit still applies.
const FREE = 5, FIRST_PAUSE = 60_000, LONGEST = 15 * 60_000, FORGET = 60 * 60_000, MAX_TRACKED = 20_000;
const tries = new Map(); // email -> { fails, until, last }

const key = email => String(email || '').trim().toLowerCase().slice(0, 254);
// Seconds still to wait before this address may try again (0 when it may).
export function waitFor(email, now = Date.now()) {
  const t = tries.get(key(email));
  if (!t) return 0;
  if (now - t.last > FORGET) { tries.delete(key(email)); return 0; }
  return t.until > now ? Math.ceil((t.until - now) / 1000) : 0;
}
export function wrongPassword(email, now = Date.now()) {
  const k = key(email); if (!k) return;
  const t = tries.get(k) || { fails: 0, until: 0, last: now };
  t.fails++; t.last = now;
  if (t.fails >= FREE) t.until = now + Math.min(LONGEST, FIRST_PAUSE * 2 ** (t.fails - FREE));
  tries.set(k, t);
  if (tries.size > MAX_TRACKED) for (const [e, v] of tries) { if (now - v.last > FORGET || tries.size > MAX_TRACKED) tries.delete(e); if (tries.size <= MAX_TRACKED * 0.9) break; }
}
export const signedIn = email => { tries.delete(key(email)); };
export const pauseMessage = seconds => `Too many wrong passwords for this account. Try again in ${seconds >= 90 ? Math.ceil(seconds / 60) + ' minutes' : seconds >= 45 ? 'a minute' : seconds + ' seconds'}, or use “Forgot your password?”.`;
