// The shared shape every agent adapter turns a host payload into, so capture code is written once
// for all runtimes. Field meanings, statuses and how to add a runtime:
// docs/integrations/agent-inventory.md.

import { isJsonObject, isJsonString, tryParseJson, type JsonObject } from '../util/json.js';
import { isPointerSafeId } from '../util/session-id.js';

/** A host lifecycle moment hippo can capture from. */
export type CaptureEvent =
  | 'prompt'
  | 'tool-failure'
  | 'pre-compact'
  | 'post-compact'
  | 'session-start'
  | 'session-end'
  | 'turn-end'
  | 'reset';

/** What hippo read from one host payload, before anything is written. */
export interface CaptureInput {
  readonly runtime: string;
  readonly event: CaptureEvent;
  /** True when no host payload arrived: a person ran the verb by hand. */
  readonly manual: boolean;
  readonly sessionId: string | null;
  readonly cwd: string | null;
  readonly transcriptPath: string | null;
  /** The host's own reason for the event, such as `auto` or `manual` compaction. */
  readonly trigger: string | null;
}

/** The outcome of reading a payload: usable input, a payload hippo refuses, or no payload at
 * all. */
export type CaptureReceipt<I extends CaptureInput = CaptureInput> =
  | { readonly status: 'received'; readonly input: I }
  | { readonly status: 'skipped' | 'unavailable'; readonly reason: string };

/** What a PostCompact payload adds: it always names a session, and carries the summary Claude
 * Code wrote. */
export interface PostCompactInput extends CaptureInput {
  readonly event: 'post-compact';
  readonly sessionId: string;
  /** null when Claude Code sent none; the transcript fills the record later. */
  readonly compactSummary: string | null;
}

/** A PostCompact payload as the hook handler and the spool carry it, with every field the host
 * may omit as null. */
export interface PostCompactPayload {
  sessionId: string;
  trigger: string | null;
  cwd: string | null;
  transcriptPath: string | null;
  /** null when Claude Code sent none; the transcript fills the record later. */
  compactSummary: string | null;
}

/** What one of Cursor's hooks tells hippo: a message with its text, or a compaction without any. */
export type CursorInput = CaptureInput & {
  readonly sessionId: string;
  readonly cwd: string;
} & (
    | {
        readonly event: 'prompt' | 'turn-end';
        readonly text: string;
        /** Cursor's generation id, the same for a prompt and its reply. */
        readonly turnId: string;
      }
    | { readonly event: 'pre-compact' }
  );

/** Working state saved before the host drops context, so the session can resume; it is not a
 * lesson. */
export interface Checkpoint {
  readonly runtime: string;
  readonly sessionId: string | null;
  readonly task: string;
  readonly summary: string;
  readonly nextStep: string;
  readonly savedAt: string;
}

/** How far capture has read one session's source, so a retry resumes instead of re-reading or
 * skipping. */
export interface ProgressCursor {
  readonly runtime: string;
  readonly sessionId: string;
  readonly source: string;
  /** Opaque position in the source, such as a byte offset or the last turn id read. */
  readonly position: string;
  /** The last typed turn read, in the form of `position`, when a save took only typed turns. */
  readonly typed?: string;
  readonly updatedAt: string;
}

/** A string guard that avoids `typeof`; it matches it for every value `JSON.parse` can produce. */
export function isStringValue<T>(value: T): value is T & string {
  return String(value) === value;
}

/** An object guard that avoids `typeof`. It accepts what `typeof` calls "object" (other than null)
 * or "function", from any realm and with any prototype, so it is not `typeof === 'object'`. */
export function isObjectLike<T>(value: T): value is T & object {
  return Object(value) === value;
}

/** A function guard, kept beside the other guards so a caller needs no inline `typeof`. */
export function isCallable<F>(value: F | undefined): value is F {
  return typeof value === 'function';
}

/** The hook runtimes a `--runtime` flag names; absent means Claude Code. */
export type HookRuntime = 'claude-code' | 'copilot' | 'codex' | 'cursor';

/** Codex and Cursor send this when they keep no transcript of the chat. */
export const NO_TRANSCRIPT_NAMED = 'the payload names no transcript (transcript_path is null)';

/** True for no stdin or whitespace only. */
function isBlank(stdinText: string | undefined): boolean {
  return !stdinText || stdinText.trim() === '';
}

/** The JSON object in stdin, or null for blank, non-JSON, array and scalar text. */
function parseObject(stdinText: string | undefined): JsonObject | null {
  const payload = tryParseJson((stdinText ?? '').trim());
  return isJsonObject(payload) ? payload : null;
}

/** A string field of a parsed payload; null when there is no payload, the key is absent or the
 * value is no string. */
