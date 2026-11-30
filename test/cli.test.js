import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeUrl, runBrowse } from '../src/commands/browse.js';
import { resolveTarget } from '../src/pageops.js';
import { kindOfPort, runView } from '../src/commands/view.js';
import { mergeIntoJar, readJar, readCookies, applyCookies } from '../src/cookies.js';
import { LOGIN_SYNC_MS } from '../src/commands/login.js';
import { runLogin } from '../src/commands/login.js';
import { browserVersion, listTargets, CdpSession } from '../src/cdp.js';
import { freePort, launchChrome } from '../src/chrome.js';
import { kittyQuery } from '../src/kitty.js';
import { paths } from '../src/paths.js';
import { upsertEntry, removeEntry, readRegistry } from '../src/registry.js';
import { startFakeCdp } from './helpers/fake-cdp.js';
import { runViewer } from '../src/viewer.js';
import { exitGuard } from './helpers/exit-guard.js';

const BIN = fileURLToPath(new URL('../bin/termbrowse.js', import.meta.url));
const skip = process.env.TERMBROWSE_SKIP_CHROME === '1' ? 'TERMBROWSE_SKIP_CHROME=1' : false;

// Isolated state and config, also for the in-process runBrowse test (launchChrome reads
// process.env). HOME, and so the Chrome for Testing download cache, stays real.
const tmp = await mkdtemp(join(tmpdir(), 'tb-cli-'));
const hookOut = join(tmp, 'hook.out');
process.env.XDG_STATE_HOME = join(tmp, 'state');
process.env.XDG_CONFIG_HOME = join(tmp, 'config');
process.env.HOOKOUT = hookOut;
for (const k of ['TERMBROWSE_CONFIG', 'TERMBROWSE_AGENT', 'TERMBROWSE_ASSUME_KITTY', 'HC_TERMINAL_ID', 'KITTY_WINDOW_ID', 'TERM_PROGRAM']) delete process.env[k];
process.env.TERM = 'dumb';
const env = { ...process.env };
const p = paths(env);
await mkdir(join(tmp, 'config', 'termbrowse'), { recursive: true });
await writeFile(p.config, '[chrome]\nheadless = true\n\n[hooks]\non_launch = "echo $TERMBROWSE_KIND [$TERMBROWSE_AGENT] > $HOOKOUT"\n');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(50);
  }
}

// Fake Kitty terminal (as in viewer.test.js): answers the Kitty query and the size queries.
function fakeTerm({ replyDelayMs = 0, kitty = true } = {}) {
  const ESC = '\x1b';
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 80;
  stdout.rows = 24;
  let out = '';
  stdout.on('data', (d) => { out += d; });
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = (v) => { stdin.isRaw = v; return stdin; };
  const write = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    const s = String(chunk);
    if (s.includes(kittyQuery())) setTimeout(() => stdin.write(kitty ? `${ESC}_Gi=31;OK${ESC}\\${ESC}[?62;c` : `${ESC}[?62;c`), replyDelayMs);
    else if (s.includes(`${ESC}[16t`)) setImmediate(() => stdin.write(`${ESC}[6;20;10t${ESC}[4;480;800t${ESC}[?62;c`));
    return write(chunk, ...rest);
  };
  const stderr = new PassThrough();
  let err = '';
  stderr.on('data', (d) => { err += d; });
  return { stdin, stdout, stderr, env, signals: new EventEmitter(), out: () => out, err: () => err };
}

const children = [];
after(async () => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  // Any Chrome a run left behind (its process group), before its profile goes with tmp.
  for (const e of await readRegistry(p).catch(() => [])) {
    try { process.kill(-e.pid, 'SIGKILL'); } catch {}
  }
  await rm(tmp, { recursive: true, force: true });
});

// Whether a promise settles within ms.
const settles = (promise, ms) => Promise.race([promise.then(() => true, () => true), sleep(ms).then(() => false)]);

// Ends a run (browse, login) that its test left running because an assertion failed before the
// test signalled it. Left running, its viewer's CDP sockets and its Chrome keep this file's
// process alive after the last test, and the whole suite hangs. So: the signal a user would send,
// repeated in case the run had not attached its handlers yet, then its Chrome killed outright.
async function endRun({ signals, result, signal = 'SIGTERM', chromePid }) {
  for (let i = 0; i < 20; i++) {
    if (await settles(result, i === 0 ? 0 : 1000)) return;
    signals.emit(signal, signal);
  }
  if (await settles(result, 1000)) return;
  const pid = await chromePid?.();
  if (pid) try { process.kill(-pid, 'SIGKILL'); } catch {}
}

