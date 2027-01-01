// The prompt hook's first step, ahead of its own code: the input, and a thread for the model.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promptSearchTerms } from '../../base/rank/prompt-recall.js';
import { hookContextSession } from '../../base/session/hook-session.js';
import { EMBED_LOCK_FILE, PIDFILE } from '../../base/util/agent-homes.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { hippoHomeDir } from '../../host/agent-homes.js';
import { embeddingsSwitchedOff } from '../../host/config-file.js';
import { getHippoRoot, isInitialized } from '../../host/project-identity.js';
import { bootModelThread, threadModelFiles } from '../../infra/model-thread.js';
import { readHookStdin, type BoundedStdin } from './stdin.js';

let input: Promise<BoundedStdin> | undefined;

/** Reads the hook's input, and boots the model's thread for a prompt with words to search by. */
export async function startPrompt(): Promise<void> {
  input = readHookStdin();
  const { prompt } = hookContextSession((await input).text, undefined);
  if (prompt === undefined || promptSearchTerms(prompt).length === 0) return;
  try {
    const hippoRoot = getHippoRoot();
    const globalRoot = hippoHomeDir();
    const store = isInitialized(hippoRoot) ? hippoRoot : globalRoot;
    if (existsSync(join(store, PIDFILE))) return;
    // No lock file: no vector yet, or one from an older hippo, which the package's slower load serves.
    const embeds = [hippoRoot, globalRoot].some((r) => existsSync(join(r, EMBED_LOCK_FILE)));
    if (!embeds) return;
    // The runtime is native code, so nobody who turned embeddings off gets it loaded.
    if (embeddingsSwitchedOff(store)) return;
    const files = threadModelFiles();
    if (files) bootModelThread(files);
  } catch (err) {
    log.debug(`the model thread did not start: ${errorMessage(err)}`, errorFields(err));
  }
}

/** The input that `startPrompt` read, else the input read now. */
export function takePromptInput(): Promise<BoundedStdin> {
  const early = input;
  input = undefined;
  return early ?? readHookStdin();
}