function stringField(payload: JsonObject | null, key: string): string | null {
  const value = payload?.[key];
  return isJsonString(value) ? value : null;
}

function noPayloadInTime(label: string): CaptureReceipt<never> {
  return {
    status: 'unavailable',
    reason: `no ${label} payload arrived before the stdin wait window closed`,
  };
}

function manualRun(runtime: string, event: CaptureEvent): CaptureReceipt {
  const input = {
    runtime,
    event,
    manual: true,
    sessionId: null,
    cwd: null,
    transcriptPath: null,
    trigger: null,
  };
  return { status: 'received', input };
}

/** Reads a Claude Code or Codex PreCompact payload, or a Copilot one after stdin.ts mapped it to the
 * same snake_case keys; only an empty stdin counts as a manual run. */
export function readClaudeCodePreCompact(
  stdinText: string | undefined,
  timedOut: boolean,
  runtime: HookRuntime = 'claude-code',
): CaptureReceipt {
  const empty = isBlank(stdinText);
  if (timedOut && empty) return noPayloadInTime('PreCompact');
  if (empty) return manualRun(runtime, 'pre-compact');
  const payload = parseObject(stdinText);
  const transcriptPath = stringField(payload, 'transcript_path');
  if (runtime === 'codex' && payload?.transcript_path === null) {
    return { status: 'skipped', reason: NO_TRANSCRIPT_NAMED };
  }
  // A bad payload is skipped, never treated as manual: discovery could pick up another session's
  // transcript.
  if (transcriptPath === null) {
    return {
      status: 'skipped',
      reason: 'malformed or incomplete PreCompact payload (missing string transcript_path)',
    };
  }
  // Path shape only: CLAUDE_CONFIG_DIR can move the transcript root, and a same-user process can
  // already read every transcript.
  if (!/\.jsonl$/i.test(transcriptPath)) {
    return {
      status: 'skipped',
      reason: `payload transcript_path is not a .jsonl file: ${transcriptPath}`,
    };
  }
  return {
    status: 'received',
    input: {
      runtime,
      event: 'pre-compact',
      manual: false,
      sessionId: stringField(payload, 'session_id'),
      cwd: stringField(payload, 'cwd'),
      transcriptPath,
      trigger: stringField(payload, 'trigger'),
    },
  };
}

/** A whole session's end, one reply's whole close, or only what the person typed. */
export type SaveClose = 'full' | 'turn' | 'notes';

/** The close for a host's event and the raw `--runtime`; null for a reply hook that fits no host. */
export function closeOf(
  event: string | null,
  runtime: string | undefined,
  replyHook: boolean,
): SaveClose | null {
  if (!replyHook) return 'full';
  if (runtime === 'copilot') {
    // VS Code and the Copilot CLI share one hook line, and VS Code never sends a session end.
    if (event === 'Stop') return 'turn';
    return event === 'agentStop' ? 'notes' : null;
  }
  // A VS Code Stop hook a person wrote can name no runtime, as 3.44.0 allowed.
  if (runtime === undefined) return event === 'Stop' ? 'turn' : null;
  return event === 'Stop' && (runtime === 'claude-code' || runtime === 'codex') ? 'notes' : null;
}

/** What a reply's end adds: how much its save does. It always names a session. */
export interface ReplyEndInput extends CaptureInput {
  readonly event: 'turn-end';
  readonly sessionId: string;
  readonly close: SaveClose;
}

/** Pass the raw stdin: stdin.ts would give a Copilot CLI agentStop VS Code's snake_case keys. */
export function readReplyEnd(
  stdinText: string | undefined,
  timedOut: boolean,
  runtime: string | undefined,
): CaptureReceipt<ReplyEndInput> {
  if (isBlank(stdinText)) {
    return timedOut
      ? noPayloadInTime('Stop')
      : { status: 'skipped', reason: 'no payload: a reply is saved only from its hook' };
  }
  const payload = parseObject(stdinText);
  const named = stringField(payload, 'hook_event_name');
  const copilotCli = named === null && stringField(payload, 'stopReason') !== null;
  const close = closeOf(copilotCli ? 'agentStop' : named, runtime, true);
  if (close === null) {
    return { status: 'skipped', reason: `not a reply's end of --runtime ${runtime ?? '(none)'}` };
  }
  const transcriptPath = stringField(payload, copilotCli ? 'transcriptPath' : 'transcript_path');
  if (transcriptPath === null || !/\.jsonl$/i.test(transcriptPath)) {
    return { status: 'skipped', reason: 'the payload names no .jsonl transcript' };
  }
  const sessionId = stringField(payload, copilotCli ? 'sessionId' : 'session_id');
  if (!sessionId) return { status: 'skipped', reason: 'the payload has no session id' };
  return {
    status: 'received',
    input: {
      runtime: close === 'turn' ? 'vscode' : (runtime ?? ''),
      event: 'turn-end',
      manual: false,
      sessionId,
      cwd: stringField(payload, 'cwd'),
      transcriptPath,
      trigger: null,
      close,
    },
  };
}

