// Claude Code's hooks: install, migrate older forms, and remove hippo's handlers.

import {
  HIPPO_SLEEP_MARKER,
  HIPPO_LAST_SLEEP_MARKER,
  HIPPO_SESSION_RULES_MARKER,
  HIPPO_SESSION_RULES_COMMAND,
  HIPPO_CAPTURE_MARKER,
  HIPPO_SESSION_END_MARKER,
  HIPPO_REPLY_SAVE_MARKER,
  HIPPO_PINNED_INJECT_MARKER,
  HIPPO_PINNED_INJECT_COMMAND,
  HIPPO_PRE_COMPACT_MARKER,
  HIPPO_COMPACT_RESUME_MARKER,
  HIPPO_CAPTURE_ERROR_MARKER,
  HIPPO_POST_COMPACT_MARKER,
  HIPPO_NOTE_WRITTEN_MARKER,
  HIPPO_STOP_FAILURE_MARKER,
} from './shared.js';
import { compareSemver } from '../../../base/util/version.js';
import {
  type JsonValue,
  isJsonString,
  isJsonObjectLiteral,
  type JsonObject,
} from '../../../base/util/json.js';
import {
  handlerCommands,
  hookArrayContains,
  isHippoCommand,
  runsHippo,
  stripHandlers,
  withoutHandlers,
} from './hook-handlers.js';
import {
  HOOK_TIMEOUT_SECONDS,
  OLD_MEDIUM_TIMEOUT_SECONDS,
  OLD_SHORT_TIMEOUT_SECONDS,
  PROMPT_HOOK_TIMEOUT_SECONDS,
  ensureHooksObject,
  hookAppender,
  nothingInstalled,
  type AppendHook,
  type HookInstallPlan,
} from './install-plan.js';
import type { InstallResult } from './json-hooks.js';

function addIncludeRecentToPinnedCommand(command: string): string {
  if (
    !isHippoCommand(command, HIPPO_PINNED_INJECT_MARKER) ||
    command.includes('--include-recent')
  ) {
    return command;
  }
  return command.includes(' --format ')
    ? command.replace(' --format ', ' --include-recent 5 --format ')
    : `${command} --include-recent 5`;
}

function migratePinnedInjectRecentCommands(hookArray: JsonValue | undefined): boolean {
  if (!Array.isArray(hookArray)) return false;
  let changed = false;
  for (const entry of hookArray) {
    if (!isJsonObjectLiteral(entry)) continue;
    const innerHooks = entry.hooks;
    if (!Array.isArray(innerHooks)) continue;
    for (const hook of innerHooks) {
      if (!isJsonObjectLiteral(hook)) continue;
      if (!isJsonString(hook.command)) continue;
      const next = addIncludeRecentToPinnedCommand(hook.command);
      if (next !== hook.command) {
        hook.command = next;
        changed = true;
      }
    }
  }
  return changed;
}

type ClaudeHooks = Record<string, JsonValue[]>;

interface LegacyHookMigration {
  migratedFromStop: boolean;
  migratedLegacySessionEnd: boolean;
  migratedSplitSessionEnd: boolean;
}

function migrateLegacyClaudeHooks(hooks: ClaudeHooks): LegacyHookMigration {
  const migratedFromStop = stripHandlers(hooks, 'Stop', runsHippo(HIPPO_SLEEP_MARKER));

  // The legacy SessionEnd forms in the file header collapse into `hippo session-end`, but only
  // while that entry is absent.
  let migratedLegacySessionEnd = false;
  let migratedSplitSessionEnd = false;
  if (
    Array.isArray(hooks.SessionEnd) &&
    !hookArrayContains(hooks.SessionEnd, HIPPO_SESSION_END_MARKER)
  ) {
    const kept = withoutHandlers(
      hooks.SessionEnd,
      runsHippo(HIPPO_SLEEP_MARKER, HIPPO_CAPTURE_MARKER),
    );
    if (kept !== null) {
      // Whatever form was removed reports as the split migration; the legacy flag also marks a
      // SessionEnd that held several groups.
      migratedSplitSessionEnd = true;
      migratedLegacySessionEnd = hooks.SessionEnd.length > 1;
      if (kept.length === 0) delete hooks.SessionEnd;
      else hooks.SessionEnd = kept;
    }
  }
  return { migratedFromStop, migratedLegacySessionEnd, migratedSplitSessionEnd };
}

function claudeCommandGroup(command: string, timeout: number, matcher?: string): JsonObject {
  const hooks = [{ type: 'command', command, timeout }];
  return matcher === undefined ? { hooks } : { matcher, hooks };
}

