import { claudeConfigDir, claudeHomeIsSet } from '../../base/util/agent-homes.js';
import { processHomes } from '../../host/agent-homes.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isObjectLike,
  isStringValue,
  readSessionEnd,
} from '../../base/session/capture-contract.js';
import { chatLineTurn } from './chat-line-transcript.js';
import { copilotTurn } from './copilot-transcript.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import { tryParseJson } from '../../base/util/json.js';

const RECENT_USER_TURNS = 20;
const RECENT_ASSISTANT_TURNS = 10;

/**
 * Build a compact text summary from a Claude Code / OpenCode / Copilot JSONL transcript: plain
 * user messages and the final assistant text chunk, without thinking, tool_use and tool_result
 * noise. Exported for tests. */

/** Leading markers of the lines Claude Code writes with type 'user' that no person typed: commands,
 * `!` shell input and output, task notices. */
const CLAUDE_CODE_COMMAND_PREFIXES = [
  '<local-command-',
  '<command-name>',
  '<command-message>',
  '<command-args>',
  '<bash-input>',
  '<bash-stdout>',
  '<bash-stderr>',
  '<task-notification>',
];

/**
 * Transcript-line flags isNonHumanUserLine reads (any may be absent); `promptSource: 'system'`
 * marks Claude Code's own notices.
 */
interface TranscriptLineFlags {
  type?: unknown;
  isMeta?: unknown;
  isSidechain?: unknown;
  isCompactSummary?: unknown;
  promptSource?: unknown;
  entrypoint?: unknown;
}

/** `claude -p`, the Agent SDKs and the GitHub action: a program writes these sessions' user turns.
 * promptSource cannot tell them apart, since VS Code and Desktop also stamp a typed prompt 'sdk'. */
const SCRIPTED_CLAUDE_ENTRYPOINT = /^(?:sdk-|claude-code-github-action$)/;

/** How to read a scripted session's user turns; the roots read HIPPO_CAPTURE_SCRIPTED into it. */
export interface TranscriptReadOptions {
  /** A test harness that plays the person through `claude -p` or `codex exec` sets this. */
  readonly scriptedIsHuman?: boolean;
  /** Also give a turn for the words typed after a skill command; only the handoff asks. */
  readonly skillWords?: boolean;
}

function isProgramLine(entry: TranscriptLineFlags, opts: TranscriptReadOptions): boolean {
  return (
    entry.isMeta === true ||
    entry.isSidechain === true ||
    entry.isCompactSummary === true ||
    entry.promptSource === 'system' ||
    (isStringValue(entry.entrypoint) &&
      SCRIPTED_CLAUDE_ENTRYPOINT.test(entry.entrypoint) &&
      opts.scriptedIsHuman !== true)
  );
}

function isNonHumanUserLine(
  entry: TranscriptLineFlags,
  content: string,
  opts: TranscriptReadOptions,
): boolean {
  const head = content.trimStart();
  return isProgramLine(entry, opts) || CLAUDE_CODE_COMMAND_PREFIXES.some((p) => head.startsWith(p));
}

interface TranscriptMessage {
  content?: unknown;
}

const NON_HUMAN_BLOCK_PREFIXES = ['<ide_', '[Request interrupted by user'];

/** A user line's text; VS Code stores prompts as text blocks, beside its own open-file, selection
 * and interrupt blocks. */
function userLineText({ content }: TranscriptMessage): string {
  let text = '';
  if (isStringValue(content)) {
    text = content;
  } else if (
    Array.isArray(content) &&
    !content.some((b) => isObjectLike(b) && 'type' in b && b.type === 'tool_result')
  ) {
    const parts: string[] = [];
    for (const block of content) {
      const blockText =
        isObjectLike(block) && 'type' in block && block.type === 'text' && 'text' in block
          ? block.text
          : undefined;
      if (
        isStringValue(blockText) &&
        !NON_HUMAN_BLOCK_PREFIXES.some((p) => blockText.trimStart().startsWith(p))
      ) {
        parts.push(blockText);
      }
    }
    text = parts.join('\n');
  }
  return text.trim();
}