/** Reads a Claude Code or Codex PostCompact payload; it must name a session, but needs no
 * transcript_path. */
export function readClaudeCodePostCompact(
  stdinText: string | undefined,
  timedOut: boolean,
  runtime: HookRuntime = 'claude-code',
): CaptureReceipt<PostCompactInput> {
  if (timedOut && isBlank(stdinText)) return noPayloadInTime('PostCompact');
  const payload = parseObject(stdinText);
  const sessionId = stringField(payload, 'session_id');
  if (!sessionId) return { status: 'skipped', reason: 'no PostCompact payload naming a session' };
  return {
    status: 'received',
    input: {
      runtime,
      event: 'post-compact',
      manual: false,
      sessionId,
      cwd: stringField(payload, 'cwd'),
      transcriptPath: stringField(payload, 'transcript_path'),
      trigger: stringField(payload, 'trigger'),
      compactSummary: stringField(payload, 'compact_summary'),
    },
  };
}

/** Reads a Claude Code SessionEnd payload, or a Copilot one after stdin.ts mapped it to the same
 * snake_case keys; only an empty stdin counts as a manual run. */
export function readSessionEnd(
  stdinText: string | undefined,
  timedOut: boolean,
  runtime: HookRuntime = 'claude-code',
): CaptureReceipt {
  const empty = isBlank(stdinText);
  if (timedOut && empty) return noPayloadInTime('SessionEnd');
  if (empty) return manualRun(runtime, 'session-end');
  const payload = parseObject(stdinText);
  if (!payload) {
    return { status: 'skipped', reason: 'malformed SessionEnd payload (not a JSON object)' };
  }
  return {
    status: 'received',
    input: {
      runtime,
      event: 'session-end',
      manual: false,
      sessionId: stringField(payload, 'session_id') || null,
      cwd: stringField(payload, 'cwd'),
      transcriptPath: stringField(payload, 'transcript_path') || null,
      // Both hosts name a session end's trigger `reason`.
      trigger: stringField(payload, 'reason'),
    },
  };
}

/** Cursor names a Windows folder `/c:/x`; Node takes `c:/x`. */
function firstWorkspaceFolder(payload: JsonObject): string | null {
  const roots = payload.workspace_roots;
  const first = Array.isArray(roots) ? roots[0] : undefined;
  return isJsonString(first) && first.trim() !== '' ? first.replace(/^\/(?=[a-z]:)/i, '') : null;
}

/** Reads the payload of Cursor's beforeSubmitPrompt, afterAgentResponse or preCompact hook. A message
 * hippo cannot place, in a chat or in a folder, is refused. */
export function readCursorHook(
  stdinText: string | undefined,
  timedOut: boolean,
): CaptureReceipt<CursorInput> {
  const refused = (reason: string) => ({ status: 'skipped', reason }) as const;
  if (isBlank(stdinText)) return timedOut ? noPayloadInTime('Cursor') : refused('no payload');
  const payload = parseObject(stdinText);
  if (payload === null) return refused('the payload is not a JSON object');
  const sessionId = stringField(payload, 'conversation_id');
  if (sessionId === null || !isPointerSafeId(sessionId)) {
    return refused('the payload has no conversation id that can name a file');
  }
  const cwd = firstWorkspaceFolder(payload);
  if (cwd === null) return refused('the payload names no workspace folder');
  const common = {
    runtime: 'cursor',
    manual: false,
    sessionId,
    cwd,
    transcriptPath: stringField(payload, 'transcript_path'),
    trigger: stringField(payload, 'trigger'),
  };
  const name = stringField(payload, 'hook_event_name');
  if (name === 'preCompact') {
    return { status: 'received', input: { ...common, event: 'pre-compact' } };
  }
  if (name !== 'beforeSubmitPrompt' && name !== 'afterAgentResponse') {
    return refused(`hippo saves nothing at another event (${name})`);
  }
  const typed = name === 'beforeSubmitPrompt';
  const text = stringField(payload, typed ? 'prompt' : 'text');
  if (text === null || text.trim() === '') return refused(`the ${name} payload has no text`);
  const turnId = stringField(payload, 'generation_id') ?? '';
  const event = typed ? 'prompt' : 'turn-end';
  return { status: 'received', input: { ...common, event, text, turnId } };
}