function run(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

const alive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

// A live process standing in for a Chrome (registry entries need a live pid), leading its own group.
function fakeChrome() {
  const c = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  children.push(c);
  return c;
}

test('normalizeUrl adds a scheme where one is missing', () => {
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeUrl('localhost'), 'http://localhost');
  assert.equal(normalizeUrl('127.0.0.1:8080/x'), 'http://127.0.0.1:8080/x');
  assert.equal(normalizeUrl('example.com'), 'https://example.com');
  assert.equal(normalizeUrl('example.com:8443/a'), 'https://example.com:8443/a');
  assert.equal(normalizeUrl('file:///x'), 'file:///x');
  assert.equal(normalizeUrl('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeUrl('about:blank'), 'about:blank');
});

test('resolveTarget opens files on disk as file:// and leaves the rest to normalizeUrl', async () => {
  const dir = join(tmp, 'pages dir');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'example.html'), '<h1>hi</h1>');
  await writeFile(join(dir, 'README'), 'x');
  const opts = { cwd: dir, home: tmp };
  const fileUrl = 'file://' + encodeURI(join(dir, 'example.html'));
  assert.equal(resolveTarget('example.html', opts), fileUrl);
  assert.equal(resolveTarget('./example.html', opts), fileUrl);
  assert.equal(resolveTarget(join(dir, 'example.html'), opts), fileUrl);
  assert.equal(resolveTarget('~/pages dir/example.html', opts), fileUrl);
  assert.equal(resolveTarget('README', opts), 'file://' + encodeURI(join(dir, 'README')));
  assert.equal(resolveTarget('.', opts), 'file://' + encodeURI(dir));
  // Not on disk: a site, unless it is written as a path.
  assert.equal(resolveTarget('example.com', opts), 'https://example.com');
  assert.equal(resolveTarget('localhost:3000', opts), 'http://localhost:3000');
  assert.equal(resolveTarget('file:///x', opts), 'file:///x');
  assert.equal(resolveTarget('example.com/docs/index.html', opts), 'https://example.com/docs/index.html');
  assert.equal(resolveTarget('localhost:3000/page.html', opts), 'http://localhost:3000/page.html');
  // stat errors other than ENOENT (ENAMETOOLONG, ENOTDIR) mean "not on disk", not a crash
  assert.equal(resolveTarget(`example.com/${'q'.repeat(300)}`, opts), `https://example.com/${'q'.repeat(300)}`);
  assert.throws(() => resolveTarget('README/x.html', opts), /no such file: README\/x\.html/);
  assert.throws(() => resolveTarget('pages/missing.html', opts), /no such file/);
  // An anchor or query after a file name stays on the file:// URL.
  assert.equal(resolveTarget('example.html#totals', opts), `${fileUrl}#totals`);
  assert.equal(resolveTarget('./example.html?tab=2#x', opts), `${fileUrl}?tab=2#x`);
  assert.equal(resolveTarget('~/pages dir/example.html#a', opts), `${fileUrl}#a`);
  await writeFile(join(dir, 'odd#name.html'), 'x'); // a name with # in it is still that file
  assert.equal(resolveTarget('odd#name.html', opts), 'file://' + encodeURI(join(dir, 'odd')) + '%23name.html');
  assert.throws(() => resolveTarget('missing.html#a', opts), /no such file: missing\.html#a/);
  assert.equal(resolveTarget('example.com/a.html#x', opts), 'https://example.com/a.html#x');
  for (const missing of ['missing.html', 'page.htm', './x', '../x', '/nope/x', '~/nope']) {
    assert.throws(() => resolveTarget(missing, opts), new RegExp(`no such file: ${missing.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`));
  }
});

test('a local file argument is browsed; a missing one fails before any Chrome starts', async () => {
  const page = join(tmp, 'local.html');
  await writeFile(page, '<h1>hi</h1>');
  assert.match((await run([page])).stderr, /doesn't support Kitty graphics/);
  const r = await run(['nope.html']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'termbrowse: no such file: nope.html\n');
});

test('login --reset with a missing file fails before removing the starter profile', async () => {
  const loginEnv = { ...env, XDG_STATE_HOME: join(tmp, 'login-reset-state') };
  const lp = paths(loginEnv);
  await mkdir(lp.starter, { recursive: true });
  await writeFile(join(lp.starter, 'keep'), 'x');
  await assert.rejects(runLogin(['--reset', './pgae.html'], { stdout: new PassThrough(), stderr: new PassThrough(), env: loginEnv }), /no such file: \.\/pgae\.html/);
  assert.ok(await stat(join(lp.starter, 'keep')));
});

test('view with both --port and --agent is a usage error', async () => {
  const r = await run(['view', '--port', '9222', '--agent', 'a']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Usage/);
});

test('view with neither --port nor --agent is a usage error', async () => {
  const r = await run(['view']);
  assert.equal(r.code, 2);
});

test('view --agent with no live browser explains and exits 1', async () => {
  const r = await run(['view', '--agent', 'nobody']);
  assert.equal(r.code, 1);
  assert.equal(r.stderr, "termbrowse: no browser for agent nobody (it starts on the agent's first browser action)\n");
});

test('agents --json prints [] with empty state', async () => {
  const r = await run(['agents', '--json']);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), []);
});

test('agents lists live entries with their first page URL, - when unreachable', async () => {
  const cdp = await startFakeCdp();
  const a = fakeChrome();
  const b = fakeChrome();
  try {
    await upsertEntry({ agentId: 'alpha', pid: a.pid, port: cdp.port, profileDir: '/x', kind: 'agent' }, p);
    await upsertEntry({ agentId: 'standalone-1', pid: b.pid, port: 1, profileDir: '/y', kind: 'standalone' }, p);
    const r = await run(['agents']);
    assert.equal(r.code, 0);
    const lines = r.stdout.trimEnd().split('\n').map((l) => l.trim().split(/\s+/));
    assert.deepEqual(lines[0], ['AGENT', 'KIND', 'PORT', 'PID', 'URL']);
    assert.deepEqual(lines[1], ['alpha', 'agent', String(cdp.port), String(a.pid), 'https://example.com/']);
    assert.deepEqual(lines[2], ['standalone-1', 'standalone', '1', String(b.pid), '-']);
    const j = await run(['agents', '--json']);
    assert.deepEqual(JSON.parse(j.stdout).map((e) => [e.agentId, e.url]), [['alpha', 'https://example.com/'], ['standalone-1', null]]);
  } finally {
    await cdp.close();
    a.kill('SIGKILL');
    b.kill('SIGKILL');
  }
});