/** Every command hippo has written to Claude Code's settings per event, the legacy forms
 * included; uninstall removes only handlers that run one. */
const CLAUDE_HOOK_MARKERS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['SessionEnd', [HIPPO_SESSION_END_MARKER, HIPPO_SLEEP_MARKER, HIPPO_CAPTURE_MARKER]],
  [
    'SessionStart',
    [HIPPO_LAST_SLEEP_MARKER, HIPPO_SESSION_RULES_MARKER, HIPPO_COMPACT_RESUME_MARKER],
  ],
  ['UserPromptSubmit', [HIPPO_PINNED_INJECT_MARKER]],
  ['PreCompact', [HIPPO_PRE_COMPACT_MARKER]],
  ['PostCompact', [HIPPO_POST_COMPACT_MARKER]],
  ['PostToolUseFailure', [HIPPO_CAPTURE_ERROR_MARKER]],
  ['PostToolUse', [HIPPO_NOTE_WRITTEN_MARKER]],
  ['Stop', [HIPPO_REPLY_SAVE_MARKER, HIPPO_SLEEP_MARKER]],
  ['StopFailure', [HIPPO_STOP_FAILURE_MARKER]],
];

const CLAUDE_HOOK_EVENTS = CLAUDE_HOOK_MARKERS.map(([event]) => event);

/** Creates a missing hooks object or returns null if install would overwrite a non-list event. */
export function ensureClaudeHooks(settings: JsonObject): JsonObject | null {
  return ensureHooksObject(settings, CLAUDE_HOOK_EVENTS);
}

function appendSessionHooks(hooks: ClaudeHooks, append: AppendHook, logFile: string) {
  const installedSessionEnd = append(
    'SessionEnd',
    HIPPO_SESSION_END_MARKER,
    claudeCommandGroup(`hippo session-end --log-file "${logFile}"`, HOOK_TIMEOUT_SECONDS),
  );
  const installedSessionStart = append(
    'SessionStart',
    HIPPO_LAST_SLEEP_MARKER,
    claudeCommandGroup(`hippo last-sleep --path "${logFile}"`, HOOK_TIMEOUT_SECONDS),
  );
  // No matcher: a resumed or cleared session and a compaction lose the rules too, so every source
  // sends them again.
  const installedSessionRules = append(
    'SessionStart',
    HIPPO_SESSION_RULES_MARKER,
    claudeCommandGroup(HIPPO_SESSION_RULES_COMMAND, HOOK_TIMEOUT_SECONDS),
  );

  // Mid-session pinned-rule re-injection: UserPromptSubmit runs every turn, so pinned memories stay
  // in context; the fresh write tail makes lessons saved earlier in the session visible on the next
  // prompt even before they are pinned.
  const migratedPinnedInjectRecent = migratePinnedInjectRecentCommands(hooks.UserPromptSubmit);
  const installedUserPromptSubmit = append(
    'UserPromptSubmit',
    HIPPO_PINNED_INJECT_MARKER,
    claudeCommandGroup(HIPPO_PINNED_INJECT_COMMAND, PROMPT_HOOK_TIMEOUT_SECONDS),
  );
  return {
    installedSessionEnd,
    installedSessionStart,
    installedSessionRules,
    migratedPinnedInjectRecent,
    installedUserPromptSubmit,
  };
}

/** The log is the end line's, since an end that waits behind this save runs in its worker. */
function appendReplySaveHook(append: AppendHook, logFile: string): boolean {
  const command = `${HIPPO_REPLY_SAVE_MARKER} --runtime claude-code --log-file "${logFile}"`;
  const hook = { type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS, async: true };
  return append('Stop', HIPPO_REPLY_SAVE_MARKER, { hooks: [hook] });
}

function appendCompactionHooks(append: AppendHook, compactLog: string) {
  // PreCompact: fires on manual AND auto compaction (no matcher); records it, asks the summarizer
  // for a "Memories for hippo" list and saves a snapshot. The exit-0 contract lives in the verb
  // itself (preCompactHook, src/surface/capture/compact.ts), not in this install-time wiring.
  const installedPreCompact = append(
    'PreCompact',
    HIPPO_PRE_COMPACT_MARKER,
    claudeCommandGroup(`hippo pre-compact --log-file "${compactLog}"`, HOOK_TIMEOUT_SECONDS),
  );

  // SessionStart(compact): a second SessionStart entry beside the unmatched last-sleep one. The
  // matcher is an optimization, not a dependency: compact-resume checks payload.source itself, and
  // the marker check keys on the command string, so this stays idempotent.
  const installedCompactResume = append(
    'SessionStart',
    HIPPO_COMPACT_RESUME_MARKER,
    claudeCommandGroup('hippo compact-resume', HOOK_TIMEOUT_SECONDS, 'compact'),
  );

  // PostCompact: saves the memories the summarizer listed and prints one line, which Claude Code
  // only shows. PreCompact stdout, by contrast, is handed to the summarizer as instructions, so
  // pre-compact prints just the request.
  const installedPostCompact = append(
    'PostCompact',
    HIPPO_POST_COMPACT_MARKER,
    claudeCommandGroup(`hippo post-compact --log-file "${compactLog}"`, HOOK_TIMEOUT_SECONDS),
  );
  return { installedPreCompact, installedCompactResume, installedPostCompact };
}

