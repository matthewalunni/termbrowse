// Shared sign-ins: one cookie jar (<state>/cookies.json) for every Chrome termbrowse runs.
//
// The jar is only ever updated with what changed in a browser since termbrowse last looked at
// that browser (diff against a baseline), never with a browser's whole cookie list, so a browser
// still holding an old value it never changed can't overwrite a newer one. A browser that missed
// a push can still report an old value as a change; `previous` (hashes of each entry's last
// values) catches that.
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { withLock } from './registry.js';

const SEP = '\u0000';
const PREVIOUS_KEPT = 5;

export const cookieKey = (c) => [c.name, c.domain, c.path, JSON.stringify(c.partitionKey ?? null)].join(SEP);

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', '0.0.0.0']);
// Cookies are scoped by host, not port: localhost sessions from different apps would collide.
export function isLocalHost(domain) {
  const d = String(domain).replace(/^\./, '').toLowerCase();
  return d === 'localhost' || d.endsWith('.localhost') || LOOPBACK.has(d);
}

export const isExpired = (c, nowMs = Date.now()) => !c.session && c.expires > 0 && c.expires * 1000 <= nowMs;

export const shareable = (cookies, { shareLocal = false } = {}, nowMs = Date.now()) =>
  cookies.filter((c) => !isExpired(c, nowMs) && (shareLocal || !isLocalHost(c.domain)));

const ATTRS = ['value', 'expires', 'secure', 'httpOnly', 'sameSite', 'priority'];
const sameAttrs = (a, b) => ATTRS.every((k) => a[k] === b[k]);

// Cookies in `after` that are new or changed since `before`. Deletions are not reported.
export function diff(before, after) {
  const old = new Map(before.map((c) => [cookieKey(c), c]));
  return after.filter((c) => {
    const o = old.get(cookieKey(c));
    return !o || !sameAttrs(o, c);
  });
}

export const valueHash = (value) => createHash('sha256').update(String(value)).digest('hex');

const empty = () => ({ version: 1, cookies: [] });

function parseJar(text) {
  const d = JSON.parse(text);
  if (!d || typeof d !== 'object' || !Array.isArray(d.cookies)) throw new Error('not a cookie jar');
  return { version: 1, cookies: d.cookies.filter((e) => e && e.cookie && typeof e.key === 'string') };
}

// Missing or corrupt reads as empty. With quarantine (only under the lock) a corrupt file is
// moved aside, so it is kept once and the jar starts clean.
async function load(p, quarantine = false) {
  let text;
  try {
    text = await fs.readFile(p.cookies, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return empty();
    throw e;
  }
  try {
    return parseJar(text);
  } catch {
    if (quarantine) await fs.rename(p.cookies, `${p.cookies}.corrupt-${Date.now()}`).catch(() => {});
    return empty();
  }
}

async function save(jar, p) {
  const tmp = `${p.cookies}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(jar), { mode: 0o600 });
  await fs.chmod(tmp, 0o600);
  await fs.rename(tmp, p.cookies);
}

export const readJar = (p) => load(p);

// Read-modify-write under the registry lock. change(entries) returns the cookies it wrote.
const modify = (p, nowMs, change) =>
  withLock(p, async () => {
    const jar = await load(p, true);
    const live = jar.cookies.filter((e) => !isExpired(e.cookie, nowMs));
    const byKey = new Map(live.map((e) => [e.key, e]));
    const written = change(byKey);
    if (written.length || live.length !== jar.cookies.length) await save({ version: 1, cookies: [...byKey.values()] }, p);
    return written;
  });

export const mergeIntoJar = (changed, p, nowMs = Date.now()) =>
  modify(p, nowMs, (byKey) => {
    const written = [];
    for (const c of changed) {
      const key = cookieKey(c);
      const e = byKey.get(key);
      if (!e) {
        byKey.set(key, { key, cookie: c, updatedAt: nowMs, previous: [] });
      } else if (e.cookie.value === c.value) {
        if (sameAttrs(e.cookie, c)) continue;
        byKey.set(key, { ...e, cookie: c, updatedAt: nowMs });
      } else {
        const previous = Array.isArray(e.previous) ? e.previous : [];
        if (previous.includes(valueHash(c.value))) continue; // stale: a browser that missed a push
        byKey.set(key, { key, cookie: c, updatedAt: nowMs, previous: [...previous, valueHash(e.cookie.value)].slice(-PREVIOUS_KEPT) });
      }
      written.push(c);
    }
    return written;
  });

// Adds only keys the jar doesn't have (a profile's own sign-ins from before sharing).
export const seedJar = async (cookies, p, nowMs = Date.now()) =>
  (await modify(p, nowMs, (byKey) => {
    const added = [];
    for (const c of cookies) {
      const key = cookieKey(c);
      if (byKey.has(key)) continue;
      byKey.set(key, { key, cookie: c, updatedAt: nowMs, previous: [] });
      added.push(c);
    }
    return added;
  })).length;

export const clearJar = (p) =>
  withLock(p, () => fs.unlink(p.cookies).then(() => true, (e) => {
    if (e.code === 'ENOENT') return false;
    throw e;
  }));

export const jarCookies = async (p, { shareLocal = false } = {}) => shareable((await readJar(p)).cookies.map((e) => e.cookie), { shareLocal });
