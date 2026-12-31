// The chats in which the person asked for privacy: one small file each, beside the chat's save position.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HIPPO_DIR } from '../base/util/agent-homes.js';
import { errorCode, errorFields, errorMessage, log } from '../base/util/log.js';
import { SESSION_ID_RE } from '../base/util/session-id.js';
import { homeDir } from './agent-homes.js';
import { PRIVATE_DIR } from './private-dir.js';
import { realpathOrResolve } from './real-path.js';

export const PRIVATE_MARK = '.private';

/** Where hippo keeps what it knows about each chat of this person. */
export const sessionsDir = (): string => path.join(homeDir(), HIPPO_DIR, 'sessions');

type ChatId = string | null | undefined;

function markFile(sessionId: ChatId): string | null {
  if (!sessionId || !SESSION_ID_RE.test(sessionId)) return null;
  return path.join(sessionsDir(), `${sessionId}${PRIVATE_MARK}`);
}

/** Whether the person asked for privacy in this chat. It stays so until the chat ends. */
export function isPrivateChat(sessionId: ChatId): boolean {
  const file = markFile(sessionId);
  return file !== null && fs.existsSync(file);
}

/** Marks the chat, whose notes would go into `store`; true when it was not marked before. */
export function markPrivateChat(sessionId: ChatId, store: string): boolean {
  const file = markFile(sessionId);
  if (file === null) return false;
  const isNew = !fs.existsSync(file);
  try {
    fs.mkdirSync(path.dirname(file), PRIVATE_DIR);
    // Written again on each ask, so the file's time is the last one.
    fs.writeFileSync(file, realpathOrResolve(store));
  } catch (err) {
    log.warn(`private chat not marked: ${errorMessage(err)}`, errorFields(err));
  }
  return isNew;
}

/** Whether the person asked for privacy since `sinceMs` in a chat whose notes would go into `store`. */
export function askedPrivateIn(store: string, sinceMs: number): boolean {
  const dir = sessionsDir();
  const here = realpathOrResolve(store);
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(PRIVATE_MARK))
      .map((name) => path.join(dir, name))
      .some((f) => fs.statSync(f).mtimeMs >= sinceMs && fs.readFileSync(f, 'utf8') === here);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') {
      log.warn(`private chats not read: ${errorMessage(err)}`, errorFields(err));
    }
    return false;
  }
}