/** Each hook with a short limit that hippo wrote; only that exact number is known to be hippo's. */
const OLD_LIMITS: ReadonlyArray<readonly [event: string, marker: string, seconds: number]> = [
  ['UserPromptSubmit', HIPPO_PINNED_INJECT_MARKER, OLD_SHORT_TIMEOUT_SECONDS],
  ['SessionStart', HIPPO_LAST_SLEEP_MARKER, OLD_SHORT_TIMEOUT_SECONDS],
  ['SessionStart', HIPPO_SESSION_RULES_MARKER, OLD_SHORT_TIMEOUT_SECONDS],
  ['SessionStart', HIPPO_COMPACT_RESUME_MARKER, OLD_MEDIUM_TIMEOUT_SECONDS],
  ['SessionEnd', HIPPO_SESSION_END_MARKER, OLD_SHORT_TIMEOUT_SECONDS],
  ['PostCompact', HIPPO_POST_COMPACT_MARKER, OLD_MEDIUM_TIMEOUT_SECONDS],
  ['PostToolUseFailure', HIPPO_CAPTURE_ERROR_MARKER, OLD_MEDIUM_TIMEOUT_SECONDS],
  ['PostToolUse', HIPPO_NOTE_WRITTEN_MARKER, OLD_MEDIUM_TIMEOUT_SECONDS],
];

/** The one test of "old limit", so the installer raises exactly what doctor warns about. */
export function handlersOnOldLimits(
  settings: JsonValue,
): { readonly event: string; readonly marker: string; readonly handler: JsonObject }[] {
  const hooks = isJsonObjectLiteral(settings) ? settings.hooks : undefined;
  if (!isJsonObjectLiteral(hooks)) return [];
  return OLD_LIMITS.flatMap(([event, marker, seconds]) => {
    const groups = hooks[event];
    return (Array.isArray(groups) ? groups : [])
      .flatMap((g) => (isJsonObjectLiteral(g) && Array.isArray(g.hooks) ? g.hooks : []))
      .filter(isJsonObjectLiteral)
      .filter(
        (h) =>
          h.timeout === seconds && isJsonString(h.command) && isHippoCommand(h.command, marker),
      )
      .map((handler) => ({ event, marker, handler }));
  });
}

function raiseOldLimits(settings: JsonObject): boolean {
  const old = handlersOnOldLimits(settings);
  for (const { event, handler } of old) {
    handler.timeout =
      event === 'UserPromptSubmit' ? PROMPT_HOOK_TIMEOUT_SECONDS : HOOK_TIMEOUT_SECONDS;
  }
  return old.length > 0;
}

/** Where Claude Code's settings live and where its session, compaction and note hooks log. */
interface ClaudeHookPaths {
  readonly settingsPath: string;
  readonly logFile: string;
  readonly compactLog: string;
  readonly noteLog: string;
  /** The version of the Claude Code on PATH, null when unknown; asked only before a new hook. */
  readonly claudeVersion?: () => string | null;
}

