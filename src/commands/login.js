// `termbrowse login [url] [--reset]`: a visible Chrome on the starter profile, which new agent
// and standalone profiles are copied from, so sign-ins made here carry over to them.
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { paths } from '../paths.js';
import { loadConfig, effectiveHeadless } from '../config.js';
import { launchChrome } from '../chrome.js';
import { listTargets, browserVersion, CdpSession } from '../cdp.js';
import { resolveTarget } from '../pageops.js';
import { UsageError, parse } from './usage.js';
import { readRegistry } from '../registry.js';
import { isSeeded, markSeeded } from '../profiles.js';
import { createCookieSync, clearJar, clearCookies, withBudget, LAUNCH_SYNC_MS, STOP_SYNC_MS, PUSH_TIMEOUT_MS } from '../cookies.js';

const POLL_MS = 500;
const CLOSE_GRACE_MS = 10_000;
// Chrome writes cookies to disk on a ~30 s timer, not when it quits: a sign-in made just
// before quitting is lost unless Chrome keeps running past the next write (checked by hand:
// a cookie set 3 s before Browser.close or SIGTERM never reached the Cookies file; after 35 s it had).
const SAVE_DELAY_MS = 35_000;
// While login runs, its sign-ins reach the jar this often: quitting Chrome itself (Cmd-Q, or
// closing the last window on Linux) ends login with no chance to read them afterwards.
export const LOGIN_SYNC_MS = 3000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// --reset with shared sign-ins: sign out everywhere. The jar and the starter go; every running
// termbrowse Chrome has its cookies cleared over CDP; a stopped profile loses its cookie files
// and is marked seeded, so it can't put its old cookies back into the jar.
export async function resetEverywhere(p, { stdout, stderr }) {
  await rm(p.starter, { recursive: true, force: true });
  await clearJar(p);
  const running = await readRegistry(p);
  let cleared = 0;
  await Promise.all(running.map(async (e) => {
    let ok = false;
    await withBudget(clearCookies(e.port).then(() => { ok = true; }), PUSH_TIMEOUT_MS);
    if (ok) cleared++;
    else stderr.write(`termbrowse: could not clear cookies in ${e.agentId} (port ${e.port})\n`);
  }));
  const live = new Set(running.map((e) => e.profileDir));
  let stopped = 0;
  for (const name of await readdir(p.profiles).catch(() => [])) {
    const dir = join(p.profiles, name);
    if (live.has(dir)) continue;
    for (const f of ['Cookies', 'Cookies-journal']) await rm(join(dir, 'Default', 'Network', f), { force: true });
    await markSeeded(dir).catch(() => {});
    stopped++;
  }
  stdout.write(`signed out everywhere: removed the shared sign-ins, the starter profile, cookies in ${plural(cleared, 'running browser')} and ${plural(stopped, 'stopped profile')}\n`);
}

// Browser.close shuts Chrome down the normal way.
async function closeBrowser(port) {
  const wsUrl = (await browserVersion(port))?.webSocketDebuggerUrl;
  if (!wsUrl) return;
  try {
    const session = await CdpSession.connect(wsUrl);
    await session.send('Browser.close').catch(() => {});
    session.close();
  } catch {
    // the caller kills it
  }
}

