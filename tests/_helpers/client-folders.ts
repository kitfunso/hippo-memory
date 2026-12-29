// A machine with client folders on it, each command run as a real process with a home of its own.
import fs from 'node:fs';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { makeRoot } from './make-root.js';
import { hippoRunAsync } from './spawn-hippo.js';
import { initTestStore } from './store-template.js';

/** A machine of its own: a home, and the global store in it. */
export interface Machine {
  readonly base: string;
  readonly home: string;
  readonly globalRoot: string;
  readonly hippo: (cwd: string, args: readonly string[], input?: string) => Promise<string>;
}

export function machine(extra: Readonly<Record<string, string>> = {}): Machine {
  // On macOS the temp folder is a link, and a real session names its folder by the real path.
  const base = fs.realpathSync(makeRoot('client-folders', { init: false }));
  const home = path.join(base, 'home');
  const globalRoot = path.join(home, '.hippo');
  fs.mkdirSync(home);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    HIPPO_HOME: globalRoot,
    HIPPO_SKIP_SCHEDULE: '1',
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    ...extra,
  };
  const hippo: Machine['hippo'] = async (cwd, args, input) => {
    const r = await hippoRunAsync(args, { cwd, env, input });
    expect(r.status, `hippo ${args.join(' ')}: ${r.stderr}`).toBe(0);
    return r.stdout;
  };
  return { base, home, globalRoot, hippo };
}

export function folder(m: Machine, ...at: string[]): string {
  const dir = path.join(m.base, ...at);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A folder with a store of its own. */
export function project(m: Machine, ...at: string[]): string {
  const dir = folder(m, ...at);
  initTestStore(path.join(dir, '.hippo'));
  return dir;
}

/** A git checkout with no store and no remote. */
export function checkout(m: Machine, ...at: string[]): string {
  const dir = folder(m, ...at);
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n\tbare = false\n');
  return dir;
}

/** Renames a folder; on Windows a command that has just ended can still hold it for a moment. */
export const moveFolder = (from: string, to: string): Promise<void> =>
  vi.waitFor(() => fs.renameSync(from, to), { timeout: 5_000 });
