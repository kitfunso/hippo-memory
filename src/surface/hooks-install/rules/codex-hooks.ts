// Codex's hooks: append hippo's entries, and remove exactly the ones hippo wrote.

import {
  HIPPO_PINNED_INJECT_MARKER,
  HIPPO_PINNED_INJECT_COMMAND,
  HIPPO_COMPACT_RESUME_MARKER,
  HIPPO_PRE_COMPACT_MARKER,
  HIPPO_POST_COMPACT_MARKER,
  HIPPO_REPLY_SAVE_MARKER,
} from './shared.js';
import { type JsonValue, isJsonObjectLiteral, type JsonObject } from '../../../base/util/json.js';
import { stripHandlers } from './hook-handlers.js';
import {
  HOOK_TIMEOUT_SECONDS,
  PROMPT_HOOK_TIMEOUT_SECONDS,
  ensureHooksObject,
  hookAppender,
  nothingInstalled,
  type HookInstallPlan,
} from './install-plan.js';

/** A command hook with a Windows form: Codex runs hooks in PowerShell there, whose execution
 * policy can block npm's hippo.ps1. */
function codexCommandHook(command: string, timeout: number): JsonObject {
  return {
    type: 'command',
    command,
    commandWindows: command.replace(/^hippo /, 'hippo.cmd '),
    // Codex trusts an entry as a whole, so a changed limit turns the hook off until the person reviews it.
    timeout,
  };
}

const PRE_COMPACT_COMMAND = `${HIPPO_PRE_COMPACT_MARKER} --runtime codex`;
const POST_COMPACT_COMMAND = `${HIPPO_POST_COMPACT_MARKER} --runtime codex`;
const REPLY_SAVE_COMMAND = `${HIPPO_REPLY_SAVE_MARKER} --runtime codex`;

/** Codex keys trust to each hook's position and hash and re-asks for a changed one, so hippo
 * only appends and never edits an entry. */
export function planCodexHooks(
  settingsPath: string,
  settings: JsonValue,
  recorded: ReadonlySet<string> = new Set(),
): HookInstallPlan {
  const result = nothingInstalled('codex', settingsPath);
  const invalid = { result: { ...result, invalidJson: true }, write: null, present: [] };
  if (!isJsonObjectLiteral(settings)) return invalid;
  const hooks = ensureHooksObject(
    settings,
    CODEX_HOOK_COMMANDS.map(([event]) => event),
  );
  if (hooks === null) return invalid;
  const { append, present, leftOut } = hookAppender(hooks, recorded);
  const installedUserPromptSubmit = append('UserPromptSubmit', HIPPO_PINNED_INJECT_MARKER, {
    hooks: [codexCommandHook(HIPPO_PINNED_INJECT_COMMAND, PROMPT_HOOK_TIMEOUT_SECONDS)],
  });
  const installedCompactResume = append('SessionStart', HIPPO_COMPACT_RESUME_MARKER, {
    matcher: 'compact',
    hooks: [codexCommandHook(HIPPO_COMPACT_RESUME_MARKER, HOOK_TIMEOUT_SECONDS)],
  });
  const installedPreCompact = append('PreCompact', HIPPO_PRE_COMPACT_MARKER, {
    hooks: [codexCommandHook(PRE_COMPACT_COMMAND, HOOK_TIMEOUT_SECONDS)],
  });
  const installedPostCompact = append('PostCompact', HIPPO_POST_COMPACT_MARKER, {
    hooks: [codexCommandHook(POST_COMPACT_COMMAND, HOOK_TIMEOUT_SECONDS)],
  });
  const replySave = codexCommandHook(REPLY_SAVE_COMMAND, HOOK_TIMEOUT_SECONDS);
  const installedReplySave = append('Stop', HIPPO_REPLY_SAVE_MARKER, {
    hooks: [{ ...replySave, async: true }],
  });
  const installed = {
    installedUserPromptSubmit,
    installedCompactResume,
    installedPreCompact,
    installedPostCompact,
    installedReplySave,
  };
  return {
    result: { ...result, ...installed, leftOut },
    write: Object.values(installed).includes(true) ? settings : null,
    present,
  };
}

/** The exact command hippo writes for each Codex event; uninstall removes only these handlers. */
const CODEX_HOOK_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ['UserPromptSubmit', HIPPO_PINNED_INJECT_COMMAND],
  ['SessionStart', HIPPO_COMPACT_RESUME_MARKER],
  ['PreCompact', PRE_COMPACT_COMMAND],
  ['PostCompact', POST_COMPACT_COMMAND],
  ['Stop', REPLY_SAVE_COMMAND],
];

/** A group loses only hippo's handlers and goes only once empty, so a user's hook beside or like
 * hippo's stays. */
export function uninstallCodexHooks(hooks: JsonObject): boolean {
  let changed = false;
  for (const [event, command] of CODEX_HOOK_COMMANDS) {
    changed = stripHandlers(hooks, event, (c) => c === command) || changed;
  }
  return changed;
}
