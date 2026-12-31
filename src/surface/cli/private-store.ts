// Where a chat saves once the person asked for privacy in it: that person's own home store.
import * as path from 'node:path';
import { KEPT_FOR_YOU } from '../../api/private-asks.js';
import { Layer } from '../../base/memory/entry.js';
import { inGlobalStore, type ProjectRef } from '../../base/scope/project-identity.js';
import { PRIVATE_WISH } from '../../base/scope/recall-scope.js';
import { envReadOnly } from '../../base/util/env.js';
import { GIT_PROMPT_TIMEOUT_MS } from '../../base/util/time.js';
import { isSharedStore } from '../../host/config-file.js';
import { markPrivateChat } from '../../host/private-chat.js';
import { isInitialized, rememberProjectFolder } from '../../host/project-identity.js';
import { processGit } from '../../infra/git-runner.js';
import { cliInitGlobal, cliMachine } from './api-context.js';
import { cliGlobalRoot } from './cli-global.js';
import { fail } from './exit.js';
import { hookStoreRoot } from './hook-runtime.js';

const KEPT_LINE =
  'Hippo keeps the notes of this chat for you only. To share one, ask the agent to save it with scope "open". ' +
  'After /clear, a note that the agent saved with hippo_remember can still be in the project: ' +
  '`hippo recall <words> --cross-project` finds it, and `hippo forget <id>` removes it.';
export const NO_PLACE_LINE =
  'Hippo saves nothing from this chat. Other people can read your home store too, so there is no private place. ' +
  'A note that was saved by hand before stays in the project.';

/** Whether git can take the store's notes: it lies in a checkout that does not ignore them. */
function gitCanTake(root: string): boolean {
  const note = path.posix.join(path.basename(root), Layer.Semantic, 'note.md');
  const asked = processGit.run(['check-ignore', '-q', '--', note], {
    cwd: path.dirname(root),
    timeoutMs: GIT_PROMPT_TIMEOUT_MS,
    stderr: 'drop',
  });
  // 1 is "not ignored"; outside a checkout git ends with 128.
  return !asked.ok && asked.status === 1;
}

/** The person's home store, made when it is missing; null when other people can read that one too.
 * `ownRoot` is the store of the folder whose notes go there. */
export function privateStoreRoot(ownRoot: string): string | null {
  const home = cliGlobalRoot();
  const made = isInitialized(home);
  if ((made && isSharedStore(home)) || gitCanTake(home)) return null;
  if (!made) cliInitGlobal();
  // The notes carry this folder's id, which a rename must not change.
  rememberProjectFolder(path.dirname(ownRoot));
  return home;
}

/** What the agent reads at each chat start, since a store that one person reads now can be shared later. */
export const PRIVACY_LINE =
  `Hippo's notes of this project can reach other people. When ${PRIVATE_WISH}, write "${KEPT_FOR_YOU}" in your ` +
  'reply: hippo then keeps the notes of this chat for them alone. Not sure? Write it too, and do not ask first.';

interface NotesPlace {
  readonly root: string;
  readonly project: ProjectRef;
}

/** Where a command that an agent runs in a private chat saves. */
export function privateNotesPlace(ownRoot: string): NotesPlace {
  const root = privateStoreRoot(ownRoot) ?? fail(NO_PLACE_LINE);
  return { root, project: inGlobalStore(cliMachine().projectIdentity(process.cwd())) };
}

/** Marks the chat, and gives what the person reads at once; undefined when it was marked before. */
export function notePrivateAsk(sessionId: string | undefined, ownRoot: string): string | undefined {
  if (envReadOnly() || !markPrivateChat(sessionId, hookStoreRoot(ownRoot))) return undefined;
  return privateStoreRoot(ownRoot) === null ? NO_PLACE_LINE : KEPT_LINE;
}
