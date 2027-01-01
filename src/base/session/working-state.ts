// The rules a session's working state follows once its fields are read: the scrub, the caps, the
// fit after a mask and the merge with a saved snapshot. Its caller reads the transcript.
import type { Rejections } from '../ports/store/rejections.js';
import { maskEmails, redactSecretsStrict } from '../util/secret-detect.js';
import { truncateCodePointSafe } from '../util/limits.js';

const PRE_COMPACT_TASK_CAP = 200;
const PRE_COMPACT_SUMMARY_CAP = 2000;
const PRE_COMPACT_NEXT_STEP_CAP = 500;
/** How far past the cut a trim looks for a line start, so a trimmed summary does not open
 * mid-line. */
const LINE_ALIGN_WINDOW_CHARS = 200;
const TRIM_MARKER = '[...earlier turns trimmed]\n';
const TYPED_CAP = 1000;
const FIRST_TYPED_CAP = 500;
const LIST_JOIN = '\n- ';
const REPLY_HEADING = '\n\n## Assistant Responses\n';

/** The longest each field of a derived working state can be, so a check of a sent working state
 * imports these instead of copying them. */
export const WORKING_STATE_CAPS = {
  task: PRE_COMPACT_TASK_CAP,
  summary: PRE_COMPACT_SUMMARY_CAP + TRIM_MARKER.length,
  next_step: PRE_COMPACT_NEXT_STEP_CAP,
} as const;

/** Published in snake_case, as a transcript read and a caller's request carry it; the port
 * spells it camelCase. */
export type WorkingState = { task: string; summary: string; next_step: string };

/** A working state in the store port's field names. */
export interface SnapshotFields {
  readonly task: string;
  readonly summary: string;
  readonly nextStep: string;
}

/** A saved snapshot as the merge reads it: its fields and the session that saved it. */
type SavedSnapshot = SnapshotFields & { readonly sessionId: string | null };

export function snapshotFields(state: WorkingState): SnapshotFields {
  return { task: state.task, summary: state.summary, nextStep: state.next_step };
}

/** Cuts each field to {@link WORKING_STATE_CAPS}, for after a scrub, as a mask can run longer
 * than what it hides. */
export function fitWorkingState(state: WorkingState): WorkingState {
  return {
    task: truncateCodePointSafe(state.task, WORKING_STATE_CAPS.task),
    summary: fitSummary(state.summary),
    next_step: truncateCodePointSafe(state.next_step, WORKING_STATE_CAPS.next_step),
  };
}

/** The state without each list item or paragraph that names a person who was deleted after the chat
 * began; null when no words are left. An unknown start counts as before every delete. */