test('stop --agent kills that Chrome and removes its entry; --all stops the rest', async () => {
  const a = fakeChrome();
  const b = fakeChrome();
  const startedAt = new Date(Date.now() + 1000).toISOString(); // recorded after the process started
  await upsertEntry({ agentId: 'one', pid: a.pid, port: 1, profileDir: '/x', kind: 'agent', startedAt }, p);
  await upsertEntry({ agentId: 'two', pid: b.pid, port: 2, profileDir: '/y', kind: 'agent', startedAt }, p);

  let r = await run(['stop', '--agent', 'one']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, new RegExp(`stopped one \\(pid ${a.pid}, port 1\\)`));
  assert.equal(alive(a.pid) && a.exitCode === null, false);
  assert.deepEqual((await readRegistry(p)).map((e) => e.agentId), ['two']);

  r = await run(['stop', '--agent', 'one']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /no browser for agent one/);

  r = await run(['stop', '--all']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /stopped two/);
  assert.deepEqual(await readRegistry(p), []);

  r = await run(['stop', '--all']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /nothing to stop/);
});

test('stop does not kill a pid it cannot confirm is still that Chrome', async () => {
  const a = fakeChrome(); // started after the entry says its Chrome did, and the port is dead
  await upsertEntry({ agentId: 'reused', pid: a.pid, port: 1, profileDir: '/x', kind: 'agent', startedAt: new Date(Date.now() - 3600_000).toISOString() }, p);
  const r = await run(['stop', '--agent', 'reused']);
  await sleep(300);
  assert.equal(alive(a.pid) && a.exitCode === null, true, 'unrelated process was killed');
  assert.match(r.stderr, new RegExp(`not killing pid ${a.pid}`));
  assert.equal(await (await import('../src/registry.js')).findEntry('reused', p), null, 'entry kept');
});

test('stop needs exactly one of --agent and --all', async () => {
  assert.equal((await run(['stop'])).code, 2);
  assert.equal((await run(['stop', '--agent', 'x', '--all'])).code, 2);
});

test('doctor prints a Node line that is ok', async () => {
  const r = await run(['doctor']);
  const node = r.stdout.split('\n').find((l) => /\bNode\b/.test(l));
  assert.ok(node, r.stdout);
  assert.match(node, /\bok\b/);
});

test('doctor fails on a config that does not parse', async () => {
  const r = await run(['doctor'], { TERMBROWSE_CONFIG: fileURLToPath(new URL('../package.json', import.meta.url)) });
  assert.equal(r.code, 1);
  assert.match(r.stdout.split('\n').find((l) => /config/i.test(l)), /\bfail\b/);
});

test('doctor reports a known Kitty terminal without querying', async () => {
  const r = await run(['doctor'], { TERMBROWSE_ASSUME_KITTY: '1' });
  assert.match(r.stdout.split('\n').find((l) => /Kitty/.test(l)), /ok \(known terminal: TERMBROWSE_ASSUME_KITTY\)/);
});

test('a bare argument is a URL to browse (refused here: not a terminal, before any Chrome starts)', async () => {
  const r = await run(['example.com']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /doesn't support Kitty graphics/);
  assert.deepEqual(await readRegistry(p), []);
});

test('a bare word that cannot be a URL is an unknown command, not a page to open', async () => {
  const r = await run(['agnets']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /^termbrowse: unknown command agnets\n/);
  assert.match(r.stderr, /Usage/);
  // localhost is a URL (refused here only because this is not a terminal)
  assert.match((await run(['localhost'])).stderr, /doesn't support Kitty graphics/);
});

test('Node older than 22 is refused with a clear message', async () => {
  const fake = "data:text/javascript,Object.defineProperty(process.versions,'node',{value:'20.19.2'})";
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', fake, BIN, 'agents'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code) => resolve({ code, stderr }));
  });
  assert.equal(r.code, 1);
  assert.equal(r.stderr, 'termbrowse: needs Node 22 or newer (this is 20.19.2)\n');
});

test('unknown options and extra arguments after the URL are usage errors', async () => {
  assert.equal((await run(['--bogus'])).code, 2);
  assert.equal((await run(['example.com', 'more'])).code, 2);
  assert.equal((await run(['agents', '--nope'])).code, 2);
});

