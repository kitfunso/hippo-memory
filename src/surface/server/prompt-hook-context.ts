// The ./server entry's prompt hook: an add-on's Context gets the reach a root probes for its
// store's folder and the entry's real ports, so the add-on renders what the hippo server would.
import type { EntryContext } from '../../api/index.js';
import {
  buildPromptHookContext as renderPromptHook,
  type PromptHookOptions,
  type PromptHookRequest,
} from '../../api/prompt-hook.js';
import { withEntryInfra } from '../entry-infra.js';
import { withEntryReach } from '../entry-reach.js';

export async function promptHookContext(
  ctx: EntryContext,
  req: PromptHookRequest,
  opts?: PromptHookOptions,
): ReturnType<typeof renderPromptHook> {
  return renderPromptHook(await withEntryReach(withEntryInfra(ctx), opts?.sharedStore), req, opts);
}
