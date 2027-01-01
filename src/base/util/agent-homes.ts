// Where hippo and the agent tools keep their config and data, from a machine's home folder and
// environment: the rules only. src/host/agent-homes.ts reads this process's home, and
// src/infra/machine.ts builds the real Machine.

import * as path from 'node:path';
import type { AgentFiles } from './agent-files.js';
import type { GitRunner } from '../ports/git.js';
import type { ProjectIdentity } from '../scope/project-identity.js';

/** The folder a hippo store lives in: `<project>/.hippo`, and `~/.hippo` for the global one. */
export const HIPPO_DIR = '.hippo';

/** In a store's folder while a `hippo serve` runs on it: where that server listens. */
export const PIDFILE = 'server.pid';

/** In a store's folder once its embedding index was written: the lock of that write. */
export const EMBED_LOCK_FILE = 'embeddings.lock.db';

type Env = Readonly<Record<string, string | undefined>>;

/** Everything the agent-memory adapters and the hook installers may know about the machine, its
 * disk and git included; src/infra/machine.ts builds the real one and tests hand in a scratch
 * one. */
export interface Machine {
  readonly home: string;
  readonly env: Env;
  readonly platform: NodeJS.Platform;
  readonly files: AgentFiles;
  readonly git: GitRunner;
  /** The folder the process runs in, whose path segments boost a recall; absent, no path boost. */
  readonly cwd?: string;
  /** The project a folder belongs to, as src/host walks its markers. */
  readonly projectIdentity: (dir: string, storeDir?: string) => ProjectIdentity;
  /** The project that a row of `dir` gets in the global store. The folder keeps it, so a rename or a
   * new remote does not change it. */
  readonly globalOrigin: (dir: string) => string;
  /** hippo's global store folder, read when asked so a changed HIPPO_HOME shows. */
  readonly globalRoot: () => string;
  /** Whether a folder is the global store's, links and case resolved as the disk has them. */
  readonly isGlobalRoot: (hippoRoot: string) => boolean;
  /** Whether a folder's store is one a team shares. */
  readonly isSharedStore: (hippoRoot: string) => boolean;
}

/** The home folder and environment the path rules below read. */
export type Homes = Pick<Machine, 'home' | 'env'>;

/** The home a HOME or USERPROFILE variable names, else the profile's; codex, opencode and
 * hippo's logs live there. */
export function userHome({ home, env }: Homes): string {
  return env.HOME || env.USERPROFILE || home;
}

/** Whether CLAUDE_CONFIG_DIR or a home variable says where Claude Code's files are. */
export function claudeHomeIsSet(env: Env): boolean {
  return Boolean(env.CLAUDE_CONFIG_DIR || env.HOME || env.USERPROFILE);
}

const VSCODE_PRODUCTS = ['Code', 'Code - Insiders'] as const;

/** Codex's config folder: $CODEX_HOME, else ~/.codex, as the Codex hooks docs describe. */
export function codexHomeDir(home: string, env: Env): string {
  return env.CODEX_HOME || path.join(home, '.codex');
}

/** Claude Code's config folder, where it reads settings.json: $CLAUDE_CONFIG_DIR when set and
 * non-empty, else ~/.claude under os.homedir(), as Claude Code does (a HOME that differs from
 * the profile must not move it). */
export function claudeConfigDir(home: string, env: Env): string {
  return env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
}

export function expandHome(p: string, home: string): string {
  return p === '~'
    ? home
    : p.startsWith('~/') || p.startsWith('~\\')
      ? path.join(home, p.slice(2))
      : p;
}

export interface HermesHome {
  readonly home: string;
  readonly profile: string | null;
}

const HERMES_PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function hermesNativeHome(home: string, env: Env, platform: NodeJS.Platform): string {
  const suffix = env.HERMES_DATA_DIR_SUFFIX ?? '';
  if (platform !== 'win32') return path.join(home, `.hermes${suffix}`);
  const localAppData = (env.LOCALAPPDATA ?? '').trim();
  return path.join(localAppData || path.join(home, 'AppData', 'Local'), `hermes${suffix}`);
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function activeHermesProfile(files: Pick<AgentFiles, 'readText'>, root: string): string | null {
  const read = files.readText(path.join(root, 'active_profile'));
  if (!read.ok) return null;
  const name = read.text.replace(/^﻿/, '').trim().toLowerCase();
  return name !== 'default' && HERMES_PROFILE_ID.test(name) ? name : null;
}

function lookupEnv(env: Env, name: string, platform: NodeJS.Platform): string | undefined {
  if (Object.hasOwn(env, name)) return env[name];
  if (platform !== 'win32') return undefined;
  const upper = name.toUpperCase();
  for (const [key, val] of Object.entries(env)) {
    if (key.toUpperCase() === upper) return val;
  }
  return undefined;
}

function expandEnvVars(raw: string, env: Env, platform: NodeJS.Platform): string {
  const pattern =
    platform === 'win32'
      ? /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|%([^%]+)%/g
      : /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  return raw.replace(pattern, (match, braced?: string, bare?: string, pct?: string) => {
    const name = braced ?? bare ?? pct ?? '';
    return lookupEnv(env, name, platform) ?? match;
  });
}

export function hermesHomeDir(
  home: string,
  env: Env,
  platform: NodeJS.Platform,
  files: Pick<AgentFiles, 'readText'> & Partial<Pick<AgentFiles, 'realPath'>>,
): HermesHome {
  const set = expandHome(expandEnvVars((env.HERMES_HOME ?? '').trim(), env, platform), home);
  if (set !== '' && path.basename(path.dirname(set)) === 'profiles') {
    return { home: set, profile: path.basename(set) };
  }
  const native = hermesNativeHome(home, env, platform);
  const resolvedNative = set !== '' && files.realPath ? files.realPath(native) : native;
  const resolvedSet = set !== '' && files.realPath ? files.realPath(set) : set;
  const activeRoot = set === '' || isInside(resolvedNative, resolvedSet) ? native : set;
  const profilesRoot = set === '' ? native : set;
  const name = activeHermesProfile(files, activeRoot);
  return name === null
    ? { home: profilesRoot, profile: null }
    : { home: path.join(profilesRoot, 'profiles', name), profile: name };
}

/** VS Code's user-data resolution: portable install first, then the app-data override, then the
 * platform default. */
export function vscodeDataFolders(ctx: {
  readonly env: Env;
  readonly home: string;
  readonly platform: NodeJS.Platform;
}): string[] {
  const { env, home, platform } = ctx;
  if (env.VSCODE_PORTABLE) return [path.join(env.VSCODE_PORTABLE, 'user-data')];
  let appData: string;
  if (env.VSCODE_APPDATA) appData = env.VSCODE_APPDATA;
  else if (platform === 'win32') appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  else if (platform === 'darwin') appData = path.join(home, 'Library', 'Application Support');
  else appData = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return VSCODE_PRODUCTS.map((product) => path.join(appData, product));
}

/** The one line for what a shared store is not given: one account's commits and agent notes. */
export const SHARED_STORE_SKIP =
  "Shared store: skipped learning from this account's git commits and coding agents' own memories.";