test('browse: a terminal without Kitty graphics exits 2 before any Chrome or profile', async () => {
  const pid = fakeChrome().pid;
  const t = fakeTerm({ kitty: false });
  const logsBefore = await readdir(p.logs).catch(() => []);
  const code = await runBrowse('example.com', { ...t, pid });
  assert.equal(code, 2);
  assert.match(t.err(), /doesn't support Kitty graphics/);
  assert.deepEqual(await readdir(p.logs).catch(() => []), logsBefore, 'no Chrome was started (it would leave a log)');
  await assert.rejects(stat(join(p.profiles, `standalone-${pid}`)));
  assert.deepEqual(await readRegistry(p), []);
  assert.equal(t.signals.listenerCount('SIGTERM'), 0);
});

// A Kitty image, as the viewer draws a frame (the Kitty support query, which runBrowse also
// writes before any Chrome starts, contains \x1b_G too, so that alone proves nothing).
const FRAME = '\x1b_Ga=T';

// onViewer(t) runs as soon as runBrowse has handed over to the viewer (synchronously, while the
// viewer is in its startup). Tests that signal the run must do it from there or once a frame is
// drawn: the registry entry is readable a moment before runBrowse checks for a signal, and a
// signal in that moment ends the run with 130 by design (see runBrowse), not through the viewer.
// The run is ended when the test does (endRun), whether or not the test got as far as ending it.
async function startBrowse(tc, pid, termOptions, { onViewer } = {}) {
  const t = fakeTerm(termOptions);
  const viewer = (o) => {
    const run = runViewer(o);
    onViewer?.(t);
    return run;
  };
  const agentId = `standalone-${pid}`;
  // exit: a signal before Chrome starts would end this whole test process.
  const result = runBrowse('data:text/html,<body style="background:red">hi</body>', { ...t, pid, viewer, exit: () => {} });
  const findEntry = async () => (await readRegistry(p)).find((e) => e.agentId === agentId);
  tc.after(() => endRun({ signals: t.signals, result, chromePid: async () => (await findEntry())?.pid }));
  const entry = await until(findEntry, 30_000);
  return { t, result, entry };
}

test('browse: fresh starter copy per run, registered, drawn, closed and deleted on SIGTERM; two at once', { skip, timeout: 90_000 }, async (tc) => {
  await mkdir(p.starter, { recursive: true });
  await writeFile(join(p.starter, 'from-starter'), 'x');
  await writeFile(join(p.starter, 'lockfile'), 'x'); // never copied (a real SingletonLock would stop login's Chrome below)
  // Each run is named by a pid; live stand-ins let two runs share this test process.
  const [pidA, pidB] = [fakeChrome().pid, fakeChrome().pid];
  const [a, b] = await Promise.all([startBrowse(tc, pidA), startBrowse(tc, pidB)]);
  for (const [run, pid] of [[a, pidA], [b, pidB]]) {
    assert.ok(run.entry, 'standalone entry registered');
    assert.equal(run.entry.kind, 'standalone');
    assert.equal(run.entry.wrapperPid, process.pid);
    assert.equal(run.entry.profileDir, join(p.profiles, `standalone-${pid}`));
    assert.ok(alive(run.entry.pid));
    await stat(join(run.entry.profileDir, 'from-starter'));
    await assert.rejects(stat(join(run.entry.profileDir, 'lockfile')));
    assert.ok(await until(() => run.t.out().includes(FRAME), 15_000), 'a Kitty frame was drawn');
  }
  assert.notEqual(a.entry.port, b.entry.port);
  assert.notEqual(a.entry.profileDir, b.entry.profileDir);
  assert.match(await until(async () => (await readFile(hookOut, 'utf8').catch(() => '')).trim(), 15_000), /^standalone \[\]$/);

  a.t.signals.emit('SIGTERM');
  assert.equal(await a.result, 0);
  assert.equal(alive(a.entry.pid), false);
  await assert.rejects(stat(a.entry.profileDir), 'profile deleted after exit');
  assert.deepEqual((await readRegistry(p)).map((e) => e.agentId), [`standalone-${pidB}`]);
  assert.equal(a.t.signals.listenerCount('SIGTERM'), 0);

  b.t.signals.emit('SIGTERM');
  assert.equal(await b.result, 0);
  await assert.rejects(stat(b.entry.profileDir));
  assert.deepEqual(await readRegistry(p), []);
});

test('browse: a signal while the viewer is still starting ends the run and cleans up', { skip, timeout: 60_000 }, async (tc) => {
  const pid = fakeChrome().pid;
  // The Kitty reply comes late, so the viewer is still in its startup when the signal lands.
  let listening; // SIGTERM listeners when the signal landed: runBrowse's only, the viewer's not yet
  const { t, result, entry } = await startBrowse(tc, pid, { replyDelayMs: 600 }, {
    onViewer: (term) => {
      listening = term.signals.listenerCount('SIGTERM');
      term.signals.emit('SIGTERM');
    },
  });
  assert.ok(entry, 'standalone entry registered');
  const code = await Promise.race([result, sleep(10_000).then(() => 'hung')]);
  assert.notEqual(code, 'hung', 'the signal during viewer startup was swallowed');
  assert.equal(listening, 1, 'the signal landed before the viewer attached its handlers');
  assert.equal(code, 0);
  assert.equal(alive(entry.pid), false);
  assert.deepEqual(await readRegistry(p), []);
  await assert.rejects(stat(entry.profileDir));
  assert.equal(t.signals.listenerCount('SIGTERM'), 0);
});

test('browse: stdout errors after the terminal hangs up do not stop the cleanup', { skip, timeout: 60_000 }, async (tc) => {
  const pid = fakeChrome().pid;
  const { t, result, entry } = await startBrowse(tc, pid);
  assert.ok(entry, 'standalone entry registered');
  assert.ok(await until(() => t.out().includes(FRAME), 15_000), 'a Kitty frame was drawn');
  const eio = () => Object.assign(new Error('write EIO'), { code: 'EIO' });
  const write = t.stdout.write;
  t.stdout.write = (chunk, ...rest) => {
    setImmediate(() => t.stdout.emit('error', eio())); // after the viewer has finished, too
    return write(chunk, ...rest);
  };
  t.signals.emit('SIGHUP');
  assert.equal(await result, 0);
  assert.equal(alive(entry.pid), false);
  await assert.rejects(stat(entry.profileDir));
  assert.deepEqual(await readRegistry(p), []);
  assert.equal(t.stdout.listenerCount('error'), 0);
});

// Login with a headless Chrome (tests must not open windows) and a short save delay.
async function startLogin(tc, saveDelayMs) {
  const port = await freePort();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (d) => (out += d));
  stderr.on('data', (d) => (err += d));
  const signals = new EventEmitter();
  // login refuses outright on Linux without a display; the test Chrome is headless, so any value does.
  const loginEnv = process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY ? { ...env, DISPLAY: ':0' } : env;
  const result = runLogin([], { stdin, stdout, stderr, env: loginEnv, signals, saveDelayMs, chromeOptions: { headless: true, port } });
  tc.after(() => endRun({ signals, result }));
  return { port, stdin, signals, result, out: () => out, err: () => err };
}

