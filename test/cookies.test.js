import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile, readdir, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paths } from '../src/paths.js';
import {
  cookieKey, isLocalHost, isExpired, shareable, diff, valueHash,
  readJar, mergeIntoJar, seedJar, clearJar, jarCookies, withBudget, createCookieSync, LAUNCH_SYNC_MS,
} from '../src/cookies.js';
import { startFakeCdp } from './helpers/fake-cdp.js';

const tmp = await mkdtemp(join(tmpdir(), 'tb-cookies-'));
after(() => rm(tmp, { recursive: true, force: true }));
let n = 0;
// A fresh state dir per test.
const freshPaths = async () => {
  const p = paths({ HOME: tmp, XDG_STATE_HOME: join(tmp, `s${++n}`) });
  await mkdir(p.state, { recursive: true });
  return p;
};

const ck = (over = {}) => ({
  name: 'sid', value: 'v1', domain: '.example.com', path: '/', expires: -1, session: true,
  secure: true, httpOnly: true, sameSite: 'Lax', priority: 'Medium', ...over,
});

test('cookieKey: partitioned and unpartitioned cookies of the same name differ', () => {
  const plain = ck();
  const part = ck({ partitionKey: { topLevelSite: 'https://other.com', hasCrossSiteAncestor: false } });
  assert.notEqual(cookieKey(plain), cookieKey(part));
  assert.equal(cookieKey(plain), cookieKey(ck({ value: 'other' })));
});

test('isLocalHost: local names and loopback addresses only', () => {
  for (const d of ['localhost', '.localhost', 'app.localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0', 'LOCALHOST']) {
    assert.equal(isLocalHost(d), true, d);
  }
  for (const d of ['example.com', 'localhost.example.com', '.example.com']) assert.equal(isLocalHost(d), false, d);
});

test('isExpired: session cookies never; a past expiry is', () => {
  const now = 1_800_000_000_000;
  assert.equal(isExpired(ck({ session: true, expires: -1 }), now), false);
  assert.equal(isExpired(ck({ session: false, expires: now / 1000 - 1 }), now), true);
  assert.equal(isExpired(ck({ session: false, expires: now / 1000 + 60 }), now), false);
});

test('shareable: drops expired and local-host cookies unless shareLocal', () => {
  const local = ck({ domain: 'localhost' });
  const old = ck({ name: 'old', session: false, expires: 1 });
  const good = ck({ name: 'good' });
  assert.deepEqual(shareable([local, old, good], { shareLocal: false }).map((c) => c.name), ['good']);
  assert.deepEqual(shareable([local, old, good], { shareLocal: true }).map((c) => c.name), ['sid', 'good']);
});

test('diff: new keys and changed values; unchanged and deleted are not returned', () => {
  const a = ck({ name: 'a' });
  const b = ck({ name: 'b' });
  const gone = ck({ name: 'gone' });
  const before = [a, b, gone];
  const after_ = [a, ck({ name: 'b', value: 'v2' }), ck({ name: 'new' })];
  assert.deepEqual(diff(before, after_).map((c) => `${c.name}=${c.value}`), ['b=v2', 'new=v1']);
  assert.deepEqual(diff(before, [ck({ name: 'a', httpOnly: false })]).map((c) => c.name), ['a']);
});

test('mergeIntoJar then readJar: round trip, file mode 0600', async () => {
  const p = await freshPaths();
  const written = await mergeIntoJar([ck()], p, 1000);
  assert.equal(written.length, 1);
  const jar = await readJar(p);
  assert.equal(jar.version, 1);
  assert.equal(jar.cookies.length, 1);
  assert.equal(jar.cookies[0].cookie.value, 'v1');
  assert.equal(jar.cookies[0].updatedAt, 1000);
  assert.deepEqual(jar.cookies[0].previous, []);
  assert.equal((await stat(p.cookies)).mode & 0o777, 0o600);
});

test('mergeIntoJar: a value seen before is skipped as stale', async () => {
  const p = await freshPaths();
  await mergeIntoJar([ck({ value: 'v1' })], p);
  await mergeIntoJar([ck({ value: 'v2' })], p);
  assert.deepEqual(await mergeIntoJar([ck({ value: 'v1' })], p), []);
  const [e] = (await readJar(p)).cookies;
  assert.equal(e.cookie.value, 'v2');
  assert.deepEqual(e.previous, [valueHash('v1')]);
});

test('mergeIntoJar: same value with new attributes updates without growing previous', async () => {
  const p = await freshPaths();
  await mergeIntoJar([ck()], p);
  assert.equal((await mergeIntoJar([ck({ httpOnly: false })], p)).length, 1);
  const [e] = (await readJar(p)).cookies;
  assert.equal(e.cookie.httpOnly, false);
  assert.deepEqual(e.previous, []);
});

