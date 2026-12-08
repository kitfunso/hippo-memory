// A Claude Code style transcript built from the hook's real stdout, plus the fixture drivers the exit tests share.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';
import { expect } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { reconstruct } from '../../scripts/z10-reconstruct.mjs';
import { hippo, promptPayload, PROMPT_HOOK, type Project, type RunOptions } from './delivery-boundary.js';
import { writeEntry } from './root-forms.js';

interface Json {
  [key: string]: JsonValue;
}

/** What the exit tests hand the reader beyond the store, session and memory. */
export interface ReadOptions {
  transcript?: string;
  labels?: Json[];
  global?: string | false;
}

interface TurnVerdict {
  event_id: number | null;
  turn_seq: number | null;
  event_type: string | null;
  block_state: string | null;
  outcome: string | null;
  stage: string | null;
  cand_reason: string | null;
  pool: string | null;
  source_store: string | null;
  via_event_id: number | null;
  paired_by: string | null;
  duplicates: number[];
  stage_reached: string | null;
  range: string[] | null;
  why: string | null;
  delivery: string;
}

export interface Verdict {
  class: string;
  reason: string | null;
  store_hash: string;
  tenant_id: string;
  session_id: string;
  memory_id: string | null;
  memory_store: string | null;
  turn: { event_id: number; turn_seq: number | null } | null;
  stage: string | null;
  cand_reason: string | null;
  turns: TurnVerdict[];
  label: Json | null;
  /** The listing entry of the tool failure that stored this lesson; null for any other memory. */
  origin: number | null;
  notes: string[];
}

interface VerdictOptions extends ReadOptions {
  store: string;
  session: string;
  memory?: string;
  key?: string;
}

/** The reader's verdict, typed here because the script is plain JavaScript. */
export function verdictOf(opts: VerdictOptions): Verdict {
  // SAFETY: reconstruct returns exactly the verdict shape the script documents.
  return reconstruct({ global: false, ...opts }) as Verdict;
}

interface TurnSpec {
  /** The text on the transcript's user line. */
  prompt: string;
  /** The hook's stdout; its additionalContext becomes the hippo attachment. */
  stdout?: string;
  /** Replaces the hippo attachment text; null withholds it. */
  attach?: string | null;
  /** False leaves the prompt without any attachment, as a hook that did not run. */
  fired?: boolean;
  /** Adds an image block, so the user content is an array. */
  image?: boolean;
  /** A compact_boundary line right before the prompt. */
  compactBefore?: boolean;
  /** Written as a queued_command attachment under tool results, the way a prompt sent mid-task is. */
  queued?: boolean;
}

interface TranscriptOptions {
  name?: string;
  /** The per-file command, shell and notification lines, before the first prompt. Default true. */
  noise?: boolean;
}

const line = (value: Json): string => JSON.stringify(value);
const user = (content: string | Json[], extra: Json = {}): string =>
  line({ type: 'user', message: { role: 'user', content }, ...extra });
const hookLine = (text: string, hookName = 'UserPromptSubmit'): string =>
  line({
    type: 'attachment',
    attachment: {
      type: 'hook_additional_context',
      content: [text],
      hookName,
      toolUseID: `toolu_${hookName}`,
      hookEvent: 'UserPromptSubmit',
    },
  });

const additionalContextOf = (stdout: string): string => JSON.parse(stdout).hookSpecificOutput.additionalContext;

const toolResult = (id: string): string => user([{ type: 'tool_result', tool_use_id: id, content: 'out' }]);

/** A prompt sent while the agent was busy: Claude Code writes it as an attachment after the tool results, never as a user line. */
const queuedLines = (prompt: string): string[] => [
  line({ type: 'queue-operation', operation: 'enqueue', content: prompt }),
  toolResult('t1'),
  line({ type: 'queue-operation', operation: 'remove', content: prompt }),
  line({
    type: 'attachment',
    attachment: { type: 'queued_command', prompt, commandMode: 'prompt', origin: { kind: 'human' }, humanTurn: true },
  }),
];

function turnLines(turn: TurnSpec): string[] {
  const content: string | Json[] = turn.image
    ? [
        { type: 'text', text: turn.prompt },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      ]
    : turn.prompt;
  const out = [
    ...(turn.compactBefore ? [line({ type: 'system', subtype: 'compact_boundary' })] : []),
    ...(turn.queued ? queuedLines(turn.prompt) : [user(content)]),
  ];
  if (turn.fired === false) return out;
  out.push(hookLine('decoy: another hook wrote this', 'DecoyHook'));
  const attach = turn.attach !== undefined ? turn.attach : turn.stdout ? additionalContextOf(turn.stdout) : null;
  if (attach !== null) out.push(hookLine(attach));
  out.push(user('<meta>caveat for the model</meta>', { isMeta: true }));
  return out;
}

const NOISE = [
  user('<command-name>/clear</command-name>'),
  user('<local-command-stdout>cleared</local-command-stdout>'),
  user('<bash-input>ls</bash-input>'),
  user('<bash-stdout>a b</bash-stdout>'),
  user('<task-notification>background task done</task-notification>'),
];

/** Writes the transcript under the project's scratch folder and returns its path. */
export function writeHostTranscript(p: Project, turns: TurnSpec[], opts: TranscriptOptions = {}): string {
  const file = path.join(p.dir, `${opts.name ?? 'host'}.jsonl`);
  const lines = [...(opts.noise === false ? [] : NOISE), ...turns.flatMap(turnLines)];
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

/** One memory written in-process; pass `created` where row order matters, since same-millisecond rows fall back to random ids. */
export function seed(root: string, content: string, extra: Partial<MemoryEntry> = {}): MemoryEntry {
  const entry = { ...createMemory(content, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }), ...extra };
  writeEntry(root, entry);
  return entry;
}

/** One per-prompt hook call; the run must exit 0. */
export function fire(
  p: Project,
  sessionId: string,
  prompt: string,
  opts: RunOptions & { args?: string[] } = {},
): SpawnSyncReturns<string> {
  const { args = PROMPT_HOOK, ...run } = opts;
  const r = hippo(p, args, { ...run, input: promptPayload(sessionId, prompt) });
  expect(r.status).toBe(0);
  return r;
}
