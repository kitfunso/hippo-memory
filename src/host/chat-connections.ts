// The chat apps the person connected to this PC: `connect.json` in the home store, written by `hippo connect`.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorCode } from '../base/util/log.js';
import { writeSecretFile } from './atomic-write.js';

export const CHAT_APPS = ['claude', 'grok-bot', 'muse'] as const;
/** The name `hippo connect` takes, and the end of the source of every note that app saves. */
export type ChatAppSlug = (typeof CHAT_APPS)[number];

export interface ChatConnection {
  /** SHA-256 of the app's key; the key itself is printed once and kept nowhere. */
  readonly keyHash: string;
  /** Real paths of the `.hippo` folders of the projects the person picked for this app. */
  readonly projects: readonly string[];
}

export interface ChatConnections {
  /** The loopback port the chat server listens on, so the way in still fits after a restart. */
  readonly port: number;
  /** The public https address, without `/mcp`; absent until a way in is open. */
  readonly url?: string;
  readonly apps: Partial<Record<ChatAppSlug, ChatConnection>>;
}

// Its own prefix, so no hippo server reads it as an API key of the key table.
const KEY_PREFIX = 'hc_';
const digest = (key: string): Buffer => createHash('sha256').update(key).digest();

export const chatConnectionsPath = (homeStore: string): string =>
  path.join(homeStore, 'connect.json');

/** What the person connected, or undefined when nothing is; a damaged file throws. */
export function readChatConnections(homeStore: string): ChatConnections | undefined {
  try {
    return JSON.parse(fs.readFileSync(chatConnectionsPath(homeStore), 'utf8')) as ChatConnections;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return undefined;
    throw err;
  }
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

/** A fresh key for one app and the hash to keep of it. */
export function newChatKey(): { readonly key: string; readonly keyHash: string } {
  const key = `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  return { key, keyHash: digest(key).toString('hex') };
}

/** The app whose key `given` is, compared in constant time. */
export function chatAppOfKey(value: ChatConnections, given: string): ChatAppSlug | undefined {
  const hash = digest(given);
  return CHAT_APPS.find((slug) => {
    const held = Buffer.from(value.apps[slug]?.keyHash ?? '', 'hex');
    return held.length === hash.length && timingSafeEqual(held, hash);
  });
}

/** Whether the person picked the project whose own store is `storeDir` for any connected app. */
export function isPickedProject(value: ChatConnections | undefined, storeDir: string): boolean {
  if (value === undefined) return false;
  const real = fs.realpathSync(storeDir);
  return Object.values(value.apps).some((app) => app.projects.includes(real));
}