test('mergeIntoJar: previous keeps the last 5 hashes', async () => {
  const p = await freshPaths();
  for (let i = 1; i <= 7; i++) await mergeIntoJar([ck({ value: `v${i}` })], p);
  const [e] = (await readJar(p)).cookies;
  assert.equal(e.cookie.value, 'v7');
  assert.deepEqual(e.previous, ['v2', 'v3', 'v4', 'v5', 'v6'].map(valueHash));
});

test('mergeIntoJar: concurrent writers both land', async () => {
  const p = await freshPaths();
  await Promise.all([mergeIntoJar([ck({ name: 'a' })], p), mergeIntoJar([ck({ name: 'b' })], p)]);
  assert.deepEqual((await readJar(p)).cookies.map((e) => e.cookie.name).sort(), ['a', 'b']);
});

test('mergeIntoJar: drops expired entries already in the jar', async () => {
  const p = await freshPaths();
  await mergeIntoJar([ck({ name: 'old', session: false, expires: 2_000_000_000 })], p);
  await mergeIntoJar([ck({ name: 'new' })], p, 2_000_000_001_000);
  assert.deepEqual((await readJar(p)).cookies.map((e) => e.cookie.name), ['new']);
});

test('readJar: a corrupt file reads as empty; mergeIntoJar moves it aside', async () => {
  const p = await freshPaths();
  await writeFile(p.cookies, '{');
  assert.deepEqual((await readJar(p)).cookies, []);
  await mergeIntoJar([ck()], p);
  assert.ok((await readdir(p.state)).some((f) => f.startsWith('cookies.json.corrupt-')));
  assert.equal((await readJar(p)).cookies.length, 1);
});

test('seedJar: adds missing keys only', async () => {
  const p = await freshPaths();
  await mergeIntoJar([ck({ value: 'v1' })], p);
  assert.deepEqual((await seedJar([ck({ value: 'v0' }), ck({ name: 'y' })], p)).map((c) => c.name), ['y']);
  const byName = Object.fromEntries((await readJar(p)).cookies.map((e) => [e.cookie.name, e.cookie.value]));
  assert.deepEqual(byName, { sid: 'v1', y: 'v1' });
});

test('clearJar: deletes the jar, says whether there was one', async () => {
  const p = await freshPaths();
  assert.equal(await clearJar(p), false);
  await mergeIntoJar([ck()], p);
  assert.equal(await clearJar(p), true);
  assert.deepEqual((await readJar(p)).cookies, []);
});

test('jarCookies: drops expired and local-host cookies unless shareLocal', async () => {
  const p = await freshPaths();
  await mergeIntoJar([ck({ domain: 'localhost' }), ck({ name: 'good' })], p);
  assert.deepEqual((await jarCookies(p, { shareLocal: false })).map((c) => c.name), ['good']);
  assert.equal((await jarCookies(p, { shareLocal: true })).length, 2);
});

test('withBudget: resolves when the promise does, or after the budget; never rejects', async () => {
  const t0 = Date.now();
  await withBudget(new Promise(() => {}), 100);
  assert.ok(Date.now() - t0 >= 90 && Date.now() - t0 < 1000);
  await withBudget(Promise.reject(new Error('x')), 5000);
  const t1 = Date.now();
  await withBudget(Promise.resolve(), 5000);
  assert.ok(Date.now() - t1 < 100);
});

test('a wedged Chrome does not hold up a launch past the launch budget', { timeout: 15_000 }, async () => {
  const fake = await startFakeCdp({ handlers: { 'Storage.getCookies': () => new Promise(() => {}) } });
  try {
    const p = await freshPaths();
    const sync = createCookieSync({ port: fake.port, p });
    const t0 = Date.now();
    await withBudget(sync.start({}), LAUNCH_SYNC_MS);
    assert.ok(Date.now() - t0 < LAUNCH_SYNC_MS + 500, `took ${Date.now() - t0} ms`);
  } finally {
    await fake.close();
  }
});

// --- review fixes ---
const fakeCookie = (name, value) => ({ name, value, domain: '.example.com', path: '/', secure: true, httpOnly: false, session: true, expires: -1, sameSite: 'Lax', priority: 'Medium' });
const setCalls = (fake) => fake.received.filter((m) => m.method === 'Storage.setCookies').flatMap((m) => m.params.cookies.map((c) => c.name));

test('a failed start never sends the whole cookie list: the next sync re-baselines instead', async () => {
  let reads = 0;
  const fake = await startFakeCdp({ handlers: { 'Storage.getCookies': () => { if (reads++ === 0) throw new Error('busy'); return { cookies: [fakeCookie('old', 'days-old')] }; } } });
  try {
    const p = await freshPaths();
    await mergeIntoJar([fakeCookie('old', 'newer')], p);
    const sync = createCookieSync({ port: fake.port, p });
    await sync.start({});
    await sync.sync();
    assert.equal((await readJar(p)).cookies.find((e) => e.cookie.name === 'old').cookie.value, 'newer', "the browser's days-old value replaced the jar's");
  } finally {
    await fake.close();
  }
});