export async function runLogin(
  args,
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    signals = process,
    saveDelayMs = SAVE_DELAY_MS,
    chromeOptions = {}, // extra launchChrome options (tests run it headless)
  } = {},
) {
  const { values, positionals } = parse(args, { reset: { type: 'boolean' } });
  if (positionals.length > 1) throw new UsageError(`login: unexpected argument ${positionals[1]}`);
  // Before --reset: a mistyped file must not cost the starter profile.
  const url = positionals[0] ? resolveTarget(positionals[0]) : 'about:blank';
  const p = paths(env);
  const cfg = await loadConfig(env);
  // Always a window, even when headless is configured; only a missing display stops it.
  if (effectiveHeadless({ ...cfg, chrome: { ...cfg.chrome, headless: false } }, env)) {
    stderr.write('termbrowse: login needs a display (set DISPLAY or WAYLAND_DISPLAY) to open a Chrome window\n');
    return 1;
  }
  const share = cfg.agents.shareCookies;
  if (values.reset && share) {
    await resetEverywhere(p, { stdout, stderr });
  } else if (values.reset) {
    await rm(p.starter, { recursive: true, force: true });
    stdout.write(`removed the starter profile ${p.starter}\n`);
  }

  const chrome = await launchChrome({
    profileDir: p.starter,
    url,
    headless: false,
    background: false, // the user types into this window, so it should come to the front
    windowSize: cfg.chrome.windowSize,
    extraArgs: cfg.chrome.extraArgs,
    ...chromeOptions,
  });
  // Shared sign-ins: the jar in first (a starter from before sharing adds its own, once), and
  // what is signed in to here goes to the jar and every running agent once the user is done.
  let cookieSync = null;
  if (share) {
    cookieSync = createCookieSync({ port: chrome.port, p, shareLocal: cfg.agents.shareLocal, log: (m) => stderr.write(`termbrowse: ${m}\n`) });
    const seed = !(await isSeeded(p.starter));
    const starting = cookieSync.start({ seed, budgetMs: LAUNCH_SYNC_MS }).then(async (ok) => {
      if (ok && seed) await markSeeded(p.starter).catch(() => {});
    });
    await withBudget(starting, LAUNCH_SYNC_MS);
    cookieSync.every(LOGIN_SYNC_MS);
  }
  const exited = new Promise((resolve) => {
    if (chrome.child.exitCode !== null || chrome.child.signalCode !== null) resolve();
    else chrome.child.once('exit', resolve);
  });

  // Every way to finish feeds one queue of events: enter, closed (no pages left), exited,
  // sigint, quit (SIGTERM/SIGHUP: the terminal is going away, so no time to save).
  let wake;
  const events = [];
  const emit = (e) => { events.push(e); wake?.(); };
  const next = (ms) => {
    if (events.length) return Promise.resolve(events.shift());
    return new Promise((resolve) => {
      const timer = ms === undefined ? null : setTimeout(() => { wake = null; resolve('timeout'); }, ms);
      wake = () => { wake = null; clearTimeout(timer); resolve(events.shift()); };
    });
  };
  const onData = (chunk) => { if (String(chunk).includes('\n') || String(chunk).includes('\r')) emit('enter'); };
  const onInt = () => emit('sigint');
  const onQuit = () => emit('quit');
  exited.then(() => emit('exited'));
  let polling = true;
  (async () => {
    let seenPage = false; // a Chrome still starting may list no pages yet
    while (polling) {
      await sleep(POLL_MS);
      if (!polling) break;
      // On macOS closing the last window leaves Chrome running, so "closed" means no pages left.
      const pages = await listTargets(chrome.port).then((t) => t.filter((x) => x.type === 'page').length, () => null);
      if (pages > 0) seenPage = true;
      if (pages === 0 && seenPage) { emit('closed'); break; }
    }
  })();
  const wasFlowing = stdin.readableFlowing === true;
  stdin.on('data', onData);
  stdin.resume();
  signals.on('SIGINT', onInt);
  for (const sig of ['SIGTERM', 'SIGHUP']) signals.on(sig, onQuit);

  let code = 0;
  try {
    stdout.write('Sign in to the sites your agents need, then press Enter here (or close the browser window).\n');
    const first = await next();
    polling = false;
    if (first === 'quit') {
      code = 130;
    } else if (first !== 'exited') {
      await withBudget(cookieSync?.sync(), STOP_SYNC_MS);
      stdout.write('Saving your sign-ins…\n');
      const end = Date.now() + saveDelayMs;
      let asked = false;
      for (;;) {
        const left = end - Date.now();
        if (left <= 0) break;
        const e = await next(left);
        if (e === 'timeout' || e === 'exited') break;
        if (e === 'quit' || (e === 'sigint' && asked)) {
          stderr.write('termbrowse: quitting now; recent sign-ins may not be saved\n');
          code = 130;
          break;
        }
        if (e === 'sigint') {
          asked = true;
          stderr.write(`termbrowse: still saving your sign-ins (${Math.ceil((end - Date.now()) / 1000)} s left); press Ctrl-C again to quit now\n`);
        }
      }
    }
    // Quitting now (a second Ctrl-C, SIGTERM/SIGHUP) skips the graceful close, which a busy
    // Chrome can take many seconds over: chrome.kill() below ends it within its kill grace.
    if (code === 0) {
      await closeBrowser(chrome.port);
      // Cleared once Chrome has exited: a pending grace timer would hold the process open for the rest of it.
      let grace;
      await Promise.race([exited, new Promise((r) => { grace = setTimeout(r, CLOSE_GRACE_MS); })]);
      clearTimeout(grace);
    }
  } finally {
    polling = false;
    stdin.off('data', onData);
    if (!wasFlowing) stdin.pause();
    signals.off('SIGINT', onInt);
    for (const sig of ['SIGTERM', 'SIGHUP']) signals.off(sig, onQuit);
    cookieSync?.stop({ timeoutMs: 0 });
    await chrome.kill();
  }
  if (code === 0) {
    stdout.write(share
      ? 'Done. Every agent now has these sign-ins, including ones already running.\n'
      : 'Done. New agent profiles start from this one; existing profiles keep their own sign-ins.\n');
  }
  return code;
}
