// Writes hippo's block into an agent's instruction file (CLAUDE.md, AGENTS.md and the like). The
// block's text, and how init recognises one it wrote earlier, are rules/hook-blocks.ts.

import { writeFileAtomic } from '../../host/atomic-write.js';
import { HOOK_MARKERS, type HookSpec } from './rules/hook-blocks.js';

export {
  HOOK_MARKERS,
  HOOKS,
  hippoBlock,
  withoutHookBlock,
  type HookSpec,
} from './rules/hook-blocks.js';

const inLineEndsOf = (fileText: string, text: string): string =>
  fileText.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text;

/** The marked block hippo writes for one agent, with the line ends of the file it goes into. */
export function hookBlock(hook: HookSpec, fileText: string): string {
  return inLineEndsOf(fileText, `${HOOK_MARKERS.start}\n${hook.content}\n${HOOK_MARKERS.end}`);
}

/** Appends the agent's block to the end of an instruction file whose current text is `existing`. */
export function appendHookBlock(filePath: string, existing: string, hook: HookSpec): void {
  const sep = existing.endsWith('\n') ? '\n' : '\n\n';
  const added = `${sep}${hookBlock(hook, existing)}\n`;
  writeFileAtomic(filePath, existing + inLineEndsOf(existing, added));
}
