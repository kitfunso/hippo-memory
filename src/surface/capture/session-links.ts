import {
  isJsonObject,
  isJsonString,
  tryParseJson,
  type JsonObject,
  type JsonValue,
} from '../../base/util/json.js';
import { tryParseUrl } from '../../base/util/net.js';
import { blockHash } from '../../base/util/token-text.js';
import {
  githubArtifactRef,
  isGitHubRepoFullName,
  isPlainGitHubHost,
} from '../connectors/github/ref.js';

const SEPARATOR = /^(?:&&|\|\||\r\n|[;|\r\n(])/;
const HEREDOC = /<<(-?)[ \t]*(?:'([^'\r\n]*)'|"([^"\r\n]*)"|\\?([^\s;&|()<>'"]+))/y;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const POWERSHELL_VARIABLE = /^\$[A-Za-z_][\w:]*$/;
const POWERSHELL_ASSIGNMENT = /^\$[A-Za-z_][\w:]*=/;
const HERE_STRING_START = /@(['"])[ \t]*\r?\n/y;
const LEADING_WORDS = new Set(['if', 'elif', 'do', 'then', 'else', 'time', '!']);
const LOOP_WORDS = new Set(['for', 'foreach', 'while', 'until']);
const PR_EXISTS_PREFIX = 'a pull request for branch ';
const PR_EXISTS_SUFFIX = ' already exists:';
const LINE_BREAK = /[\n\r\u2028\u2029]/;
/** gh's words for a create that made nothing: pkg/cmd/pr/create/create.go of cli/cli. */
const CREATE_FAILED = /pull request create failed|must first push|cannot create a pull request/i;
const PULL_URL_LINE = /^https?:\/\/[^\s?#]+\/pull\/\d+$/;
const URL_CANDIDATE = /https?:\/\/\S+/g;
const PULL_PATH = /^\/([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)\b/;

interface Heredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

interface Frame {
  quote: string | undefined;
  depth: number;
  readonly heredocs: Heredoc[];
}

/** A prompt hash and the hash of one UserPromptSubmit block the host showed under it. */
export interface SeenBlock {
  readonly promptHash: string;
  readonly blockHash: string;
}

function contentBlocksOf(line: JsonObject): JsonObject[] {
  const message = line.message;
  const content = isJsonObject(message) ? message.content : undefined;
  return Array.isArray(content) ? content.filter(isJsonObject) : [];
}

function resultText(content: JsonValue | undefined): string {
  if (isJsonString(content)) return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (isJsonObject(b) && isJsonString(b.text) ? b.text : '')).join('\n');
}

class Segments {
  readonly done: string[][] = [];
  private words: string[] = [];
  private word: string | undefined;
  private readonly outer: Array<{ words: string[]; word: string | undefined }> = [];

  get atWordStart(): boolean {
    return this.word === undefined;
  }

  add(text: string): void {
    this.word = (this.word ?? '') + text;
  }

  endWord(): void {
    if (this.word !== undefined) this.words.push(this.word);
    this.word = undefined;
  }

  endSegment(): void {
    this.endWord();
    this.done.push(this.words);
    this.words = [];
  }

  enter(): void {
    this.outer.push({ words: this.words, word: this.word });
    this.words = [];
    this.word = undefined;
  }

  leave(): void {
    this.endSegment();
    const outer = this.outer.pop();
    if (outer === undefined) return;
    this.words = outer.words;
    this.word = outer.word;
  }
}

const newFrame = (): Frame => ({ quote: undefined, depth: 0, heredocs: [] });

const topFrame = (frames: readonly Frame[]): Frame => frames[frames.length - 1];

function readEscape(command: string, at: number, out: Segments): number {
  const next = command.slice(at + 1, at + 3);
  if (next.startsWith('\n')) return at + 1;
  if (next === '\r\n') return at + 2;
  out.add(next.charAt(0));
  return at + 1;
}

function heredocBodiesEnd(command: string, from: number, heredocs: readonly Heredoc[]): number {
  let at = from;
  for (const { delimiter, stripTabs } of heredocs) {
    while (at < command.length) {
      const newline = command.indexOf('\n', at);
      const lineEnd = newline === -1 ? command.length : newline;
      const line = command.slice(at, lineEnd).replace(/\r$/, '');
      at = newline === -1 ? command.length : newline + 1;
      if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
    }
  }
  return at;
}

function hereStringEnd(command: string, at: number): number | undefined {
  HERE_STRING_START.lastIndex = at;
  const start = HERE_STRING_START.exec(command);
  if (start === null) return undefined;
  const closing = `${start[1]}@`;
  let line = at + start[0].length;
  while (line < command.length) {
    if (command.startsWith(closing, line)) return line + closing.length;
    const newline = command.indexOf('\n', line);
    if (newline === -1) break;
    line = newline + 1;
  }
  return command.length;
}

function commentEnd(command: string, at: number): number {
  const end = command.slice(at).search(/[\r\n]/);
  return end === -1 ? command.length : at + end;
}

function readUnquoted(command: string, at: number, out: Segments, heredocs: Heredoc[]): number {
  const c = command[at];
  if (command.startsWith('<<<', at)) {
    out.add('<<<');
    return at + 2;
  }
  HEREDOC.lastIndex = at;
  const heredoc = command.startsWith('<<', at) ? HEREDOC.exec(command) : null;
  if (heredoc !== null) {
    out.endWord();
    heredocs.push({
      delimiter: heredoc[2] ?? heredoc[3] ?? heredoc[4],
      stripTabs: heredoc[1] === '-',
    });
    return at + heredoc[0].length - 1;
  }
  const separator = SEPARATOR.exec(command.slice(at, at + 2));
  if (separator !== null) {
    out.endSegment();
    const end = at + separator[0].length;
    if (!separator[0].endsWith('\n') || heredocs.length === 0) return end - 1;
    const bodiesEnd = heredocBodiesEnd(command, end, heredocs);
    heredocs.length = 0;
    return bodiesEnd - 1;
  }
  if (c === ')') out.endWord();
  else if (c === '`' || ((c === '{' || c === '}') && out.atWordStart)) out.endSegment();
  else if (/\s/.test(c)) out.endWord();
  else out.add(c);
  return at;
}

function readDouble(command: string, at: number, frames: Frame[], out: Segments): number {
  if (command[at] === '"') {
    topFrame(frames).quote = undefined;
  } else if (command.startsWith('$(', at)) {
    out.enter();
    frames.push(newFrame());
    return at + 1;
  } else {
    out.add(command[at]);
  }
  return at;
}

function readCode(
  command: string,
  at: number,
  shell: string,
  frames: Frame[],
  out: Segments,
): number {
  const frame = topFrame(frames);
  const c = command[at];
  if (c === "'" || c === '"') {
    frame.quote = c;
    out.add('');
    return at;
  }
  if (c === ')' && frames.length > 1 && frame.depth === 0) {
    out.leave();
    frames.pop();
    return at;
  }
  if (c === '#' && out.atWordStart) return commentEnd(command, at) - 1;
  const hereEnd = shell === 'PowerShell' && c === '@' ? hereStringEnd(command, at) : undefined;
  if (hereEnd !== undefined) {
    out.add('');
    return hereEnd - 1;
  }
  if (c === '(') frame.depth += 1;
  else if (c === ')') frame.depth -= 1;
  return readUnquoted(command, at, out, frame.heredocs);
}

function shellSegments(command: string, shell: string): string[][] {
  const escape = shell === 'PowerShell' ? '`' : '\\';
  const out = new Segments();
  const frames = [newFrame()];
  for (let at = 0; at < command.length; at++) {
    const frame = topFrame(frames);
    const c = command[at];
    if (frame.quote === "'") {
      if (c === "'") frame.quote = undefined;
      else out.add(c);
    } else if (c === escape) {
      at = readEscape(command, at, out);
    } else if (frame.quote === '"') {
      at = readDouble(command, at, frames, out);
    } else {
      at = readCode(command, at, shell, frames, out);
    }
  }
  while (frames.length > 1) {
    frames.pop();
    out.leave();
  }
  out.endSegment();
  return out.done;
}

function commandWords(words: readonly string[], shell: string): readonly string[] {
  const powershell = shell === 'PowerShell';
  let at = 0;
  let pending: string | undefined;
  for (;;) {
    const word = pending ?? words[at] ?? '';
    if (ENV_ASSIGNMENT.test(word) || LEADING_WORDS.has(word)) {
      pending = undefined;
      at += 1;
    } else if (!powershell) {
      break;
    } else if (POWERSHELL_VARIABLE.test(word) && words[at + 1] === '=') {
      pending = undefined;
      at += 2;
    } else {
      const glued = POWERSHELL_ASSIGNMENT.exec(word);
      if (glued === null) break;
      const value = word.slice(glued[0].length);
      if (value === '') {
        pending = undefined;
        at += 1;
      } else {
        pending = value;
      }
    }
  }
  return pending === undefined ? words.slice(at) : [pending, ...words.slice(at + 1)];
}

function isPrCreate(words: readonly string[]): boolean {
  return (
    words[0] === 'gh' &&
    words[1] === 'pr' &&
    words[2] === 'create' &&
    !words.includes('--dry-run') &&
    !words.includes('--dry-run=true')
  );
}

interface CreateCall {
  /** The most pull requests the call can have made. */
  readonly limit: number;
  /** Segments that run gh: after a failure, a second one may have printed the address. */
  readonly ghRuns: number;
}

function createCall(command: string, shell: string): CreateCall {
  let creates = 0;
  let ghRuns = 0;
  let loops = 0;
  for (const words of shellSegments(command, shell)) {
    const command = commandWords(words, shell);
    const head = (command[0] ?? '').toLowerCase();
    // Any word, so a gh behind `timeout` or `xargs` counts too.
    if (head === 'gh' || words.includes('gh')) ghRuns += 1;
    if (LOOP_WORDS.has(head)) {
      loops += 1;
    } else if (head === 'done' && shell !== 'PowerShell') {
      loops = Math.max(0, loops - 1);
    } else if (isPrCreate(command)) {
      if (loops > 0) return { limit: Number.POSITIVE_INFINITY, ghRuns };
      creates += 1;
    }
  }
  return { limit: creates, ghRuns };
}

function reportsExistingPull(text: string): boolean {
  for (const line of text.split(LINE_BREAK)) {
    const prefix = line.indexOf(PR_EXISTS_PREFIX);
    if (
      prefix !== -1 &&
      line.indexOf(PR_EXISTS_SUFFIX, prefix + PR_EXISTS_PREFIX.length + 1) !== -1
    ) {
      return true;
    }
  }
  return false;
}

function pullRefs(text: string): string[] {
  const refs = new Set<string>();
  for (const [candidate] of text.matchAll(URL_CANDIDATE)) {
    const url = tryParseUrl(candidate);
    const path = url === undefined ? null : PULL_PATH.exec(url.pathname);
    if (url === undefined || path === null) continue;
    const repo = `${path[1]}/${path[2]}`;
    const number = Number(path[3]);
    if (
      url.username === '' &&
      url.password === '' &&
      isPlainGitHubHost(url.hostname) &&
      isGitHubRepoFullName(repo) &&
      Number.isSafeInteger(number)
    ) {
      refs.add(
        githubArtifactRef(
          repo,
          { kind: 'pull', number },
          url.hostname === 'github.com' ? undefined : url.hostname,
        ),
      );
    }
  }
  return [...refs];
}

/** A failed call may have run the create and then failed a later step. Only an address alone on its
 * line counts, as gh prints it, and only when the create is the one gh run that could have printed
 * it. A call that a person or a hook refused has no exit code: it ran nothing. */
function refsOfFailedCall(text: string, { limit, ghRuns }: CreateCall): string[] {
  if (!text.startsWith('Exit code ') || limit !== 1 || ghRuns !== 1) return [];
  if (CREATE_FAILED.test(text)) return [];
  const lines = text.split(LINE_BREAK).map((line) => line.trim());
  return pullRefs(lines.filter((line) => PULL_URL_LINE.test(line)).join('\n'));
}

/** The refs of the pull requests a Claude Code transcript's `gh pr create` calls made, in the order
 * first seen, each once. A Bash or PowerShell command splits into segments at `&&`, `||`, `;`, `|`,
 * a newline, `(`, a Bash backtick, and a `{` or `}` that starts a word, but never inside quotes,
 * after an escape or in a heredoc body. A PowerShell here-string body and a comment (a `#` that
 * starts a word, up to the line end) add nothing, and the text of a `$( )` inside double quotes is
 * read as a command of its own, the way the shell reads each of them. A segment is a `gh pr create`
 * when it starts with those words after any `NAME=value` words, `if`, `elif`, `do`, `then`, `else`,
 * `time`, `!` and, in PowerShell, a `$name =` or `$name=` assignment; a segment with `--dry-run` or
 * `--dry-run=true` creates nothing and does not count. A call gives refs when its result
 * printed from one up to as many distinct pull URLs as the call has `gh pr create` segments,
 * or any number when such a segment comes after a `for`, `foreach`, `while` or `until` word. In
 * Bash a `done` ends that loop; in PowerShell nothing does. A result that holds gh's line
 * `a pull request for branch ... already exists:` gives no ref. Each pull URL is read whole, and
 * its path must be `/owner/name/pull/N`, so a pull path in a query or fragment never counts; a URL
 * that only appears in prose or in the result of another command does not count either. A result
 * with an exit code other than 0 counts only when the call has one `gh pr create`, no other `gh`,
 * and the URL alone on its line. A GHES host stays in the ref as its host name, lowercased and without a port, the way the GitHub
 * connector names it. */
export function createdPullRefs(jsonl: string): string[] {
  return collected(jsonl).pullRefs();
}

function promptText(content: JsonValue | undefined): string | null {
  if (isJsonString(content)) return content;
  if (!Array.isArray(content)) return null;
  const blocks = content.filter(isJsonObject);
  if (blocks.some((b) => b.type === 'tool_result')) return null;
  const texts = blocks.flatMap((b) => (b.type === 'text' && isJsonString(b.text) ? [b.text] : []));
  return texts.length === 0 ? null : texts.join('\n');
}

function hookText(content: JsonValue | undefined): string {
  return Array.isArray(content)
    ? content.filter(isJsonString).join('\n')
    : isJsonString(content)
      ? content
      : '';
}

export class SessionLinkCollector {
  private readonly createCalls = new Map<string, CreateCall>();
  private readonly refs = new Set<string>();
  private readonly seen: SeenBlock[] = [];
  private promptHash: string | null = null;

  add(raw: string): void {
    if (raw.trim() === '') return;
    const line = tryParseJson(raw);
    if (isJsonObject(line)) this.addLine(line);
  }

  addLine(line: JsonObject): void {
    for (const block of contentBlocksOf(line)) this.addBlock(block);
    this.addPromptOrBlock(line);
  }

  pullRefs(): string[] {
    return [...this.refs];
  }

  seenBlocks(): SeenBlock[] {
    return [...this.seen];
  }

  private addBlock(block: JsonObject): void {
    if (block.type === 'tool_use') {
      const input = block.input;
      if (
        (block.name === 'Bash' || block.name === 'PowerShell') &&
        isJsonString(block.id) &&
        isJsonObject(input) &&
        isJsonString(input.command)
      ) {
        const call = createCall(input.command, block.name);
        if (call.limit > 0) this.createCalls.set(block.id, call);
      }
    } else if (block.type === 'tool_result' && isJsonString(block.tool_use_id)) {
      this.addCreateResult(block, this.createCalls.get(block.tool_use_id));
    }
  }

  private addCreateResult(block: JsonObject, call: CreateCall | undefined): void {
    if (call === undefined) return;
    const text = resultText(block.content);
    // gh prints the old pull request's address alone on a line when a create finds one.
    if (reportsExistingPull(text)) return;
    const found = block.is_error === true ? refsOfFailedCall(text, call) : pullRefs(text);
    if (found.length > 0 && found.length <= call.limit) {
      for (const ref of found) this.refs.add(ref);
    }
  }

  private addPromptOrBlock(line: JsonObject): void {
    const attached = isJsonObject(line.attachment) ? line.attachment : undefined;
    if (line.type === 'user' && !line.isMeta && !line.isCompactSummary) {
      const message = isJsonObject(line.message) ? line.message : undefined;
      this.setPrompt(promptText(message?.content));
    } else if (line.type === 'attachment' && attached?.type === 'queued_command') {
      this.setPrompt(promptText(attached.prompt));
    } else if (
      line.type === 'attachment' &&
      attached?.type === 'hook_additional_context' &&
      attached.hookEvent === 'UserPromptSubmit' &&
      this.promptHash !== null
    ) {
      const hash = blockHash(hookText(attached.content));
      this.seen.push({ promptHash: this.promptHash, blockHash: hash });
    }
  }

  private setPrompt(text: string | null): void {
    if (text !== null) this.promptHash = blockHash(text);
  }
}

function collected(jsonl: string): SessionLinkCollector {
  const collector = new SessionLinkCollector();
  for (const line of jsonl.split('\n')) collector.add(line);
  return collector;
}

/** One pair for each UserPromptSubmit `hook_additional_context` attachment of a Claude Code
 * transcript, in transcript order: the hash of the prompt it fired under and the hash of its text.
 * `blockHash` is the ledger's `emitted_hash`. `promptHash` is the hash of the prompt text the
 * transcript saved; it equals the ledger's `prompt_hash` for a text prompt. An image, attachment
 * or slash-command prompt can differ from the prompt the hook received (the transcript saves the
 * `<command-message>` text for a slash command), so match a pair to its ledger row by `blockHash`,
 * never by its place in the list: one prompt can carry several attachments. Attachments of any
 * other hook event, and any before the first prompt, are left out. An attachment's text is its
 * string content, or the strings of its array content joined by newlines. */
export function seenBlockHashes(jsonl: string): SeenBlock[] {
  return collected(jsonl).seenBlocks();
}
