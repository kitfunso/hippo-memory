// The save of a chat in which the person asked for privacy.
import * as path from 'node:path';
import { chatRows, copyRowsHome, mayGo, takeBackRows } from '../../../api/memories/take-back.js';
import { chatAsksPrivate } from '../../../api/private-asks.js';
import { Layer } from '../../../base/memory/entry.js';
import { plural } from '../../../base/util/format.js';
import type { LineLog } from '../../../base/util/log.js';
import { isPrivateChat, markPrivateChat } from '../../../host/private-chat.js';
import { isInitialized } from '../../../host/project-identity.js';
import { realpathOrResolve } from '../../../host/real-path.js';
import type { SessionTurn } from '../../capture/transcript.js';
import { cliApiContext } from '../api-context.js';
import { FOR_THE_PERSON, hookStoreRoot, reportSessionEndFailure } from '../hook-runtime.js';
import { NO_PLACE_LINE, privateStoreRoot } from '../private-store.js';
import { trackedByGit } from '../shared.js';

export interface EndedChat {
  readonly tenantId: string;
  readonly sessionId: string | null;
  readonly turns: readonly SessionTurn[];
  /** The agent saved a note of the chat with `personal: true`. */
  readonly personalSave: boolean;
  /** The store of the chat's folder. */
  readonly ownRoot: string;
  readonly log: LineLog;
  readonly logFile: string | null;
}

/** As `privateChatStore`; a failure saves nothing, since the chat can be a private one. */
export async function storeOfChat(chat: EndedChat): Promise<string | null | undefined> {
  try {
    return await privateChatStore(chat);
  } catch (err) {
    reportSessionEndFailure(chat.logFile, 'session-end: private chat', err);
    tellNotMoved(chat);
    return null;
  }
}

function tellNotMoved({ log, ownRoot }: EndedChat): void {
  log(
    `${FOR_THE_PERSON}Hippo could not take the notes of a private chat out of ${path.dirname(ownRoot)}, ` +
      'so other people can still read them. The next save of that chat tries again.',
  );
}

/**
 * The store a private chat saves into, once the folder's store holds none of it any more; null when
 * the person has no private place, and undefined for any other chat.
 */
async function privateChatStore(chat: EndedChat): Promise<string | null | undefined> {
  const { sessionId, ownRoot, log } = chat;
  const store = hookStoreRoot(ownRoot);
  const known = isPrivateChat(sessionId);
  if (!known && !chat.personalSave && !chatAsksPrivate(chat.turns)) return undefined;
  if (!known) markPrivateChat(sessionId, store);
  const home = privateStoreRoot(ownRoot);
  if (home !== null && realpathOrResolve(home) === realpathOrResolve(store)) return undefined;
  await takeBack(chat, store, home);
  if (home === null && !known) log(`${FOR_THE_PERSON}${NO_PLACE_LINE}`);
  return home;
}

/** Moves the chat's notes from `store` into `home`. The home store gets them first, so a failure
 * loses none. */
async function takeBack(
  { tenantId, sessionId, ownRoot, log }: EndedChat,
  store: string,
  home: string | null,
): Promise<void> {
  if (sessionId === null || !isInitialized(store)) return;
  const ctx = cliApiContext(store, tenantId);
  await ctx.store.sessions.clear(
    tenantId,
    'snapshot',
    { status: 'session-ended', sessionId },
    null,
  );
  const rows = (await chatRows(ctx, sessionId)).filter((row) => mayGo(row, home !== null));
  if (rows.length === 0) return;
  if (home !== null) {
    const project = ctx.infra.machine.globalOrigin(path.dirname(ownRoot));
    await copyRowsHome(cliApiContext(home, tenantId), project, rows);
  }
  const gone = await takeBackRows(ctx, rows);
  log(`private chat: took back ${plural(gone.length, 'note')}`);
  const files = new Set(gone.map((row) => `${row.id}.md`));
  const inGit = trackedByGit(store, Object.values(Layer)).filter((file) =>
    files.has(path.posix.basename(file)),
  );
  if (inGit.length === 0) return;
  log(
    `${FOR_THE_PERSON}Git already holds ${plural(inGit.length, 'note')} of a private chat in ${path.dirname(store)}. ` +
      "Hippo removed the files. Commit that change. The old text stays in Git's history.",
  );
}