/** The human's words on a Claude Code user line, '' when none. */
export function humanUserText(
  entry: TranscriptLineFlags,
  message: TranscriptMessage,
  opts: TranscriptReadOptions = {},
): string {
  const text = userLineText(message);
  return text && !isNonHumanUserLine(entry, text, opts) ? text : '';
}

/** A skill or custom command line starts with its message, a built-in one with its name. */
const SKILL_COMMAND = /^<command-message>[\s\S]*?<command-args>([\s\S]*?)<\/command-args>/;

/** What the person typed after a skill command, '' for any other line. */
function skillWords(
  entry: TranscriptLineFlags,
  message: TranscriptMessage,
  opts: TranscriptReadOptions,
): string {
  if (!opts.skillWords || isProgramLine(entry, opts)) return '';
  return SKILL_COMMAND.exec(userLineText(message))?.[1]?.trim() ?? '';
}

export interface SessionTurn {
  role: 'user' | 'assistant';
  text: string;
  /** When the line was written; a forked session's copied lines keep theirs. */
  at?: string;
  /** The transcript line's own id, where the line has one. */
  lineId?: string;
  /** Typed after a skill command: the handoff reads it, capture and the digest do not. */
  skill?: true;
}

export interface TranscriptRecord extends TranscriptLineFlags {
  message?: unknown;
  payload?: unknown;
  attachment?: unknown;
  cwd?: unknown;
}

/** Claude Code stores a prompt typed while the agent works as a `queued_command` attachment; this
 * gives it as the user line it stands for, and any other line as it is. */
export function queuedPromptAsUserLine(entry: TranscriptRecord): TranscriptRecord {
  if (entry.type !== 'attachment' || !isObjectLike(entry.attachment)) return entry;
  const { type, commandMode, origin, prompt }: QueuedCommand = entry.attachment;
  const typed =
    type === 'queued_command' &&
    commandMode === 'prompt' &&
    isObjectLike(origin) &&
    'kind' in origin &&
    origin.kind === 'human';
  return typed ? { ...entry, type: 'user', message: { content: prompt } } : entry;
}

/** An agent's message, a plugin or a task notice queues the same way under another `origin.kind`. */
interface QueuedCommand {
  type?: unknown;
  commandMode?: unknown;
  origin?: unknown;
  prompt?: unknown;
}

export function collectSessionTurns(
  jsonl: string,
  visit?: (record: TranscriptRecord) => void,
  opts: TranscriptReadOptions = {},
): SessionTurn[] {
  const lines = jsonl.split('\n').filter((l) => l.trim());
  const turns: SessionTurn[] = [];
  let scriptedCodex = false;

  for (const line of lines) {
    const entry: unknown = tryParseJson(line);
    if (!isObjectLike(entry)) continue;
    if (!('type' in entry)) {
      const chat = chatLineTurn(entry);
      if (chat) turns.push(chat);
      continue;
    }
    visit?.(entry);
    scriptedCodex ||= codexProgram(entry) !== null;

    const copilot = copilotTurn(entry);
    const turn = copilot ?? claudeCodeTurn(queuedPromptAsUserLine(entry), opts) ?? codexTurn(entry);
    if (turn === null) continue;
    if (turn.role === 'user' && scriptedCodex && opts.scriptedIsHuman !== true) continue;
    const at = 'timestamp' in entry ? entry.timestamp : undefined;
    // A Copilot line carries its id as `id`.
    const { uuid, id }: TranscriptRecord & { uuid?: unknown; id?: unknown } = entry;
    const lineId = copilot ? id : uuid;
    turns.push({
      ...turn,
      ...(isStringValue(at) && { at }),
      ...(isStringValue(lineId) && { lineId }),
    });
  }

  return turns;
}

/** Codex names its driver once, in session_meta: `codex exec` and a sub-agent are programs. */
export function codexProgram(entry: TranscriptRecord): 'exec' | 'sub-agent' | null {
  if (entry.type !== 'session_meta' || !isObjectLike(entry.payload)) return null;
  const source = 'source' in entry.payload ? entry.payload.source : undefined;
  if (source === 'exec') return 'exec';
  return isObjectLike(source) && 'subagent' in source ? 'sub-agent' : null;
}