test('login: Enter, then Saving…, Chrome kept for the delay, then closed', { skip, timeout: 60_000 }, async (tc) => {
  const l = await startLogin(tc, 1500);
  assert.ok(await until(() => l.out().includes('Sign in to the sites your agents need, then press Enter here (or close the browser window).\n'), 30_000));
  const { port } = l;
  l.stdin.write('\n');
  assert.ok(await until(() => l.out().includes('Saving your sign-ins…'), 5000));
  assert.ok(await browserVersion(port), 'Chrome still running during the save delay');
  assert.equal(await l.result, 0);
  assert.equal(await browserVersion(port), null);
  assert.equal(l.err(), '');
});

test('login: closing the last page finishes too', { skip, timeout: 60_000 }, async (tc) => {
  const l = await startLogin(tc, 0);
  assert.ok(await until(() => l.out().includes('press Enter'), 30_000));
  const { port } = l;
  // As a person would: the window has been up a moment, so login has seen its page (it treats
  // "no pages" as closed only after one was seen; a starting Chrome may list none).
  assert.ok(await until(async () => (await listTargets(port)).some((x) => x.type === 'page'), 10_000));
  await sleep(1200);
  for (const t of (await listTargets(port)).filter((x) => x.type === 'page')) {
    await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
  }
  assert.equal(await l.result, 0);
  assert.match(l.out(), /Saving your sign-ins…/);
  assert.equal(await browserVersion(port), null);
});

test('login: Ctrl-C while saving asks once more; a second quits at once with a warning', { skip, timeout: 60_000 }, async (tc) => {
  const l = await startLogin(tc, 60_000);
  assert.ok(await until(() => l.out().includes('press Enter'), 30_000));
  const { port } = l;
  l.stdin.write('\n');
  assert.ok(await until(() => l.out().includes('Saving your sign-ins…'), 5000));
  l.signals.emit('SIGINT');
  assert.ok(await until(() => /Ctrl-C again/.test(l.err()), 2000), l.err());
  assert.ok(await browserVersion(port), 'still saving after one Ctrl-C');
  const t0 = Date.now();
  l.signals.emit('SIGINT');
  assert.equal(await l.result, 130);
  assert.ok(Date.now() - t0 < 10_000);
  assert.match(l.err(), /recent sign-ins may not be saved/);
  assert.equal(await browserVersion(port), null);
});

test('login: a first poll with no pages yet is not a closed browser', { timeout: 60_000 }, async () => {
  // A stand-in Chrome: no pages for two polls (still starting), then one, then none; it quits
  // after the last answer. listCount records how many polls it answered.
  const countFile = join(tmp, 'login-polls');
  const exe = join(tmp, 'slow-start-chrome.mjs');
  await writeFile(exe, `#!${process.execPath}
import http from 'node:http';
import { writeFileSync } from 'node:fs';
const port = Number(process.argv.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);
const plan = [[], [], [{ id: 'P', type: 'page', url: 'about:blank' }], [{ id: 'P', type: 'page', url: 'about:blank' }], []];
let n = 0;
http.createServer((q, r) => {
  if (q.url !== '/json/list') return r.end('{"Browser":"fake"}');
  const answer = plan[Math.min(n, plan.length - 1)];
  n++;
  writeFileSync(${JSON.stringify(countFile)}, String(n));
  r.end(JSON.stringify(answer));
  if (n === plan.length) setTimeout(() => process.exit(0), 50);
}).listen(port, '127.0.0.1');
`);
  await import('node:fs/promises').then((m) => m.chmod(exe, 0o755));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let out = '';
  stdout.on('data', (d) => (out += d));
  const loginEnv = process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY ? { ...env, DISPLAY: ':0' } : env;
  const code = await runLogin([], { stdin, stdout, stderr: new PassThrough(), env: loginEnv, signals: new EventEmitter(), saveDelayMs: 0, chromeOptions: { headless: true, executablePath: exe } });
  assert.equal(code, 0);
  assert.equal(Number(await readFile(countFile, 'utf8')), 5, 'kept polling past the empty first answers');
  assert.match(out, /Saving your sign-ins…/);
});

