import * as path from 'node:path';
import { HIPPO_DIR, userHome, type Homes } from '../../../base/util/agent-homes.js';

export type JsonHookTarget = 'claude-code' | 'codex' | 'copilot' | 'cursor';

export interface ToolDetection {
  name: string;
  configDir: string;
  detected: boolean;
  kind: 'json-hook' | 'markdown-instruction' | 'plugin' | 'wrapper' | 'mcp-config';
  notes?: string;
}

export const HIPPO_SLEEP_MARKER = 'hippo sleep';
export const HIPPO_LAST_SLEEP_MARKER = 'hippo last-sleep';
export const HIPPO_SESSION_RULES_MARKER = 'hippo session-rules';
export const HIPPO_SESSION_RULES_COMMAND = 'hippo session-rules';
export const HIPPO_CAPTURE_MARKER = 'hippo capture --last-session';
export const HIPPO_SESSION_END_MARKER = 'hippo session-end';
export const HIPPO_REPLY_SAVE_MARKER = 'hippo session-end --turn';
export const HIPPO_PINNED_INJECT_MARKER = 'hippo context --pinned-only';
export const HIPPO_PINNED_INJECT_COMMAND =
  'hippo context --pinned-only --include-recent 5 --format additional-context';
export const HIPPO_CODEX_WRAPPER_MARKER = 'hippo codex wrapper';
export const HIPPO_PRE_COMPACT_MARKER = 'hippo pre-compact';
export const HIPPO_COMPACT_RESUME_MARKER = 'hippo compact-resume';
export const HIPPO_CAPTURE_ERROR_MARKER = 'hippo capture-error';
export const HIPPO_POST_COMPACT_MARKER = 'hippo post-compact';
export const HIPPO_NOTE_WRITTEN_MARKER = 'hippo note-written';
export const HIPPO_STOP_FAILURE_MARKER = 'hippo stop-failure';

/** Copilot's config folder: $COPILOT_HOME, else ~/.copilot under the profile folder, as the
 * Copilot apps resolve it (a HOME that differs from the profile must not move it). */
export function copilotHomeDir({ home, env }: Homes): string {
  return env.COPILOT_HOME || path.join(home, '.copilot');
}

/** hippo's own hooks file, in the hooks folder the Copilot CLI reads. */
export function copilotHooksFile(homes: Homes): string {
  return path.join(copilotHomeDir(homes), 'hooks', 'hippo.json');
}

/**
 * Where VS Code's agent finds hippo.json: its docs name ~/.copilot/hooks as the user hooks folder,
 * whatever COPILOT_HOME says.
 */
export function vscodeUserHooksFile({ home }: Homes): string {
  return path.join(home, '.copilot', 'hooks', 'hippo.json');
}

/**
 * Codex hashes each hook and skips new or changed ones until the user reviews them in `/hooks`, so
 * the reminder says what they would trust.
 */
export const CODEX_TRUST_LINE =
  'The per-prompt hook sends up to 5 matching memories, and your pinned ones with the first prompt. Each hook runs ' +
  'only after you trust it in `/hooks`, also one that a newer hippo adds.';

/** Default log path consumed by `hippo last-sleep` when a caller passes no --path. */
export function sleepLogPathOn(homes: Homes): string {
  return path.join(userHome(homes), HIPPO_DIR, 'logs', 'last-sleep.log');
}

/**
 * Diagnostic-only log path for `hippo pre-compact`, kept apart from the SessionEnd sleep log
 * because `hippo last-sleep` truncates that one every SessionStart. Nothing reads it
 * programmatically; overridden by `--log-file`. */
export function defaultPreCompactLogPath(homes: Homes): string {
  return path.join(userHome(homes), HIPPO_DIR, 'logs', 'pre-compact.log');
}

/** Where hippo's Cursor hooks log one line each time Cursor runs them, so a person can see that it
 * does. */
export function cursorHooksLogPath(homes: Homes): string {
  return path.join(userHome(homes), HIPPO_DIR, 'logs', 'cursor-hooks.log');
}

/** The record of the hooks hippo has put in each settings file, so an install can tell a hook the
 * user removed from one it never added. */
export function installedHooksPathOn(homes: Homes): string {
  return path.join(userHome(homes), HIPPO_DIR, 'installed-hooks.json');
}

/** Where `hippo note-written` logs each import; overridden by `--log-file`. */
export function defaultNoteWrittenLogPath(homes: Homes): string {
  return path.join(userHome(homes), HIPPO_DIR, 'logs', 'note-written.log');
}
