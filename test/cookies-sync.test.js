// Cookie sync over CDP, against real headless Chromes (skip with TERMBROWSE_SKIP_CHROME=1).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { paths } from '../src/paths.js';
import { launchChrome, freePort } from '../src/chrome.js';
import { upsertEntry, removeEntry } from '../src/registry.js';
import { browserVersion, CdpSession } from '../src/cdp.js';
import {
  cookieKey, readJar, mergeIntoJar, toCookieParam, readCookies, applyCookies, createCookieSync,
} from '../src/cookies.js';
import { exitGuard } from './helpers/exit-guard.js';

const skip = process.env.TERMBROWSE_SKIP_CHROME === '1' ? 'TERMBROWSE_SKIP_CHROME=1' : false;

test('toCookieParam: host-only uses url, a domain cookie uses domain, a session cookie has no expires', () => {
  const host = toCookieParam({ name: 'a', value: '1', domain: 'example.com', path: '/x', secure: true, httpOnly: false, sameSite: 'Lax', session: true, expires: -1, priority: 'Medium' });
  assert.equal(host.url, 'https://example.com/x');
  assert.equal(host.domain, undefined);
  assert.equal('expires' in host, false);
  const dom = toCookieParam({ name: 'a', value: '1', domain: '.example.com', path: '/', secure: false, session: false, expires: 2_000_000_000 });
  assert.equal(dom.domain, '.example.com');
  assert.equal(dom.url, undefined);
  assert.equal(dom.expires, 2_000_000_000);
});

const tmp = await mkdtemp(join(tmpdir(), 'tb-csync-'));
const p = paths({ ...process.env, XDG_STATE_HOME: join(tmp, 'state') });
const chromes = [];
after(async () => {
  await Promise.all(chromes.map((c) => c.kill().catch(() => {})));
  await rm(tmp, { recursive: true, force: true });
});

let seq = 0;
async function chrome() {
  const id = `c${++seq}`;
  const c = await launchChrome({ profileDir: join(tmp, id), headless: true, background: false, windowSize: [400, 300], extraArgs: [] });
  chromes.push(c);
  await upsertEntry({ agentId: id, pid: c.pid, port: c.port, profileDir: join(tmp, id), kind: 'agent', startedAt: new Date().toISOString() }, p);
  return { id, port: c.port };
}

// Sets cookies straight through CDP, as a site would.
async function setRaw(port, cookies) {
  const s = await CdpSession.connect((await browserVersion(port)).webSocketDebuggerUrl);
  try {
    await s.send('Storage.setCookies', { cookies });
  } finally {
    s.close();
  }
}
const named = async (port, name) => (await readCookies(port)).find((c) => c.name === name);
const fresh = async () => {
  await rm(p.cookies, { force: true });
};

let A;
let B;
test('setup: two Chromes', { skip, timeout: 300_000 }, async () => {
  await mkdir(p.state, { recursive: true });
  A = await chrome();
  B = await chrome();
});

test('sync: a cookie set in A reaches the jar and B', { skip, timeout: 60_000 }, async () => {
  await fresh();
  const sync = createCookieSync({ port: A.port, p });
  await sync.start({});
  await setRaw(A.port, [{ name: 'sid', value: '1', url: 'https://example.com/', expires: Date.now() / 1000 + 3600 }]);
  await sync.sync();
  assert.ok((await readJar(p)).cookies.some((e) => e.cookie.name === 'sid' && e.cookie.value === '1'));
  assert.equal((await named(B.port, 'sid'))?.value, '1');
});

test('a host-only cookie keeps its key through a push', { skip, timeout: 60_000 }, async () => {
  const a = await named(A.port, 'sid');
  const b = await named(B.port, 'sid');
  assert.equal(b.domain, 'example.com');
  assert.equal(cookieKey(b), cookieKey(a));
});

test('a session cookie survives the round trip', { skip, timeout: 60_000 }, async () => {
  const sync = createCookieSync({ port: A.port, p });
  await sync.capture();
  await setRaw(A.port, [{ name: 'sess', value: 's1', url: 'https://example.com/' }]);
  await sync.sync();
  const b = await named(B.port, 'sess');
  assert.equal(b?.value, 's1');
  assert.equal(b.session, true);
});