test('login: quitting now does not wait for a Chrome that is slow to close', { timeout: 60_000 }, async () => {
  // A stand-in Chrome with one page that ignores Browser.close (no CDP endpoint at all) and quits
  // on SIGTERM, as a real one busy shutting down would only after a while.
  const exe = join(tmp, 'slow-close-chrome.mjs');
  await writeFile(exe, `#!${process.execPath}
import http from 'node:http';
const port = Number(process.argv.find((a) => a.startsWith('--remote-debugging-port=')).split('=')[1]);
http.createServer((q, r) => r.end(q.url === '/json/list' ? JSON.stringify([{ id: 'P', type: 'page', url: 'about:blank' }]) : '{"Browser":"fake"}')).listen(port, '127.0.0.1');
process.on('SIGTERM', () => process.exit(0));
`);
  await import('node:fs/promises').then((m) => m.chmod(exe, 0o755));
  for (const quit of [['SIGINT', 'SIGINT'], ['SIGTERM']]) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let out = '';
    stdout.on('data', (d) => (out += d));
    const signals = new EventEmitter();
    const loginEnv = process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY ? { ...env, DISPLAY: ':0' } : env;
    const result = runLogin([], { stdin, stdout, stderr: new PassThrough(), env: loginEnv, signals, saveDelayMs: 60_000, chromeOptions: { headless: true, executablePath: exe } });
    assert.ok(await until(() => out.includes('press Enter'), 10_000));
    stdin.write('\n');
    assert.ok(await until(() => out.includes('Saving your sign-ins…'), 5000));
    const t0 = Date.now();
    for (const sig of quit) signals.emit(sig);
    assert.equal(await result, 130, quit.join(' '));
    assert.ok(Date.now() - t0 < 5000, `${quit.join(' ')} took ${Date.now() - t0} ms`);
  }
});

test('no arguments prints usage and exits 2', async () => {
  const r = await run([]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /Usage/);
});

test('--fill and --no-fill together are a usage error, for browse and view', async () => {
  for (const args of [['example.com', '--fill', '--no-fill'], ['--no-fill', '--fill', 'example.com'], ['view', '--port', '9222', '--fill', '--no-fill']]) {
    const r = await run(args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /--fill/);
    assert.match(r.stderr, /Usage/);
  }
});

