// The chats in which the person asked for privacy: one small file each, beside the chat's save position.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HIPPO_DIR } from '../base/util/agent-homes.js';
import { errorCode, errorFields, errorMessage, log } from '../base/util/log.js';
import { SESSION_ID_RE } from '../base/util/session-id.js';
import { homeDir } from './agent-homes.js';
import { PRIVATE_DIR } from './private-dir.js';
import { realpathOrResolve } from './real-path.js';

const PRIVATE_MARK = '.private';
const UNSAVED_MARK = '.unsaved';

/** Where hippo keeps what it knows about each chat of this person. */
export const sessionsDir = (): string => path.join(homeDir(), HIPPO_DIR, 'sessions');

type ChatId = string | null | undefined;

function markFile(sessionId: ChatId, mark: string = PRIVATE_MARK): string | null {
  if (!sessionId || !SESSION_ID_RE.test(sessionId)) return null;
  return path.join(sessionsDir(), `${sessionId}${mark}`);
}

/** Whether the person asked for privacy in this chat. */
export function isPrivateChat(sessionId: ChatId): boolean {
  const file = markFile(sessionId);
  return file !== null && fs.existsSync(file);
}

/** Marks a chat in which a reply ended while saving was off, so its words stay unread after a
 * switch back. */
export function markUnsavedChat(sessionId: ChatId): void {
  const file = markFile(sessionId, UNSAVED_MARK);
  if (file === null) return;
  try {
    fs.mkdirSync(path.dirname(file), PRIVATE_DIR);
    fs.writeFileSync(file, '');
  } catch (err) {
    log.warn(`unsaved chat not marked: ${errorMessage(err)}`, errorFields(err));
  }
}

/** Whether the rule page may read the chat: not a private one, and none from while saving was off. */
export function pageMayRead(sessionId: ChatId): boolean {
  const unsaved = markFile(sessionId, UNSAVED_MARK);
  return !isPrivateChat(sessionId) && !(unsaved !== null && fs.existsSync(unsaved));
}

/** Marks the chat, whose notes would go into `store`; true when it has the mark only now. */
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
    return false;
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
