// Shared sign-ins: one cookie jar (<state>/cookies.json) for every Chrome termbrowse runs.
//
// The jar is only ever updated with what changed in a browser since termbrowse last looked at
// that browser (diff against a baseline), never with a browser's whole cookie list, so a browser
// still holding an old value it never changed can't overwrite a newer one. A browser that missed
// a push can still report an old value as a change; `previous` (hashes of each entry's last
// values) catches that.
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { withLock, readRegistry } from './registry.js';
import { browserVersion, CdpSession } from './cdp.js';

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

// seen: what the reporting browser held before each change (key -> value), from its baseline.
// A value the jar has already replaced is stale, unless that browser had the jar's current value:
// then it really changed back (a toggle, a site reusing a token) and is kept.
export const mergeIntoJar = (changed, p, nowMs = Date.now(), seen = null) =>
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
        const inSync = seen?.get(key) === e.cookie.value;
        if (!inSync && previous.includes(valueHash(c.value))) continue; // stale: a browser that missed a push
        byKey.set(key, { key, cookie: c, updatedAt: nowMs, previous: [...previous, valueHash(e.cookie.value)].slice(-PREVIOUS_KEPT) });
      }
      written.push(c);
    }
    return written;
  });

// Adds only keys the jar doesn't have (a profile's own sign-ins); returns the cookies it added.
export const seedJar = (cookies, p, nowMs = Date.now()) =>
  modify(p, nowMs, (byKey) => {
    const added = [];
    for (const c of cookies) {
      const key = cookieKey(c);
      if (byKey.has(key)) continue;
      byKey.set(key, { key, cookie: c, updatedAt: nowMs, previous: [] });
      added.push(c);
    }
    return added;
  });

export const clearJar = (p) =>
  withLock(p, () => fs.unlink(p.cookies).then(() => true, (e) => {
    if (e.code === 'ENOENT') return false;
    throw e;
  }));

export const jarCookies = async (p, { shareLocal = false } = {}) => shareable((await readJar(p)).cookies.map((e) => e.cookie), { shareLocal });

// --- Chrome side: cookies over the browser-level CDP WebSocket ---

export const PUSH_TIMEOUT_MS = 2000;
export const LAUNCH_SYNC_MS = 3000;
export const STOP_SYNC_MS = 2000;
export const CDP_TIMEOUT_MS = 5000; // one browser call, connect included; a wedged Chrome is given up on

// Resolves when `promise` settles or after `ms`, whichever is first; never rejects.
export function withBudget(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(() => {}, () => {}),
    new Promise((r) => { timer = setTimeout(r, ms); }),
  ]).finally(() => clearTimeout(timer));
}

// Hard timeout: an open socket to a Chrome that never answers would otherwise outlive every
// budget, stall this sync's chain and keep the process from exiting.
async function withBrowser(port, fn) {
  let session = null;
  let timedOut = false;
  let timer;
  const work = (async () => {
    const wsUrl = (await browserVersion(port))?.webSocketDebuggerUrl;
    if (!wsUrl) throw new Error(`no browser on port ${port}`);
    const s = await CdpSession.connect(wsUrl);
    if (timedOut) {
      s.close();
      throw new Error('timed out');
    }
    session = s;
    return fn(s);
  })();
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Chrome on port ${port} timed out`));
    }, CDP_TIMEOUT_MS);
  });
  work.catch(() => {});
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    session?.close();
  }
}

export const readCookies = (port) => withBrowser(port, async (s) => (await s.send('Storage.getCookies')).cookies ?? []);

const PARAM_FIELDS = ['name', 'value', 'path', 'secure', 'httpOnly', 'sameSite', 'priority', 'sourceScheme', 'sourcePort', 'partitionKey'];

// A host-only cookie (domain without a leading dot) is set by url: given a domain, Chrome
// would make it a domain cookie (.example.com), a different cookie.
export function toCookieParam(c) {
  const param = {};
  for (const k of PARAM_FIELDS) if (c[k] !== undefined) param[k] = c[k];
  if (!c.session && c.expires !== undefined) param.expires = c.expires;
  if (String(c.domain).startsWith('.')) param.domain = c.domain;
  else param.url = `${c.secure ? 'https' : 'http'}://${c.domain}${c.path ?? '/'}`;
  return param;
}

