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
  assert.equal(await seedJar([ck({ value: 'v0' }), ck({ name: 'y' })], p), 1);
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
    await withBudget(sync.start({ seed: true }), LAUNCH_SYNC_MS);
    assert.ok(Date.now() - t0 < LAUNCH_SYNC_MS + 500, `took ${Date.now() - t0} ms`);
  } finally {
    await fake.close();
  }
});
