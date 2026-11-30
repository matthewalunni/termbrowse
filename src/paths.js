import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

export function paths(env = process.env) {
  const home = env.HOME;
  const config = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'termbrowse');
  const state = join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'termbrowse');
  const cache = join(env.XDG_CACHE_HOME || join(home, '.cache'), 'termbrowse');
  return {
    config: join(config, 'config.toml'),
    state,
    cache,
    registry: join(state, 'agents.json'),
    profiles: join(state, 'profiles'),
    starter: join(state, 'starter-profile'),
    cookies: join(state, 'cookies.json'), // the shared sign-ins (cookies.js)
    logs: join(state, 'logs'),
  };
}

// An id as a single safe path component (agent profiles, control files).
export const sanitize = (id) => {
  const s = String(id).replace(/[^A-Za-z0-9._-]/g, '_');
  return s === '' || s === '.' || s === '..' ? '_' : s;
};

// Per-agent control file (see control.js).
export const controlPath = (agentId, p = paths()) => join(p.state, 'control', `${sanitize(agentId)}.json`);

// The state dir holds profiles with cookies, so it is private to the user. chmod as well as
// mkdir: an install from before this existed has it world-readable.
export async function ensureStateDir(p = paths()) {
  await mkdir(p.profiles, { recursive: true, mode: 0o700 });
  await chmod(p.state, 0o700);
  await chmod(p.profiles, 0o700);
}
