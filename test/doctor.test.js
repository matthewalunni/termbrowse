import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aptPackages, aptHint, checkOnPath, checkSharedSignIns } from '../src/commands/doctor.js';
import { paths } from '../src/paths.js';
import { mergeIntoJar } from '../src/cookies.js';

test('aptPackages maps missing .so names to Debian packages, once each, and keeps unknown names', () => {
  const got = aptPackages([
    'libnss3.so', 'libnssutil3.so', 'libsmime3.so', 'libnspr4.so', 'libplc4.so',
    'libatk-1.0.so.0', 'libatk-bridge-2.0.so.0', 'libcups.so.2', 'libxkbcommon.so.0', 'libasound.so.2',
    'libcairo.so.2', 'libpango-1.0.so.0', 'libXdamage.so.1', 'libatspi.so.0', 'libgbm.so.1',
    'libXcomposite.so.1', 'libXrandr.so.2', 'libXfixes.so.3', 'libweird.so.9',
  ]);
  assert.deepEqual(got.packages, [
    'libnss3', 'libnspr4', 'libatk1.0-0t64', 'libatk-bridge2.0-0t64', 'libcups2t64', 'libxkbcommon0', 'libasound2t64',
    'libcairo2', 'libpango-1.0-0', 'libxdamage1', 'libatspi2.0-0t64', 'libgbm1', 'libxcomposite1', 'libxrandr2', 'libxfixes3',
  ]);
  assert.deepEqual(got.unknown, ['libweird.so.9']);
});

test('aptHint gives the install line and lists unknown libraries as-is', () => {
  assert.equal(aptHint(['libgbm.so.1', 'libnss3.so']), 'install with: sudo apt install libgbm1 libnss3');
  assert.equal(aptHint(['libgbm.so.1', 'libweird.so.9']), 'install with: sudo apt install libgbm1; no package known for: libweird.so.9');
  assert.equal(aptHint(['libweird.so.9']), 'no package known for: libweird.so.9');
});

test('checkOnPath finds an executable termbrowse on PATH and warns when there is none', async () => {
  const { mkdtemp, writeFile, chmod, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, delimiter } = await import('node:path');
  const empty = await mkdtemp(join(tmpdir(), 'tb-path-empty-'));
  const notExec = await mkdtemp(join(tmpdir(), 'tb-path-noexec-'));
  const good = await mkdtemp(join(tmpdir(), 'tb-path-good-'));
  try {
    await writeFile(join(notExec, 'termbrowse'), '#!/bin/sh\n');
    await chmod(join(notExec, 'termbrowse'), 0o644);
    await writeFile(join(good, 'termbrowse'), '#!/bin/sh\n');
    await chmod(join(good, 'termbrowse'), 0o755);
    const warn = ['warn', 'not found: the Claude Code plugin falls back to `npx -y termbrowse` (needs Node); to put it on PATH, npm i -g termbrowse or brew install matthewalunni/tap/termbrowse'];
    assert.deepEqual(await checkOnPath({ PATH: [empty, notExec].join(delimiter) }), warn);
    assert.deepEqual(await checkOnPath({}), warn);
    assert.deepEqual(await checkOnPath({ PATH: ['', empty, notExec, good].join(delimiter) }), ['ok', join(good, 'termbrowse')]);
  } finally {
    await Promise.all([empty, notExec, good].map((d) => rm(d, { recursive: true, force: true })));
  }
});

test('checkSharedSignIns: on with counts, on and empty, or off', async () => {
  const { mkdtemp, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const p = paths({ HOME: await mkdtemp(join(tmpdir(), 'tb-doc-')) });
  await mkdir(p.state, { recursive: true });
  const on = { agents: { shareCookies: true } };
  assert.deepEqual(await checkSharedSignIns(on, p), ['ok', 'on, nothing shared yet']);
  const c = (name, domain) => ({ name, value: '1', domain, path: '/', session: true, expires: -1 });
  await mergeIntoJar([c('a', '.example.com'), c('b', 'example.com'), c('c', 'other.org')], p);
  assert.deepEqual(await checkSharedSignIns(on, p), ['ok', 'on, 3 cookies for 2 sites']);
  assert.deepEqual(await checkSharedSignIns({ agents: { shareCookies: false } }, p), ['ok', 'off']);
});

test('checkSharedSignIns: an unreadable jar is reported on its own row; expired cookies are not counted', async () => {
  const { mkdtemp, mkdir, writeFile, chmod } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const p = paths({ HOME: await mkdtemp(join(tmpdir(), 'tb-doc2-')) });
  await mkdir(p.state, { recursive: true });
  const on = { agents: { shareCookies: true } };
  await writeFile(p.cookies, JSON.stringify({ version: 1, cookies: [
    { key: 'a', cookie: { name: 'a', value: '1', domain: 'a.com', path: '/', session: false, expires: 1 }, updatedAt: 0, previous: [] },
    { key: 'b', cookie: { name: 'b', value: '1', domain: 'b.com', path: '/', session: true, expires: -1 }, updatedAt: 0, previous: [] },
  ] }));
  assert.deepEqual(await checkSharedSignIns(on, p), ['ok', 'on, 1 cookie for 1 site']);
  if (process.getuid?.() !== 0) {
    await chmod(p.cookies, 0o000);
    const [status, detail] = await checkSharedSignIns(on, p);
    assert.equal(status, 'warn');
    assert.match(detail, /could not read/);
  }
});