/**
 * The turn a Claude Code `user` or `assistant` line carries; null for any other line or one with no
 * human or reply text.
 */
function claudeCodeTurn(entry: TranscriptRecord, opts: TranscriptReadOptions): SessionTurn | null {
  if (entry.type !== 'user' && entry.type !== 'assistant') return null;
  const message = 'message' in entry && isObjectLike(entry.message) ? entry.message : undefined;
  if (!message) return null;
  const content = 'content' in message ? message.content : undefined;

  if (entry.type === 'user') {
    const text = humanUserText(entry, message, opts);
    if (text) return { role: 'user', text };
    const words = skillWords(entry, message, opts);
    return words ? { role: 'user', text: words, skill: true } : null;
  }
  if (!Array.isArray(content)) return null;
  // Keep assistant text blocks; drop thinking + tool_use
  const chunks: string[] = [];
  for (const block of content) {
    if (isObjectLike(block)) {
      const blockText =
        'type' in block && block.type === 'text' && 'text' in block ? block.text : undefined;
      if (isStringValue(blockText) && blockText.trim()) {
        chunks.push(blockText.trim());
      }
    }
  }
  return chunks.length > 0 ? { role: 'assistant', text: chunks.join('\n') } : null;
}

// Codex stores its own context as user messages: the AGENTS.md text, and one tagged block each for
// the environment and app state.
const CODEX_INJECTED_USER_TEXT =
  /^(?:# AGENTS\.md instructions\b|<([A-Za-z][\w-]*)(?:\s[^>]*)?>[\s\S]*<\/\1>$)/;

// Codex rollout transcript shape: response_item -> payload.message
export function codexTurn(entry: TranscriptRecord): SessionTurn | null {
  if (entry.type !== 'response_item') return null;
  const payload = 'payload' in entry && isObjectLike(entry.payload) ? entry.payload : undefined;
  if (!payload || !('type' in payload) || payload.type !== 'message') return null;
  const role = 'role' in payload ? payload.role : undefined;
  const content = 'content' in payload ? payload.content : undefined;
  if (!Array.isArray(content)) return null;

  const chunks: string[] = [];
  for (const block of content) {
    if (!isObjectLike(block)) continue;
    const blockType = 'type' in block ? block.type : undefined;
    const blockText = 'text' in block ? block.text : undefined;
    if (
      role === 'user' &&
      blockType === 'input_text' &&
      isStringValue(blockText) &&
      blockText.trim() &&
      !CODEX_INJECTED_USER_TEXT.test(blockText.trim())
    ) {
      chunks.push(blockText.trim());
    }
    if (
      role === 'assistant' &&
      blockType === 'output_text' &&
      isStringValue(blockText) &&
      blockText.trim()
    ) {
      chunks.push(blockText.trim());
    }
  }

  if (chunks.length === 0) return null;
  if (role === 'user') return { role: 'user', text: chunks.join('\n') };
  if (role === 'assistant') return { role: 'assistant', text: chunks.join('\n') };
  return null;
}

export function summariseTranscript(jsonl: string, opts: TranscriptReadOptions = {}): string {
  return summarizeSessionTurns(collectSessionTurns(jsonl, undefined, opts));
}

/** `turns` cut into runs that `sessionTail` reads whole, so a save of many turns leaves none out. */
export function tailSizedRuns(turns: readonly SessionTurn[]): SessionTurn[][] {
  const runs: SessionTurn[][] = [];
  let run: SessionTurn[] = [];
  let room = { user: 0, assistant: 0 };
  for (const turn of turns) {
    if (room[turn.role] === 0) {
      run = [];
      runs.push(run);
      room = { user: RECENT_USER_TURNS, assistant: RECENT_ASSISTANT_TURNS };
    }
    room[turn.role] -= 1;
    run.push(turn);
  }
  return runs;
}

/** The runs a save captures: every typed turn, and unless `allReplies` only the agent's last
 * replies, as `sessionTail` reads them, so the replies never add a run or a model call. */
export function captureRuns(
  turns: readonly SessionTurn[],
  allReplies = false,
): readonly (readonly SessionTurn[])[] {
  const last = new Set(turns.filter((t) => t.role === 'assistant').slice(-RECENT_ASSISTANT_TURNS));
  const read = allReplies ? turns : turns.filter((t) => t.role === 'user' || last.has(t));
  const runs = tailSizedRuns(read);
  return runs.length > 0 ? runs : [read];
}

/** The last 20 user turns and last 10 replies: session-end is about what was decided near the
 * end, not at the start. */
export function sessionTail(turns: readonly SessionTurn[]) {
  return {
    users: turns
      .filter((t) => t.role === 'user')
      .map((t) => t.text)
      .slice(-RECENT_USER_TURNS),
    assistants: turns
      .filter((t) => t.role === 'assistant')
      .map((t) => t.text)
      .slice(-RECENT_ASSISTANT_TURNS),
  };
}

export function summarizeSessionTurns(turns: readonly SessionTurn[]): string {
  const { users: tailUsers, assistants: tailAssistants } = sessionTail(turns);
  if (tailUsers.length === 0 && tailAssistants.length === 0) return '';

  return [
    '# Session Summary',
    '',
    '## User Messages',
    ...tailUsers.map((m) => `- ${m}`),
    '',
    '## Assistant Responses',
    // A blank line between replies keeps capture from joining two of them; each user turn opens its
    // own list item.
    tailAssistants.join('\n\n'),
  ].join('\n');
}

/**
 * Resolve a transcript path for `--last-session`: `transcriptPath`, then the stdin JSON payload,
 * then the newest `.jsonl` in the Claude config dir. The scan runs only with `mayScan` (it spans
 * every project on the box); returns null when nothing resolves, never throws.
 */
export function resolveLastSessionTranscript(
  explicit: string | undefined,
  stdinText: string | undefined,
  opts: { mayScan: boolean },
): string | null {
  if (explicit) return fs.existsSync(explicit) ? explicit : null;

  if (stdinText && stdinText.trim() !== '') {
    const receipt = readSessionEnd(stdinText, false);
    // A refused payload is still a payload, so no scan.
    const tp = receipt.status === 'received' ? receipt.input.transcriptPath : null;
    return tp !== null && fs.existsSync(tp) ? tp : null;
  }

  if (!opts.mayScan) return null;
  let newest: SessionFile | null = null;
  for (const file of claudeSessionFiles()) {
    if (!newest || file.mtime > newest.mtime) newest = file;
  }
  return newest?.path ?? null;
}

export interface SessionFile {
  readonly path: string;
  readonly mtime: number;
}

/** Every `projects/*\/*.jsonl` of the Claude config dir; none when no home is set. */
export function claudeSessionFiles(): SessionFile[] {
  // With no home set, os.homedir() would send the scan into the real profile's transcripts.
  const { home, env } = processHomes();
  if (!claudeHomeIsSet(env)) return [];

  const projectsDir = path.join(claudeConfigDir(home, env), 'projects');
  if (!fs.existsSync(projectsDir)) return [];

  let entries: string[];
  try {
    entries = fs.readdirSync(projectsDir);
  } catch (err) {
    log.debug(
      `transcript scan: cannot list ${projectsDir}: ${errorMessage(err)}`,
      errorFields(err),
    );
    return []; // an unlistable projects dir means no transcript to find; the caller prints that
  }
  const files: SessionFile[] = [];
  for (const entry of entries) {
    const subDir = path.join(projectsDir, entry);
    for (const file of listJsonl(subDir)) {
      const full = path.join(subDir, file);
      const mtime = statMtime(full);
      if (mtime !== null) files.push({ path: full, mtime });
    }
  }
  return files;
}

/** mtime of `file`, or null when it vanished after the listing; any other stat error is real. */
function statMtime(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
}

/** The .jsonl names in `dir`; empty when it is not a directory or vanished after the listing. */
function listJsonl(dir: string): string[] {
  try {
    if (!fs.statSync(dir).isDirectory()) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return [];
    throw err;
  }
}