test('a stale browser does not overwrite a newer jar value', { skip, timeout: 60_000 }, async () => {
  await fresh();
  await setRaw(B.port, [{ name: 'rot', value: 'v1', url: 'https://example.com/' }]);
  const syncB = createCookieSync({ port: B.port, p });
  await syncB.capture(); // baseline: v1
  await setRaw(B.port, [{ name: 'rot', value: 'v2', url: 'https://example.com/' }]); // a push B's wrapper never saw
  const v = (value) => ({ name: 'rot', value, domain: 'example.com', path: '/', secure: true, httpOnly: false, session: true, expires: -1 });
  await mergeIntoJar([v('v2')], p);
  await mergeIntoJar([v('v3')], p);
  await syncB.sync();
  assert.equal((await readJar(p)).cookies.find((e) => e.cookie.name === 'rot').cookie.value, 'v3');
  assert.notEqual((await named(A.port, 'rot'))?.value, 'v2');
});

test('one rejected cookie does not drop the batch', { skip, timeout: 60_000 }, async () => {
  const good = { name: 'good', value: '1', domain: 'example.com', path: '/', secure: true, session: true, expires: -1 };
  const bad = { name: '__Host-x', value: '1', domain: 'example.com', path: '/sub', secure: true, session: true, expires: -1 };
  assert.equal(await applyCookies(B.port, [good, bad]), 1);
  assert.equal((await named(B.port, 'good'))?.value, '1');
  assert.equal(await named(B.port, '__Host-x'), undefined);
});

test('a dead registered Chrome does not hold up the push', { skip, timeout: 60_000 }, async () => {
  const deadPort = await freePort();
  await upsertEntry({ agentId: 'dead', pid: process.pid, port: deadPort, profileDir: join(tmp, 'dead'), kind: 'agent', startedAt: new Date().toISOString() }, p);
  try {
    const sync = createCookieSync({ port: A.port, p });
    await sync.capture();
    await setRaw(A.port, [{ name: 'late', value: '1', url: 'https://example.com/' }]);
    const t0 = Date.now();
    await sync.sync();
    assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`);
    assert.equal((await named(B.port, 'late'))?.value, '1');
  } finally {
    await removeEntry('dead', p);
  }
});

test('localhost cookies are not shared by default', { skip, timeout: 60_000 }, async () => {
  await fresh();
  const sync = createCookieSync({ port: A.port, p });
  await sync.capture();
  await setRaw(A.port, [{ name: 'dev', value: '1', url: 'http://localhost/' }]);
  await sync.sync();
  assert.equal((await readJar(p)).cookies.some((e) => e.cookie.name === 'dev'), false);
  assert.equal(await named(B.port, 'dev'), undefined);
  const local = createCookieSync({ port: A.port, p, shareLocal: true });
  await local.capture();
  await setRaw(A.port, [{ name: 'dev', value: '2', url: 'http://localhost/' }]);
  await local.sync();
  assert.equal((await named(B.port, 'dev'))?.value, '2');
});

test("start adds the browser's own new cookies to the jar and pushes them; the jar wins a conflict", { skip, timeout: 60_000 }, async () => {
  await fresh();
  await mergeIntoJar([{ name: 'both', value: 'jar', domain: 'seed.example', path: '/', secure: true, httpOnly: false, session: true, expires: -1 }], p);
  await setRaw(A.port, [{ name: 'own', value: '1', url: 'https://seed.example/' }, { name: 'both', value: 'browser', url: 'https://seed.example/' }]);
  await createCookieSync({ port: A.port, p }).start({});
  const jar = Object.fromEntries((await readJar(p)).cookies.map((e) => [e.cookie.name, e.cookie.value]));
  assert.equal(jar.own, '1');
  assert.equal(jar.both, 'jar');
  assert.equal((await named(A.port, 'both'))?.value, 'jar');
  assert.equal((await named(B.port, 'own'))?.value, '1', 'pushed to the others');
});

test('start applies the jar to the browser', { skip, timeout: 60_000 }, async () => {
  await fresh();
  await mergeIntoJar([{ name: 'fromjar', value: 'j', domain: 'jar.example', path: '/', secure: true, httpOnly: false, session: true, expires: -1 }], p);
  await createCookieSync({ port: B.port, p }).start({});
  assert.equal((await named(B.port, 'fromjar'))?.value, 'j');
});

test('errors are logged once and the call resolves', { skip, timeout: 30_000 }, async () => {
  const logs = [];
  const sync = createCookieSync({ port: await freePort(), p, log: (m) => logs.push(m) });
  await sync.start({});
  await sync.sync();
  assert.equal(logs.length, 2);
});

exitGuard();
