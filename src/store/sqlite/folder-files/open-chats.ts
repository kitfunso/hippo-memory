// The chats that still go on. A note gets its file, which git can take, only once its chat has ended:
// until then the person can still ask to keep the chat private.
import type { MemoryEntry } from '../../../base/memory/entry.js';
import { DAY_MS } from '../../../base/util/time.js';
import { type DatabaseSyncLike, withWriteScope } from '../../../db/index.js';
import { markMirrorsDue } from '../../../db/due-mirrors.js';
import { cachedStatement } from '../../../db/statement-cache.js';
import { isPrivateChat } from '../../../host/private-chat.js';
import { handleNow, handleStamp } from '../runtime/handle-clock.js';

/** The start of each open chat's meta key; its id follows, and the value is the time of its last new note. */
const OPEN_CHAT = 'open_chat:';
// The first key past every OPEN_CHAT key, as ';' follows ':'.
const OPEN_CHAT_END = 'open_chat;';
const GIVEN_COPY = /^(?:shared|promoted):/;

const dayAgo = (db: DatabaseSyncLike): string =>
  new Date(handleNow(db).getTime() - DAY_MS).toISOString();

// SAFETY: every read cast to this row selects all its keys; scripts/checks/check-row-casts.mjs proves it.
// meta's key and value are both TEXT NOT NULL.
interface OpenChat {
  readonly key: string;
  readonly value: string;
}

/** Marks the chat that saves this note open, inside the note's own transaction. A copy, and an old note
 * that a pull brings in, come from a chat that this store never sees end. */
export function markChatOpen(db: DatabaseSyncLike, note: MemoryEntry): void {
  const { sourceSessionId, source, created } = note;
  if (!sourceSessionId || GIVEN_COPY.test(source) || created < dayAgo(db)) return;
  cachedStatement(
    db,
    `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(OPEN_CHAT + sourceSessionId, handleStamp(db));
}

function openChatMarks(db: DatabaseSyncLike): OpenChat[] {
  return cachedStatement(db, `SELECT key, value FROM meta WHERE key > ? AND key < ?`).all(
    OPEN_CHAT,
    OPEN_CHAT_END,
  ) as OpenChat[];
}

const chatOf = ({ key }: OpenChat): string => key.slice(OPEN_CHAT.length);

export function openChats(db: DatabaseSyncLike): string[] {
  return openChatMarks(db).map(chatOf);
}

export function isChatOpen(db: DatabaseSyncLike, sessionId: string): boolean {
  const mark = cachedStatement(db, `SELECT 1 FROM meta WHERE key = ?`).get(OPEN_CHAT + sessionId);
  return mark !== undefined;
}

/** Closes the chat `ended`, and each chat with no new note for a day, and marks the files of their
 * notes due. False when there was none. */
export function closeChats(db: DatabaseSyncLike, ended: string | null): boolean {
  const quiet = dayAgo(db);
  // A private chat still open here holds a note that could not be moved home.
  const over = openChatMarks(db).filter((chat) => {
    const id = chatOf(chat);
    return id === ended || (chat.value < quiet && !isPrivateChat(id));
  });
  if (over.length === 0) return false;
  withWriteScope(db, 'close_chats', () => {
    const rows = cachedStatement(
      db,
      `SELECT id FROM memories WHERE source_session_id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(over.map(chatOf))) as Array<{ id: string }>;
    markMirrorsDue(
      db,
      rows.map(({ id }) => id),
    );
    cachedStatement(db, `DELETE FROM meta WHERE key IN (SELECT value FROM json_each(?))`).run(
      JSON.stringify(over.map(({ key }) => key)),
    );
  });
  return true;
}
