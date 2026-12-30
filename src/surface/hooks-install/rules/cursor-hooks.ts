// Cursor's hooks.json: flat { command, timeout } entries under each event. hippo appends its own and
// removes exactly those.
import {
  isJsonObjectLiteral,
  isJsonString,
  type JsonObject,
  type JsonValue,
} from '../../../base/util/json.js';
import {
  HOOK_LONG_TIMEOUT_SECONDS,
  ensureHooksObject,
  nothingInstalled,
  type HookInstallPlan,
} from './install-plan.js';
import type { InstallResult } from './json-hooks.js';
import { hippoCommand } from './mcp-config.js';
import { HIPPO_PRE_COMPACT_MARKER, HIPPO_SESSION_END_MARKER } from './shared.js';

interface CursorHook {
  readonly event: string;
  readonly command: string;
  readonly timeout: number;
  readonly field: 'installedUserPromptSubmit' | 'installedSessionEnd' | 'installedPreCompact';
}

// Set high from the first release: a host that ties trust to an entry cannot have it raised later.
const PROMPT_TIMEOUT_SECONDS = 15;

const TURN_COMMAND = `${HIPPO_SESSION_END_MARKER} --turn --runtime cursor`;

const CURSOR_HOOKS: readonly CursorHook[] = [
  {
    event: 'beforeSubmitPrompt',
    command: TURN_COMMAND,
    timeout: PROMPT_TIMEOUT_SECONDS,
    field: 'installedUserPromptSubmit',
  },
  {
    event: 'afterAgentResponse',
    command: TURN_COMMAND,
    timeout: HOOK_LONG_TIMEOUT_SECONDS,
    field: 'installedSessionEnd',
  },
  {
    event: 'preCompact',
    command: `${HIPPO_PRE_COMPACT_MARKER} --runtime cursor`,
    timeout: HOOK_LONG_TIMEOUT_SECONDS,
    field: 'installedPreCompact',
  },
];

/** Whether a hooks.json entry is the one hippo writes for `hook`, in its plain or its Windows form. */
function isHippos(entry: JsonValue, { command }: CursorHook): boolean {
  if (!isJsonObjectLiteral(entry) || !isJsonString(entry.command)) return false;
  return entry.command.replace(/^hippo\.cmd /, 'hippo ') === command;
}

const holds = (hooks: JsonObject, hook: CursorHook): boolean => {
  const entries = hooks[hook.event];
  return Array.isArray(entries) && entries.some((entry) => isHippos(entry, hook));
};

/** Whether a parsed hooks.json has a hook of hippo's that runs `hippo <verb>`. */
export function holdsCursorHooks(settings: JsonValue | undefined, verb: string): boolean {
  if (!isJsonObjectLiteral(settings) || !isJsonObjectLiteral(settings.hooks)) return false;
  const { hooks } = settings;
  return CURSOR_HOOKS.some(
    (hook) => hook.command.startsWith(`hippo ${verb} `) && holds(hooks, hook),
  );
}

/** The hooks object to append to, or null for a file hippo must not change: Cursor's page describes
 * version 1 only. */
function editableHooks(settings: JsonValue | undefined): JsonObject | null {
  if (!isJsonObjectLiteral(settings)) return null;
  settings.version ??= 1;
  if (settings.version !== 1) return null;
  return ensureHooksObject(
    settings,
    CURSOR_HOOKS.map(({ event }) => event),
  );
}

/** Adds each hook the file lacks, except one the user removed after an earlier install. */
export function planCursorHooks(
  settingsPath: string,
  settings: JsonValue | undefined,
  recorded: ReadonlySet<string> = new Set(),
): HookInstallPlan {
  const result: InstallResult = nothingInstalled('cursor', settingsPath);
  const hooks = editableHooks(settings);
  if (settings === undefined || hooks === null) {
    return { result: { ...result, invalidJson: true }, write: null, present: [] };
  }
  const present: string[] = [];
  const leftOut: string[] = [];
  let changed = false;
  for (const hook of CURSOR_HOOKS) {
    // Two events share one command, so the record names both.
    const marker = `${hook.event}: ${hook.command}`;
    const lacks = !holds(hooks, hook);
    if (lacks && recorded.has(marker)) {
      leftOut.push(marker);
      continue;
    }
    present.push(marker);
    if (!lacks) continue;
    const command = hook.command.replace(/^hippo/, hippoCommand());
    const entries = hooks[hook.event];
    hooks[hook.event] = [
      ...(Array.isArray(entries) ? entries : []),
      { command, timeout: hook.timeout },
    ];
    result[hook.field] = true;
    changed = true;
  }
  return { result: { ...result, leftOut }, write: changed ? settings : null, present };
}

/** Removes hippo's own entries and an event left empty; true when it changed `hooks`. */
export function uninstallCursorHooks(hooks: JsonObject): boolean {
  let changed = false;
  for (const hook of CURSOR_HOOKS) {
    const entries = hooks[hook.event];
    if (!Array.isArray(entries) || !holds(hooks, hook)) continue;
    const kept = entries.filter((entry) => !isHippos(entry, hook));
    if (kept.length > 0) hooks[hook.event] = kept;
    else delete hooks[hook.event];
    changed = true;
  }
  return changed;
}