test('browse accepts --fill / --no-fill around the URL', async () => {
  for (const args of [['example.com', '--no-fill'], ['--fill', 'example.com']]) {
    const r = await run(args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /doesn't support Kitty graphics/, 'got as far as the terminal check');
  }
});

test('view --port: the registry says whose browser a port is', async () => {
  const [a, b] = [fakeChrome().pid, fakeChrome().pid];
  await upsertEntry({ agentId: 'kind-agent', pid: a, port: 40001, profileDir: '/x', kind: 'agent' }, p);
  await upsertEntry({ agentId: 'standalone-k', pid: b, port: 40002, profileDir: '/y', kind: 'standalone' }, p);
  try {
    assert.equal(await kindOfPort(40001, p), 'agent');
    assert.equal(await kindOfPort(40002, p), 'standalone');
    assert.equal(await kindOfPort(40003, p), 'unknown');
  } finally {
    await removeEntry('kind-agent', p);
    await removeEntry('standalone-k', p);
  }
});

// What view/browse hand the viewer: control.agentId decides whether the agent is made to wait.
test('view --agent ID passes that agent id to the viewer; --port on an agent port passes the same id', async () => {
  const [a, b] = [fakeChrome().pid, fakeChrome().pid];
  await upsertEntry({ agentId: 'ctl-agent', pid: a, port: 40011, profileDir: '/x', kind: 'agent' }, p);
  await upsertEntry({ agentId: 'standalone-ctl', pid: b, port: 40012, profileDir: '/y', kind: 'standalone' }, p);
  const seen = [];
  const viewer = async (opts) => { seen.push(opts); return 0; };
  try {
    for (const args of [['--agent', 'ctl-agent'], ['--port', '40011'], ['--port', '40012'], ['--port', '40013']]) {
      assert.equal(await runView(args, { env, viewer, stderr: new PassThrough() }), 0);
    }
  } finally {
    await removeEntry('ctl-agent', p);
    await removeEntry('standalone-ctl', p);
  }
  assert.deepEqual(seen.map((o) => o.port), [40011, 40011, 40012, 40013]);
  assert.deepEqual(seen.map((o) => o.control.agentId), ['ctl-agent', 'ctl-agent', null, null], 'only agent browsers are controlled');
  assert.equal(seen[0].control.idleReturnMs, 300_000);
  assert.ok(seen.every((o) => !('keys' in o)), 'no [keys] any more');
  assert.ok(seen.every((o) => o.interactive === true), 'interactive by default');
});

test('browse and view accept --watch', async () => {
  for (const args of [['example.com', '--watch'], ['--watch', 'example.com'], ['view', '--port', '9222', '--watch']]) {
    const r = await run(args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.stderr, /doesn't support Kitty graphics/, 'got as far as the terminal check');
  }
  const help = await run(['--help']);
  assert.match(help.stdout, /termbrowse <url> \[--fill \| --no-fill\] \[--watch\]/);
  assert.match(help.stdout, /view \(--port N \| --agent ID\) .*\[--watch\]/);
});

// Watch only: the viewer draws but never sends input, so it never takes an agent's browser.
test('view --watch, or [view] interactive = false: no mouse modes, q quits, nothing reaches the page', async () => {
  const fake = await startFakeCdp();
  const watchOff = join(tmp, 'watch-off.toml');
  await writeFile(watchOff, '[view]\ninteractive = false\n');
  try {
    for (const [args, extraEnv] of [[['--watch'], {}], [[], { TERMBROWSE_CONFIG: watchOff }]]) {
      const t = fakeTerm();
      const before = fake.received.length;
      const viewer = (o) => runViewer({ ...o, stdin: t.stdin, stdout: t.stdout, signals: t.signals });
      const done = runView(['--port', String(fake.port), ...args], { env: { ...env, ...extraEnv }, viewer, stderr: t.stderr });
      assert.ok(await until(() => fake.received.slice(before).some((m) => m.method === 'Page.startScreencast')), t.err());
      t.stdin.write('\x1b[<0;10;5M\x1b[<0;10;5mab');
      await sleep(100);
      t.stdin.write('q');
      assert.equal(await done, 0, JSON.stringify(args));
      assert.ok(!t.out().includes('\x1b[?1003h'), 'mouse mode enabled');
      assert.ok(!fake.received.slice(before).some((m) => m.method.startsWith('Input.')), 'input reached the page');
    }
  } finally {
    await fake.close();
  }
});

test('browse passes null as the control agent id (standalone browsers never write a control file); --watch passes interactive: false', { skip, timeout: 60_000 }, async () => {
  const t = fakeTerm();
  let opts;
  const code = await runBrowse('about:blank', {
    ...t, pid: fakeChrome().pid, watch: true, viewer: async (o) => { opts = o; return 0; },
  });
  assert.equal(code, 0);
  assert.equal(opts.interactive, false, '--watch');
  assert.equal(opts.control.agentId, null);
  assert.equal(opts.control.idleReturnMs, 300_000);
});


test('view passes a cookie sync for agent browsers only, and none when share_cookies = false', async () => {
  const [a, b] = [fakeChrome().pid, fakeChrome().pid];
  await upsertEntry({ agentId: 'cs-agent', pid: a, port: 40021, profileDir: '/x', kind: 'agent' }, p);
  await upsertEntry({ agentId: 'standalone-cs', pid: b, port: 40022, profileDir: '/y', kind: 'standalone' }, p);
  const off = join(tmp, 'share-off.toml');
  await writeFile(off, '[agents]\nshare_cookies = false\n');
  const seen = [];
  const viewer = async (opts) => { seen.push(opts); return 0; };
  try {
    for (const [args, extraEnv] of [[['--agent', 'cs-agent'], {}], [['--port', '40021'], {}], [['--port', '40022'], {}], [['--port', '40023'], {}], [['--agent', 'cs-agent'], { TERMBROWSE_CONFIG: off }]]) {
      assert.equal(await runView(args, { env: { ...env, ...extraEnv }, viewer, stderr: new PassThrough() }), 0);
    }
  } finally {
    await removeEntry('cs-agent', p);
    await removeEntry('standalone-cs', p);
  }
  const has = seen.map((o) => !!o.cookieSync);
  assert.deepEqual(has, [true, true, false, false, false]);
  assert.equal(typeof seen[0].cookieSync.sync, 'function');
});

test('browse: the jar is applied at launch and its own new cookies reach the jar on quit', { skip, timeout: 120_000 }, async () => {
  await mergeIntoJar([{ name: 'fromjar', value: 'j', domain: 'jar.example', path: '/', secure: true, httpOnly: false, session: true, expires: -1 }], p);
  const t = fakeTerm();
  let had;
  const code = await runBrowse('about:blank', {
    ...t, pid: fakeChrome().pid, watch: true,
    viewer: async (o) => {
      had = (await readCookies(o.port)).find((c) => c.name === 'fromjar')?.value;
      await applyCookies(o.port, [{ name: 'mine', value: 'm', domain: 'browse.example', path: '/', secure: true, session: true, expires: -1 }]);
      assert.equal(o.cookieSync, undefined, 'standalone: no takeovers, so no sync in the viewer');
      return 0;
    },
  });
  assert.equal(code, 0);
  assert.equal(had, 'j');
  assert.ok((await readJar(p)).cookies.some((e) => e.cookie.name === 'mine'), 'synced on quit');
});


// --- login and shared sign-ins ---
async function loginRun(tc, args, loginEnv) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (d) => (out += d));
  stderr.on('data', (d) => (err += d));
  const signals = new EventEmitter();
  const port = await freePort();
  const e = process.platform === 'linux' && !loginEnv.DISPLAY && !loginEnv.WAYLAND_DISPLAY ? { ...loginEnv, DISPLAY: ':0' } : loginEnv;
  const result = runLogin(args, { stdin, stdout, stderr, env: e, signals, saveDelayMs: 0, chromeOptions: { headless: true, port } });
  tc.after(() => endRun({ signals, result }));
  return { port, stdin, result, out: () => out, err: () => err };
}
const ck = (name, value, domain) => ({ name, value, domain, path: '/', secure: true, httpOnly: false, session: true, expires: -1 });

test('login applies the jar at launch, syncs right after Enter, and marks the starter seeded', { skip, timeout: 120_000 }, async (tc) => {
  const loginEnv = { ...env, XDG_STATE_HOME: join(tmp, 'login-share-state') };
  const lp = paths(loginEnv);
  await mkdir(lp.state, { recursive: true });
  await mergeIntoJar([ck('fromjar', 'j', 'jar.example')], lp);
  const l = await loginRun(tc, [], loginEnv);
  assert.ok(await until(() => l.out().includes('press Enter'), 30_000));
  assert.equal((await readCookies(l.port)).find((c) => c.name === 'fromjar')?.value, 'j');
  await applyCookies(l.port, [ck('signedin', 'yes', 'login.example')]);
  l.stdin.write('\n');
  assert.equal(await l.result, 0);
  assert.ok((await readJar(lp)).cookies.some((e) => e.cookie.name === 'signedin'), 'synced after Enter');
  assert.ok(await stat(join(lp.starter, '.termbrowse-cookies-seeded')), 'starter marked seeded');
  assert.match(l.out(), /Every agent now has these sign-ins, including ones already running\./);
});

