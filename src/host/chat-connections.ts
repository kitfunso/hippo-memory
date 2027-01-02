// The chat apps the person connected to this PC: `connect.json` in the home store, written by `hippo connect`.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { ignoringCodes } from '../base/util/expected-errors.js';
import { errorFields, errorMessage, log } from '../base/util/log.js';
import { writeSecretFile } from './atomic-write.js';
import { takeFileLock } from './file-lock.js';
import { realpathOrResolve } from './real-path.js';

export const CHAT_APP_NAME = /^[a-z0-9][a-z0-9-]{0,29}$/;
/** The name `hippo connect` takes, and the end of the source of every note that app saves. */
export type ChatAppSlug = string;

export interface ChatConnection {
  /** SHA-256 of each key of the app; the key itself is printed once and kept nowhere. None yet: not finished. */
  readonly keys: readonly { readonly hash: string }[];
  /** Real paths of the `.hippo` folders of the projects the person picked for this app. */
  readonly projects: readonly string[];
  /** Whose notes the app reads and saves; absent for the default tenant. */
  readonly tenant?: string;
}

export interface ChatConnections {
  /** Names this file in the replies of its server, so another program on the port is not taken for it. */
  readonly id?: string;
  /** The loopback port the chat server listens on, so the way in still fits after a restart. */
  readonly port: number;
  /** The public https address, without `/mcp`. */
  readonly url?: string;
  /** True when our Tailscale Funnel leads to `port`; absent when the address is the person's own. */
  readonly funnel?: true;
  readonly apps: Readonly<Record<ChatAppSlug, ChatConnection>>;
}

// Its own prefix, so no hippo server reads it as an API key of the key table.
const KEY_PREFIX = 'hc_';
const LOCK_WAIT_MS = 5_000;
const digest = (key: string): Buffer => createHash('sha256').update(key).digest();

export const chatConnectionsPath = (homeStore: string): string =>
  path.join(homeStore, 'connect.json');

/** What the person connected, or undefined when nothing is; a damaged file throws. */
export function readChatConnections(homeStore: string): ChatConnections | undefined {
  const file = chatConnectionsPath(homeStore);
  const text = ignoringCodes(['ENOENT'], () => fs.readFileSync(file, 'utf8'));
  if (text === undefined) return undefined;
  try {
    // SAFETY: hippo alone writes this file, and the parts that are walked are checked here.
    const value = JSON.parse(text) as ChatConnections;
    const whole = ({ keys, projects }: ChatConnection) =>
      keys.every(({ hash }) => /^[0-9a-f]{64}$/.test(hash)) && Array.isArray(projects);
    if (Number.isInteger(value.port) && Object.values(value.apps).every(whole)) return value;
  } catch (err) {
    log.debug(errorMessage(err), errorFields(err));
  }
  throw new Error(`${file} is damaged. Delete it, then connect each app again.`);
}

/** Replaces the file as one step. `restrict` closes the new file to other accounts, as for the server key. */
export function writeChatConnections(
  homeStore: string,
  value: ChatConnections,
  restrict: (tmp: string) => void,
): void {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  writeSecretFile(chatConnectionsPath(homeStore), text, restrict);
}

/** The one way to change the file: reads it, applies `change` and writes, under a lock. */
export async function changeChatConnections(
  homeStore: string,
  change: (now: ChatConnections | undefined) => ChatConnections | undefined,
  restrict: (tmp: string, file: string) => void,
): Promise<ChatConnections | undefined> {
  const file = chatConnectionsPath(homeStore);
  const lockFile = path.join(homeStore, 'connect.lock.db');
  const end = Date.now() + LOCK_WAIT_MS;
  let take = takeFileLock(lockFile);
  while (take.kind === 'held' && Date.now() < end) {
    await pause(50);
    take = takeFileLock(lockFile);
  }
  if (take.kind !== 'taken') {
    throw new Error(`${file} is in use by another hippo command. Run this again.`);
  }
  try {
    const now = readChatConnections(homeStore);
    const next = change(now);
    if (next && next !== now) writeChatConnections(homeStore, next, (tmp) => restrict(tmp, file));
    return next;
  } finally {
    take.lock.release();
  }
}

/** A fresh key for one app and the hash to keep of it. */
export function newChatKey() {
  const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { key, keyHash: digest(key).toString('hex') };
}

/** The connection of `name`; a name that every object has, such as "constructor", is none. */
export const chatConnectionOf = (
  value: ChatConnections | undefined,
  name: string,
): ChatConnection | undefined =>
  value && Object.hasOwn(value.apps, name) ? value.apps[name] : undefined;

/** The app that holds `given` as one of its keys, compared in constant time. */
export function chatAppOfKey(value: ChatConnections, given: string): ChatAppSlug | undefined {
  const hash = digest(given);
  const fits = (held: Buffer): boolean =>
    held.length === hash.length && timingSafeEqual(held, hash);
  return Object.entries(value.apps).find(([, { keys }]) =>
    keys.some((key) => fits(Buffer.from(key.hash, 'hex'))),
  )?.[0];
}

/** Whether the person picked the project whose own store is `storeDir` for any connected app. */
export function isPickedProject(value: ChatConnections | undefined, storeDir: string): boolean {
  if (value === undefined) return false;
  const real = realpathOrResolve(storeDir);
  return Object.values(value.apps).some((app) => app.projects.includes(real));
}