// One call for all; if Chrome rejects the batch, one call per cookie, skipping the bad ones.
export async function applyCookies(port, cookies) {
  if (!cookies.length) return 0;
  const params = cookies.map(toCookieParam);
  return withBrowser(port, async (s) => {
    try {
      await s.send('Storage.setCookies', { cookies: params });
      return params.length;
    } catch {
      let set = 0;
      for (const c of params) {
        try {
          await s.send('Storage.setCookies', { cookies: [c] });
          set++;
        } catch {
          // Chrome refused this one (e.g. a __Host- cookie with a path)
        }
      }
      return set;
    }
  });
}

export const clearCookies = (port) => withBrowser(port, (s) => s.send('Storage.clearCookies'));

// Into every other registered Chrome, in parallel; a dead or slow one is skipped.
export async function pushToOthers(cookies, exceptPort, p) {
  if (!cookies.length) return;
  const others = (await readRegistry(p)).filter((e) => e.port !== exceptPort);
  await Promise.all(others.map((e) => withBudget(applyCookies(e.port, cookies), PUSH_TIMEOUT_MS)));
}

// One Chrome's link to the jar. Every method logs its own error and resolves.
//
// baseline: what this browser held when termbrowse last looked, or null when it doesn't know
// (a failed start or capture). With null, a sync starts over instead of diffing: diffing
// against nothing would send the profile's whole cookie list, old values included, to the jar.
export function createCookieSync({ port, p, shareLocal = false, log = () => {} }) {
  let baseline = null;
  let timer = null;
  let chain = Promise.resolve();
  const opts = { shareLocal };
  // Serialized: a sync while another runs waits for it.
  const run = (what, fn) => {
    const next = chain.then(fn).catch((err) => log(`${what}: ${err.message}`));
    chain = next;
    return next;
  };
  // Joins the browser to the jar: cookies only it has go into the jar (and to the others), then
  // the jar goes into it. `overwrite`: the jar's value also replaces a different one the browser
  // holds (a fresh launch, where the jar wins). Without it (starting over after a failure, or a
  // launch past its deadline, when the agent may already have signed in) only cookies the browser
  // lacks are added, checked against a fresh read. The baseline is the browser before the jar
  // went in, so its own later changes still show in the next diff.
  const begin = async ({ overwrite, deadline = Infinity }) => {
    baseline = null;
    let before = await readCookies(port);
    const added = await seedJar(shareable(before, opts), p);
    let jar = await jarCookies(p, opts);
    if (!overwrite || Date.now() > deadline) {
      if (overwrite) before = await readCookies(port); // late: the first call may have set some since
      const had = new Set(before.map(cookieKey));
      jar = jar.filter((c) => !had.has(cookieKey(c)));
    }
    await applyCookies(port, jar);
    baseline = before;
    await pushToOthers(added, port, p);
    return true;
  };
  const sync = () => run('syncing sign-ins', async () => {
    if (baseline === null) return begin({ overwrite: false });
    const current = await readCookies(port);
    const seen = new Map(baseline.map((c) => [cookieKey(c), c.value]));
    const written = await mergeIntoJar(shareable(diff(baseline, current), opts), p, Date.now(), seen);
    baseline = current;
    await pushToOthers(written, port, p);
  });
  return {
    // Resolves true once it finished (however late), false if it failed.
    start: ({ budgetMs = Infinity } = {}) => {
      const deadline = Date.now() + budgetMs;
      return run('loading shared sign-ins', () => begin({ overwrite: true, deadline })).then((ok) => ok === true);
    },
    capture: () => run('reading sign-ins', async () => {
      baseline = null;
      baseline = await readCookies(port);
    }),
    sync,
    every(ms) {
      clearInterval(timer);
      timer = setInterval(sync, ms);
      timer.unref?.();
    },
    stop({ timeoutMs }) {
      clearInterval(timer);
      timer = null;
      return timeoutMs > 0 ? withBudget(sync(), timeoutMs) : Promise.resolve();
    },
  };
}