export function planClaudeCodeHooks(
  settings: JsonObject,
  { settingsPath, logFile, compactLog, noteLog, claudeVersion }: ClaudeHookPaths,
  recorded: ReadonlySet<string> = new Set(),
): HookInstallPlan {
  const merge = ensureClaudeHooks(settings);
  if (merge === null) return invalidClaudeSettings(settingsPath);
  // SAFETY: ensureHooksObject left every event hippo appends to absent or an array.
  const hooks = merge as ClaudeHooks;
  const migration = migrateLegacyClaudeHooks(hooks);
  const { append, present, leftOut } = hookAppender(merge, recorded);

  const {
    installedSessionEnd,
    installedSessionStart,
    installedSessionRules,
    migratedPinnedInjectRecent,
    installedUserPromptSubmit,
  } = appendSessionHooks(hooks, append, logFile);
  const installedReplySave = appendReplySaveHook(append, logFile);
  const { installedPreCompact, installedCompactResume, installedPostCompact } =
    appendCompactionHooks(append, compactLog);

  const result: InstallResult = {
    target: 'claude-code',
    settingsPath,
    installedSessionEnd,
    installedReplySave,
    installedSessionStart,
    installedSessionRules,
    installedUserPromptSubmit,
    installedPreCompact,
    installedCompactResume,
    installedPostCompact,
    installedCaptureError: appendCaptureErrorHook(append),
    installedNoteWritten: appendNoteWrittenHook(append, noteLog),
    ...appendStopFailureHook(hooks, append, recorded, claudeVersion),
    migratedPinnedInjectRecent,
    ...migration,
    raisedLimits: raiseOldLimits(settings),
    leftOut,
    invalidJson: false,
  };
  return {
    result,
    write: Object.values(result).some((v) => v === true) ? settings : null,
    present,
  };
}

function invalidClaudeSettings(settingsPath: string): HookInstallPlan {
  return {
    result: { ...nothingInstalled('claude-code', settingsPath), invalidJson: true },
    write: null,
    present: [],
  };
}

function appendCaptureErrorHook(append: AppendHook): boolean {
  // PostToolUseFailure: a failed tool call becomes an error memory, after `hippo capture-error`
  // drops routine failures (interrupts, declined permissions, empty searches) and repeats. Same
  // hook the plugin ships.
  return append(
    'PostToolUseFailure',
    HIPPO_CAPTURE_ERROR_MARKER,
    claudeCommandGroup('hippo capture-error', HOOK_TIMEOUT_SECONDS, '.*'),
  );
}

// Measured on Claude Code 2.1.326: an `Edit(...)` rule does not fire for a Write call, so each tool
// gets its own rule; `//**` reaches any config folder.
const NOTE_WRITTEN_IFS = [
  'Write(//**/projects/*/memory/*.md)',
  'Edit(//**/projects/*/memory/*.md)',
] as const;

function appendNoteWrittenHook(append: AppendHook, noteLog: string): boolean {
  // PostToolUse: a memory note Claude Code just wrote reaches hippo at once, in a detached worker
  // that `hippo note-written` starts. Versions that ignore `if` still get the hook's own path check.
  const command = `hippo note-written --log-file "${noteLog}"`;
  return append('PostToolUse', HIPPO_NOTE_WRITTEN_MARKER, {
    matcher: 'Edit|Write|MultiEdit',
    hooks: NOTE_WRITTEN_IFS.map((condition) => ({
      type: 'command',
      command,
      timeout: HOOK_TIMEOUT_SECONDS,
      if: condition,
    })),
  });
}

// The first Claude Code with the event; an older one can ignore a settings file that names it.
const STOP_FAILURE_SINCE = '2.1.78';

function appendStopFailureHook(
  hooks: ClaudeHooks,
  append: AppendHook,
  recorded: ReadonlySet<string>,
  claudeVersion: (() => string | null) | undefined,
): Pick<InstallResult, 'installedStopFailure' | 'claudeTooOld'> {
  const marker = HIPPO_STOP_FAILURE_MARKER;
  const isNew = !hookArrayContains(hooks.StopFailure, marker) && !recorded.has(marker);
  const version = isNew ? (claudeVersion?.() ?? null) : null;
  if (version !== null && compareSemver(version, STOP_FAILURE_SINCE) < 0) {
    return { installedStopFailure: false, claudeTooOld: version };
  }
  // StopFailure runs when a turn ends on an API error, and the matcher names which one.
  const group = claudeCommandGroup(marker, HOOK_TIMEOUT_SECONDS, 'rate_limit');
  return { installedStopFailure: append('StopFailure', marker, group), claudeTooOld: null };
}

/** The Claude Code handlers uninstall kept that still mention a hippo command (`nice hippo
 * sleep`, `pnpm exec hippo ...`), so the user can be told to remove them by hand. */
export function keptHippoHandlers(hooks: JsonObject): string[] {
  return CLAUDE_HOOK_MARKERS.flatMap(([event, markers]) => {
    const groups = hooks[event];
    return Array.isArray(groups)
      ? handlerCommands(groups).filter((command) => markers.some((m) => command.includes(m)))
      : [];
  });
}

export function uninstallClaudeCodeHooks(hooks: JsonObject): boolean {
  let changed = false;
  for (const [event, markers] of CLAUDE_HOOK_MARKERS) {
    changed = stripHandlers(hooks, event, runsHippo(...markers)) || changed;
  }
  return changed;
}