test('login --reset signs out everywhere: jar, starter, running Chromes and stopped profiles', { skip, timeout: 120_000 }, async (tc) => {
  const loginEnv = { ...env, XDG_STATE_HOME: join(tmp, 'login-reset-all') };
  const lp = paths(loginEnv);
  await mkdir(lp.profiles, { recursive: true });
  await mergeIntoJar([ck('old', '1', 'old.example')], lp);
  await mkdir(join(lp.starter, 'Default'), { recursive: true });
  // A running agent with a cookie
  const runDir = join(lp.profiles, 'running');
  const c = await launchChrome({ profileDir: runDir, headless: true, background: false, windowSize: [400, 300], extraArgs: [] });
  tc.after(() => c.kill());
  await upsertEntry({ agentId: 'running', pid: c.pid, port: c.port, profileDir: runDir, kind: 'agent', startedAt: new Date().toISOString() }, lp);
  await applyCookies(c.port, [ck('live', '1', 'live.example')]);
  // A stopped agent profile with cookie files on disk
  const stopped = join(lp.profiles, 'stopped');
  await mkdir(join(stopped, 'Default', 'Network'), { recursive: true });
  await writeFile(join(stopped, 'Default', 'Network', 'Cookies'), 'x');
  await writeFile(join(stopped, 'Default', 'Network', 'Cookies-journal'), 'x');
  const l = await loginRun(tc, ['--reset'], loginEnv);
  assert.ok(await until(() => l.out().includes('press Enter'), 30_000), l.out() + l.err());
  assert.match(l.out(), /signed out everywhere: removed the shared sign-ins, the starter profile, cookies in 1 running browser and 1 stopped profile/);
  assert.deepEqual((await readCookies(c.port)).filter((x) => x.name === 'live'), []);
  await assert.rejects(stat(join(stopped, 'Default', 'Network', 'Cookies')));
  await assert.rejects(stat(join(stopped, 'Default', 'Network', 'Cookies-journal')));
  assert.ok(await stat(join(stopped, '.termbrowse-cookies-seeded')));
  l.stdin.write('\n');
  assert.equal(await l.result, 0);
  assert.equal((await readJar(lp)).cookies.some((e) => e.cookie.name === 'old'), false);
  await removeEntry('running', lp);
});

test('login --reset: an unreachable Chrome is reported and the rest still goes ahead', { skip, timeout: 120_000 }, async (tc) => {
  const loginEnv = { ...env, XDG_STATE_HOME: join(tmp, 'login-reset-dead') };
  const lp = paths(loginEnv);
  await mkdir(lp.profiles, { recursive: true });
  await mergeIntoJar([ck('old', '1', 'old.example')], lp);
  const deadPort = await freePort();
  await upsertEntry({ agentId: 'ghost', pid: process.pid, port: deadPort, profileDir: join(lp.profiles, 'ghost'), kind: 'agent', startedAt: new Date().toISOString() }, lp);
  const l = await loginRun(tc, ['--reset'], loginEnv);
  assert.ok(await until(() => l.out().includes('press Enter'), 30_000));
  assert.ok(l.err().includes(`termbrowse: could not clear cookies in ghost (port ${deadPort})`), l.err());
  await assert.rejects(stat(lp.cookies));
  l.stdin.write('\n');
  assert.equal(await l.result, 0);
  await removeEntry('ghost', lp);
});

test('login --reset with share_cookies = false only removes the starter, as before', { skip, timeout: 120_000 }, async (tc) => {
  const loginEnv = { ...env, XDG_STATE_HOME: join(tmp, 'login-reset-off'), TERMBROWSE_CONFIG: join(tmp, 'reset-off.toml') };
  await writeFile(loginEnv.TERMBROWSE_CONFIG, '[chrome]\nheadless = true\n[agents]\nshare_cookies = false\n');
  const lp = paths(loginEnv);
  const stopped = join(lp.profiles, 'stopped');
  await mkdir(join(stopped, 'Default', 'Network'), { recursive: true });
  await writeFile(join(stopped, 'Default', 'Network', 'Cookies'), 'x');
  const l = await loginRun(tc, ['--reset'], loginEnv);
  assert.ok(await until(() => l.out().includes('press Enter'), 30_000));
  assert.match(l.out(), /removed the starter profile/);
  assert.ok(await stat(join(stopped, 'Default', 'Network', 'Cookies')), 'stopped profile untouched');
  l.stdin.write('\n');
  assert.equal(await l.result, 0);
});


test('login: quitting Chrome itself (Cmd-Q) still leaves the sign-ins in the jar', { skip, timeout: 120_000 }, async (tc) => {
  const loginEnv = { ...env, XDG_STATE_HOME: join(tmp, 'login-quit-state') };
  const lp = paths(loginEnv);
  await mkdir(lp.state, { recursive: true });
  const l = await loginRun(tc, [], loginEnv);
  assert.ok(await until(() => l.out().includes('press Enter'), 30_000));
  await applyCookies(l.port, [ck('quit', 'yes', 'quit.example')]);
  await sleep(LOGIN_SYNC_MS + 1000);
  const s = await CdpSession.connect((await browserVersion(l.port)).webSocketDebuggerUrl);
  await s.send('Browser.close').catch(() => {});
  s.close();
  assert.equal(await l.result, 0);
  assert.ok((await readJar(lp)).cookies.some((e) => e.cookie.name === 'quit'), 'synced while login ran');
});

exitGuard();