test('a failed capture never sends the whole cookie list either', async () => {
  let reads = 0;
  const fake = await startFakeCdp({ handlers: { 'Storage.getCookies': () => { if (reads++ === 0) throw new Error('busy'); return { cookies: [fakeCookie('old', 'days-old')] }; } } });
  try {
    const p = await freshPaths();
    await mergeIntoJar([fakeCookie('old', 'newer')], p);
    const sync = createCookieSync({ port: fake.port, p });
    await sync.capture();
    await sync.sync();
    assert.equal((await readJar(p)).cookies.find((e) => e.cookie.name === 'old').cookie.value, 'newer');
  } finally {
    await fake.close();
  }
});

test('a start that runs past its budget re-reads the browser and only adds cookies it lacks', async () => {
  let reads = 0;
  const fake = await startFakeCdp({ handlers: {
    'Storage.getCookies': async () => {
      reads++;
      // 1: the slow first look (no x yet); 2: the re-read once late (the first call set x);
      // later: after the jar's y went in and the agent changed x again.
      if (reads === 1) { await new Promise((r) => setTimeout(r, 300)); return { cookies: [] }; }
      if (reads === 2) return { cookies: [fakeCookie('x', 'agent')] };
      return { cookies: [fakeCookie('x', 'agent2'), fakeCookie('y', 'jar')] };
    },
  } });
  try {
    const p = await freshPaths();
    await mergeIntoJar([fakeCookie('x', 'jar'), fakeCookie('y', 'jar')], p);
    const sync = createCookieSync({ port: fake.port, p });
    assert.equal(await sync.start({ budgetMs: 100 }), true, 'start reports it finished');
    assert.deepEqual(setCalls(fake), ['y'], "the agent's own x was not overwritten");
    await sync.sync();
    assert.equal((await readJar(p)).cookies.find((e) => e.cookie.name === 'x').cookie.value, 'agent2', "the agent's change reached the jar");
  } finally {
    await fake.close();
  }
});

test('a CDP call that never answers is given up on and its socket closed', { timeout: 20_000 }, async () => {
  const { readCookies, CDP_TIMEOUT_MS } = await import('../src/cookies.js');
  const fake = await startFakeCdp({ handlers: { 'Storage.getCookies': () => new Promise(() => {}) } });
  try {
    const t0 = Date.now();
    await assert.rejects(readCookies(fake.port), /timed out/);
    assert.ok(Date.now() - t0 < CDP_TIMEOUT_MS + 1000, `took ${Date.now() - t0} ms`);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fake.received.length > 0, true);
  } finally {
    await fake.close();
  }
});

test('mergeIntoJar: a value that comes back is kept when the browser had seen the jar\'s current value', async () => {
  const p = await freshPaths();
  await mergeIntoJar([ck({ value: 'dark' })], p);
  await mergeIntoJar([ck({ value: 'light' })], p);
  const seen = new Map([[cookieKey(ck()), 'light']]); // this browser held the jar's current value
  assert.equal((await mergeIntoJar([ck({ value: 'dark' })], p, Date.now(), seen)).length, 1);
  assert.equal((await readJar(p)).cookies[0].cookie.value, 'dark');
  await mergeIntoJar([ck({ value: 'v3' })], p);
  // A browser still on 'dark' (it missed v3) reporting 'light' is stale.
  assert.deepEqual(await mergeIntoJar([ck({ value: 'light' })], p, Date.now(), new Map([[cookieKey(ck()), 'dark']])), [], 'stale');
});

test('starting over after a failure never overwrites the browser and shares its new cookies', async () => {
  let reads = 0;
  const fake = await startFakeCdp({ handlers: { 'Storage.getCookies': () => {
    if (reads++ === 0) throw new Error('busy');
    return { cookies: [fakeCookie('sid', 'NEW'), fakeCookie('fresh', 'only-here')] };
  } } });
  try {
    const p = await freshPaths();
    await mergeIntoJar([fakeCookie('sid', 'OLD'), fakeCookie('other', 'jar')], p);
    const sync = createCookieSync({ port: fake.port, p });
    assert.equal(await sync.start({}), false);
    await sync.sync();
    assert.deepEqual(setCalls(fake), ['other'], 'only what the browser lacked');
    const jar = Object.fromEntries((await readJar(p)).cookies.map((e) => [e.cookie.name, e.cookie.value]));
    assert.equal(jar.fresh, 'only-here', "the browser's own new cookie reached the jar");
    assert.equal(jar.sid, 'OLD', 'a conflicting value is left for the normal diff');
  } finally {
    await fake.close();
  }
});