export async function withoutDeletedPeople(
  { rejections }: { readonly rejections?: Pick<Rejections, 'forgottenAmong'> },
  tenantId: string,
  state: WorkingState | null,
  chatStartedAt?: string,
): Promise<WorkingState | null> {
  if (state === null) return null;
  const named = async (texts: readonly string[]): Promise<readonly boolean[]> => {
    const checks = texts.map((content) => ({
      row: { content },
      projectNames: [],
      saidAt: chatStartedAt,
      onlyNames: true as const,
    }));
    return (await rejections?.forgottenAmong?.(tenantId, checks)) ?? [];
  };
  const without = async (text: string): Promise<string> => {
    if (!(await named([text])).includes(true)) return text;
    const parts = text.split(/\n(?=- |#|\n)/);
    const held = await named(parts);
    const left = parts.filter((_, i) => !held[i]).join('\n');
    // A name can stand over two parts, and headings alone would replace the summary that a person saved.
    return /^[^\s#[]/m.test(left) && !(await named([left])).includes(true) ? left : '';
  };
  const task = await without(state.task);
  const summary = await without(state.summary);
  const next_step = await without(state.next_step);
  return task || summary || next_step ? { task, summary, next_step } : null;
}

/** Cuts a summary past its cap from the replies, so the person's words stay whole. One with no
 * reply heading, or whose typed part alone is over the cap, keeps its newest end. */
function fitSummary(summary: string): string {
  // Re-trimming a summary that fits would drop its head again.
  if (summary.length <= WORKING_STATE_CAPS.summary) return summary;
  const at = summary.lastIndexOf(REPLY_HEADING, PRE_COMPACT_SUMMARY_CAP - REPLY_HEADING.length);
  if (at < 0) return truncateKeepNewest(summary, PRE_COMPACT_SUMMARY_CAP);
  const head = summary.slice(0, at + REPLY_HEADING.length);
  const room = PRE_COMPACT_SUMMARY_CAP - head.length;
  return head + truncateKeepNewest(summary.slice(head.length), room);
}

/** The typed messages as list lines: all of them when they fit, else the first and then the
 * newest that fit whole. */
function typedLines(typed: readonly string[]): string[] {
  const listed = (text: string): string => `- ${text}`;
  if (typed.join(LIST_JOIN).length <= TYPED_CAP) return typed.map(listed);
  const rest = typed.slice(1);
  const restLength = rest.reduce((sum, text) => sum + text.length + LIST_JOIN.length, 0);
  // The first message states the task and its limits, so it never falls off.
  const firstCap = Math.max(FIRST_TYPED_CAP, TYPED_CAP - restLength);
  const first = truncateCodePointSafe(typed[0]!, firstCap);
  const newest: string[] = [];
  let room = TYPED_CAP - first.length;
  for (const text of [...rest].reverse()) {
    if (text.length + LIST_JOIN.length > room) {
      if (newest.length === 0) newest.push(truncateCodePointSafe(text, room - LIST_JOIN.length));
      break;
    }
    newest.unshift(text);
    room -= text.length + LIST_JOIN.length;
  }
  const gap = newest.length < rest.length ? [TRIM_MARKER.trimEnd()] : [];
  return [listed(first), ...gap, ...newest.map(listed)];
}

/** A working state's summary: the person's own words first, then the newest replies in what is
 * left of the cap; '' with neither. */
export function workingSummary(typed: readonly string[], replies: readonly string[]): string {
  if (typed.length === 0 && replies.length === 0) return '';
  // Masked before the cut, so no cut leaves half a secret.
  const scrub = (text: string): string => maskEmails(redactSecretsStrict(text));
  const lines = typedLines(typed.map(scrub));
  const asked = ['# Session Summary', '', '## User Messages', ...lines].join('\n');
  const head = `${asked}${REPLY_HEADING}`;
  const tail = scrub(replies.join('\n\n'));
  return head + truncateKeepNewest(tail, PRE_COMPACT_SUMMARY_CAP - head.length);
}

/** Each empty field falls back to `existing`'s, since a tool-heavy tail derives no task, but
 * never another session's, which would pass compact-resume's session check; null when all are
 * empty, so blanks never replace a snapshot. */
export function mergeWorkingState(
  derived: WorkingState,
  existing: SavedSnapshot | null,
  sessionId: string | null,
): SnapshotFields | null {
  const fallback =
    existing !== null &&
    (existing.sessionId === null || sessionId === null || existing.sessionId === sessionId)
      ? existing
      : null;
  const merged = {
    task: derived.task || (fallback?.task ?? ''),
    summary: derived.summary || (fallback?.summary ?? ''),
    nextStep: derived.next_step || (fallback?.nextStep ?? ''),
  };
  return merged.task || merged.summary || merged.nextStep ? merged : null;
}

/**
 * Keeps the LAST maxChars behind a trim marker, aligned to a nearby line start: the summary runs
 * oldest first, so a head cap would drop the newest working state. */
export function truncateKeepNewest(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1; // never start on a low surrogate
  const nl = text.indexOf('\n', start);
  if (nl !== -1 && nl + 1 < text.length && nl - start < LINE_ALIGN_WINDOW_CHARS) start = nl + 1;
  return TRIM_MARKER + text.slice(start);
}

/**
 * The working state of a session's raw last user turn, summary and last reply: secrets scrubbed
 * and capped, '' where none; null when all three are blank. */
export function workingStateOf({
  rawTask,
  rawSummary,
  rawNextStep,
}: {
  readonly rawTask: string;
  readonly rawSummary: string;
  readonly rawNextStep: string;
}): WorkingState | null {
  if (!rawTask.trim() && !rawSummary.trim() && !rawNextStep.trim()) return null;
  // These fields skip the capture content gate and reach a prompt, so the strict scrub runs. The
  // caps protect the re-injection token budget and never split a surrogate pair; `hippo snapshot
  // save` stays uncapped.
  const task = maskEmails(redactSecretsStrict(rawTask));
  const summary = maskEmails(redactSecretsStrict(rawSummary));
  const nextStep = maskEmails(redactSecretsStrict(rawNextStep));
  return {
    task: task.trim() ? truncateCodePointSafe(task, PRE_COMPACT_TASK_CAP) : '',
    summary: summary.trim() ? fitSummary(summary) : '',
    next_step: nextStep.trim() ? truncateCodePointSafe(nextStep, PRE_COMPACT_NEXT_STEP_CAP) : '',
  };
}
