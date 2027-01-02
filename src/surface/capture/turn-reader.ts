// Reads the work of one turn from a Claude Code transcript, and adds what its repos show of it.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TurnFile, TurnWork } from '../../base/guards/turn-work.js';
import type { GitStarter } from '../../base/ports/git.js';
import { isObjectLike, isStringValue } from '../../base/session/capture-contract.js';
import { tryParseJson } from '../../base/util/json.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { gitConfigPath } from '../../host/project-remote.js';
import { PRE_COMPACT_TAIL_BYTES, readOpenTranscriptTail } from '../../infra/transcript-tail.js';
import { fromGitBash, isNetworkPath, shellFiles, type ShellFile } from './shell-files.js';
import {
  fileKey,
  foldSteps,
  isChanged,
  linesOf,
  MAX_FILE_CHARS,
  onDisk,
  realLines,
  stackShell,
  textAt,
  type CommitFile,
  type TurnEdit,
} from './turn-files.js';
import {
  CLAUDE_CODE_COMMAND_PREFIXES,
  humanUserText,
  queuedPromptAsUserLine,
  SCRIPTED_CLAUDE_ENTRYPOINT,
} from './transcript.js';

const TAIL_MAX_BYTES = 64 * 1024 * 1024;
const GIT_BUDGET_MS = 5_000;
const GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_REPOS = 4;
const MAX_COMMITS = 10;
// Room for the commits that an amend replaced; a long rebase must not print them all.
const MAX_READ = 2 * MAX_COMMITS;
const MAX_FILES_PER_PATCH = 60;
const MAX_WORK_CHARS = 16 * 1024 * 1024;
const COMMIT_COMMAND = /\bgit\b[^|;&\n]*\bcommit\b/;
// A sha in a raw JSON line can follow the two characters of an escaped newline or tab.
const SHA_WORD = /(?<=^|[^\w-]|\\[nrt])(?:[0-9a-f]{40}|[0-9a-f]{7,12})(?![\w-])/g;
const MOVE = /(?:\bgit\s+-C|(?<![\w-])cd)\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|<>()"']+))/g;
// The patch form `patchFiles` reads.
const PATCH_OPTIONS = [
  '-U1000000',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

export interface Turn {
  /** The time of the start line: the turn's key. */
  readonly start: string;
  readonly end: string;
  /** A program wrote the start line; the caller decides whether that counts. */
  readonly isScripted: boolean;
  /** The file tools' work; `withRepoWork` adds the shell's files and the commits. */
  readonly work: TurnWork;
  readonly edits: readonly TurnEdit[];
  /** Where the turn's commands ran or moved to, those of a commit command first. */
  readonly folders: readonly string[];
  /** The turn's raw lines: a commit counts only when its sha is in them. */
  readonly text: string;
  /** The agent's last message before `at`. */
  readonly replyBefore: (at: string) => string;
}

interface Entry {
  readonly type?: unknown;
  readonly timestamp?: unknown;
  readonly isMeta?: unknown;
  readonly promptSource?: unknown;
  readonly isSidechain?: unknown;
  readonly isCompactSummary?: unknown;
  readonly entrypoint?: unknown;
  readonly cwd?: unknown;
  readonly message?: unknown;
  readonly toolUseResult?: unknown;
}

interface Block {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly name?: unknown;
  readonly input?: unknown;
  readonly id?: unknown;
  readonly tool_use_id?: unknown;
  readonly is_error?: unknown;
  readonly content?: unknown;
}

interface ToolResult {
  readonly type?: unknown;
  readonly filePath?: unknown;
  readonly originalFile?: unknown;
  readonly content?: unknown;
  readonly oldString?: unknown;
  readonly newString?: unknown;
  readonly replaceAll?: unknown;
  readonly structuredPatch?: unknown;
}

interface Line {
  readonly raw: string;
  readonly at: string;
  readonly entry: Entry;
}

interface Call {
  readonly command: string;
  readonly cwd: string;
}

function parseLines(text: string): Line[] {
  return text.split('\n').flatMap((raw) => {
    const parsed: unknown = tryParseJson(raw);
    if (!isObjectLike(parsed)) return [];
    const entry: Entry = parsed;
    return isStringValue(entry.timestamp) ? [{ raw, at: entry.timestamp, entry }] : [];
  });
}

function blocks(entry: Entry): readonly Block[] {
  const message: { readonly content?: unknown } = isObjectLike(entry.message) ? entry.message : {};
  const { content } = message;
  if (isStringValue(content)) return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter(isObjectLike) : [];
}

function isStartLine({ entry }: Line): boolean {
  if (entry.type !== 'user' || entry.isSidechain === true) return false;
  if (entry.isCompactSummary === true) return false;
  // A scheduled prompt or another chat's message is a meta line, and the Stop hook runs after it.
  if (entry.isMeta === true && entry.promptSource !== 'system') return false;
  return !blocks(entry).some((b) => {
    if (b.type === 'tool_result') return true;
    const head = isStringValue(b.text) ? b.text.trimStart() : '';
    // Claude Code stops after the work of a task notice, so it starts a turn.
    return CLAUDE_CODE_COMMAND_PREFIXES.some(
      (p) => p !== '<task-notification>' && head.startsWith(p),
    );
  });
}

/** By time, not file order: a compaction writes older lines again at the end. */
function latestStart(lines: readonly Line[]): Line | undefined {
  return lines
    .filter(isStartLine)
    .reduce<Line | undefined>((a, b) => (a && a.at > b.at ? a : b), undefined);
}

/** A tail that reaches back past the turn's start line, grown four times over until it does. */
function tailWithStart(fd: number): { lines: Line[]; start: Line } | undefined {
  const { size } = fs.fstatSync(fd);
  for (let cap = PRE_COMPACT_TAIL_BYTES; ; cap = Math.min(cap * 4, TAIL_MAX_BYTES)) {
    const lines = parseLines(readOpenTranscriptTail(fd, { size, capBytes: cap }));
    const start = latestStart(lines);
    const last = cap >= size || cap === TAIL_MAX_BYTES;
    if (start && (last || lines[0].at < start.at)) return { lines, start };
    if (last) return undefined;
  }
}

function marked(patch: readonly string[][], mark: '+' | '-'): string[] {
  return patch.flatMap((h) => h.filter((l) => l[0] === mark).map((l) => l.slice(1)));
}

/** The file a file tool's result line wrote; a failed call carries a string and gives none. */
function editOf({ at, entry }: Line): TurnEdit[] {
  const r: ToolResult = isObjectLike(entry.toolUseResult) ? entry.toolUseResult : {};
  if (!isStringValue(r.filePath) || !Array.isArray(r.structuredPatch)) {
    return [];
  }
  const hunks: readonly { readonly lines?: unknown }[] = r.structuredPatch.filter(isObjectLike);
  const patch = hunks.map((h) => (Array.isArray(h.lines) ? h.lines.filter(isStringValue) : []));
  const created = r.type === 'create';
  // `content` is the whole new text: a create or an overwrite has it, an edit does not.
  const content = isStringValue(r.content) ? r.content : undefined;
  const original = isStringValue(r.originalFile)
    ? r.originalFile.replaceAll('\r\n', '\n')
    : undefined;
  const { oldString, newString } = r;
  const oldText = isStringValue(oldString) ? oldString : '';
  const newText = isStringValue(newString) ? newString : '';
  let after = content;
  const known = original !== undefined && isStringValue(oldString) && isStringValue(newString);
  if (after === undefined && known) {
    after =
      r.replaceAll === true
        ? original.split(oldString).join(newString)
        : original.replace(oldString, () => newString);
  }
  const file: TurnFile = {
    path: r.filePath.replaceAll('\\', '/'),
    status: created ? 'A' : 'M',
    added: created
      ? linesOf(content ?? '')
      : realLines(marked(patch, '+'), linesOf(after ?? newText)),
    removed: created ? [] : realLines(marked(patch, '-'), linesOf(original ?? oldText)),
    before: created ? null : (original ?? null),
    after: after ?? null,
  };
  return [{ at: Date.parse(at), file }];
}

function textIn({ content }: Block): string {
  if (isStringValue(content)) return content;
  const parts: readonly Block[] = Array.isArray(content) ? content.filter(isObjectLike) : [];
  return parts.map((p) => (isStringValue(p.text) ? p.text : '')).join('');
}

/** The ids of the calls a hook or a permission refused; a command that ran and failed says so. */
function refusedIn(lines: readonly Line[]): Set<unknown> {
  const results = lines.filter((l) => l.entry.type === 'user').flatMap((l) => blocks(l.entry));
  const refused = results.filter((b) => b.is_error === true && !textIn(b).startsWith('Exit code'));
  return new Set(refused.map((b) => b.tool_use_id).filter(isStringValue));
}

function callsOf({ entry }: Line, refused: ReadonlySet<unknown>): Call[] {
  if (entry.type !== 'assistant') return [];
  return blocks(entry).flatMap((b) => {
    if (b.type !== 'tool_use' || (b.name !== 'Bash' && b.name !== 'PowerShell')) return [];
    if (refused.has(b.id)) return [];
    const { command }: { readonly command?: unknown } = isObjectLike(b.input) ? b.input : {};
    return isStringValue(command)
      ? [{ command, cwd: isStringValue(entry.cwd) ? entry.cwd : '' }]
      : [];
  });
}

/** The targets of `cd` and `git -C` in one command; a relative one counts from the last `cd`. */
function moves({ command, cwd }: Call): string[] {
  let base = cwd;
  return [...command.matchAll(MOVE)].flatMap((m) => {
    const word = m[1] ?? m[2] ?? m[3];
    const target = fromGitBash(word);
    // A later lookup of such a folder would call its host.
    if (isNetworkPath(word) || isNetworkPath(target)) return [];
    if (!base && !path.isAbsolute(target)) return [];
    const dir = path.resolve(base, target);
    if (m[0].startsWith('cd')) base = dir;
    return [dir];
  });
}

function replyOf(lines: readonly Line[]): string {
  const texts = lines
    .filter((l) => l.entry.type === 'assistant')
    .flatMap((l) => blocks(l.entry))
    .flatMap((b) => (b.type === 'text' && isStringValue(b.text) && b.text.trim() ? [b.text] : []));
  return texts.at(-1) ?? '';
}

/** What the user typed in the turn, a message sent while the agent worked included. */
const typedIn = (lines: readonly Line[]): string =>
  lines
    .flatMap(({ entry: raw }) => {
      const entry = queuedPromptAsUserLine(raw);
      if (entry.type !== 'user' || !isObjectLike(entry.message)) return [];
      // The caller decides whether a scripted turn counts.
      return humanUserText(entry, entry.message, { scriptedIsHuman: true }) || [];
    })
    .join('\n');

function turnOf(lines: readonly Line[], start: Line): Turn {
  const own = lines.filter((l) => l.at >= start.at);
  // A sub-agent's lines are not the turn's work.
  const main = own.filter((l) => l.entry.isSidechain !== true);
  const spoken = main.filter((l) => l.entry.type === 'user' || l.entry.type === 'assistant');
  const end = spoken.reduce((at, l) => (l.at > at ? l.at : at), start.at);
  const inside = main.filter((l) => l.at <= end);
  const refused = refusedIn(inside);
  const calls = inside.flatMap((l) => callsOf(l, refused));
  const committing = calls.filter((c) => COMMIT_COMMAND.test(c.command));
  const cwds = inside.map((l) => l.entry.cwd).filter(isStringValue);
  const edits = inside.flatMap(editOf);
  const commands = calls.map((c) => c.command);
  const folders = [...committing.flatMap(moves), ...calls.flatMap(moves), ...cwds];
  const files = [...foldSteps([], edits).values()].map((c) => c.file).filter(isChanged);
  const { entrypoint } = start.entry;
  return {
    start: start.at,
    end,
    isScripted: isStringValue(entrypoint) && SCRIPTED_CLAUDE_ENTRYPOINT.test(entrypoint),
    work: capped({
      user: typedIn(inside),
      files,
      commands,
      commits: [],
      reply: replyOf(inside),
    }),
    edits,
    replyBefore: (at) => replyOf(inside.filter((l) => l.at < at)),
    // A later lookup of a folder on a share would call its host.
    folders: [...new Set(folders)].filter((f) => !isNetworkPath(f)),
    text: own
      .filter((l) => l.at <= end)
      .map((l) => l.raw)
      .join('\n'),
  };
}

/**
 * The last turn of the transcript at `transcript`; undefined when the file cannot be read or
 * holds no start line in its last 64 MB.
 */
export function readTurn(transcript: string): Turn | undefined {
  try {
    const fd = fs.openSync(transcript, 'r');
    try {
      const found = tailWithStart(fd);
      return found && turnOf(found.lines, found.start);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    log.debug(`turn reader: cannot read the transcript: ${errorMessage(err)}`, errorFields(err));
    return undefined;
  }
}

function capped(work: TurnWork): TurnWork {
  let used = 0;
  const files = work.files.map((f) => {
    used += (f.before?.length ?? 0) + (f.after?.length ?? 0);
    return used > MAX_WORK_CHARS ? { ...f, before: null, after: null } : f;
  });
  return { ...work, files };
}

type Run = (cwd: string, args: readonly string[], input?: string) => Promise<string | undefined>;

/** git under one time budget for all calls; a failed or late call gives nothing. */
function budgeted(git: GitStarter): Run {
  const deadline = Date.now() + GIT_BUDGET_MS;
  let warned = false;
  const spent = (): undefined => {
    if (!warned) {
      log.warn(
        'guard check: git ran out of time; commits or shell changes of this turn were not read',
      );
    }
    warned = true;
  };
  return async (cwd, args, input) => {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) return spent();
    const done = await git.start(args, {
      cwd,
      timeoutMs,
      maxBuffer: GIT_OUTPUT_BYTES,
      stderr: 'drop',
      input,
    });
    if (done.ok) return done.stdout;
    return Date.now() < deadline ? undefined : spent();
  };
}

/** The nearest folder at or above `dir`, by its text, that holds `.git`; `dir` itself may be gone. */
export function gitFolderAbove(dir: string): string | undefined {
  for (let at = dir; ; at = path.dirname(at)) {
    if (fs.existsSync(path.join(at, '.git'))) return at;
    if (path.dirname(at) === at) return undefined;
  }
}

/** The real path of the repo folder of `dir`, for a folder that exists. */
function topOf(dir: string): string | undefined {
  const top = fs.existsSync(dir) ? gitFolderAbove(dir) : undefined;
  return top === undefined ? undefined : fs.realpathSync.native(top).replaceAll('\\', '/');
}

/** The top folder of each repo the turn touched, found without git; worktrees of one repo count once. */
function reposOf(folders: readonly string[]): string[] {
  const tops = new Map<string, string>();
  for (const dir of folders) {
    if (tops.size === MAX_REPOS) break;
    const top = topOf(dir);
    const config = top === undefined ? null : gitConfigPath(top);
    if (top === undefined || config === null) continue;
    const key = process.platform === 'win32' ? config.toLowerCase() : config;
    if (!tops.has(key)) tops.set(key, top);
  }
  return [...tops.values()];
}

interface Commit {
  /** The top folder of the repo it was read from. */
  readonly repo: string;
  readonly sha: string;
  /** Commit time in seconds. */
  readonly at: number;
  readonly parents: string;
  readonly message: string;
  readonly diff: string;
}

// A patch line starts with a space, +, - or \, so only a header starts a line with NUL and a sha.
const COMMIT_HEADER = /(?<![^\n])\0(?=[0-9a-f]{40}\0)/;

/** The repo's commits of this turn with their patches, oldest first, without those an amend
 * replaced. */
async function commitsOf(repo: string, turn: Turn, run: Run): Promise<Commit[]> {
  const words = new Set(turn.text.match(SHA_WORD));
  if (words.size === 0) return [];
  const since = `--since=${turn.start.slice(0, 19)}Z`;
  // From the named commits, not `--all --reflog`, which takes too long in a repo with many refs.
  // shortcut: one output bound for all commits of a repo; read one by one if a turn overflows it.
  const out = await run(
    repo,
    [
      '-c',
      'core.quotePath=false',
      'log',
      '--no-show-signature',
      '--topo-order',
      '--no-merges',
      '--ignore-missing',
      `--max-count=${MAX_READ}`,
      since,
      '--format=%x00%H%x00%ct%x00%P%x00%B%x00',
      ...PATCH_OPTIONS,
      '--stdin',
    ],
    `${[...words].join('\n')}\n`,
  );
  // git keeps whole seconds.
  const from = Math.floor(Date.parse(turn.start) / 1000);
  const to = Date.parse(turn.end) / 1000;
  const records = (out ?? '').split(COMMIT_HEADER).slice(1);
  const found = records.flatMap((record) => {
    const [sha, time, parents, message, ...diff] = record.split('\0');
    const at = Number(time);
    if (at < from || at > to || !turn.text.includes(sha.slice(0, 7))) return [];
    return [{ repo, sha, at, parents, message: message.trim(), diff: diff.join('\0') }];
  });
  found.reverse();
  const replaced = (c: Commit): boolean =>
    found.some((o) => o !== c && o.parents === c.parents && o.at >= c.at);
  if (!found.some(replaced)) return found;
  const tips = ['--no-show-signature', '--branches', '--tags', 'HEAD'];
  const held = await run(repo, ['log', ...tips, since, '--format=%H']);
  return held === undefined ? found : found.filter((c) => held.includes(c.sha) || !replaced(c));
}

/** The files of a git patch with full context; of the binary files only a new one. */
function patchFiles(diff: string, top: string): TurnFile[] {
  const found: { name: string; status: TurnFile['status']; lines: string[] }[] = [];
  let body = false;
  for (const line of diff.split('\n')) {
    const cur = found.at(-1);
    if (line.startsWith('diff --git ')) {
      found.push({ name: '', status: 'M', lines: [] });
      body = false;
    } else if (!cur) continue;
    else if (line.startsWith('@@')) body = true;
    else if (body) cur.lines.push(line);
    else if (line.startsWith('new file')) cur.status = 'A';
    else if (line.startsWith('deleted file')) cur.status = 'D';
    // git ends a name that holds a space with a tab.
    else if (/^(---|\+\+\+) [ab]\//.test(line)) cur.name = line.slice(6).replace(/\t?\r?$/, '');
    else cur.name ||= /^Binary files \/dev\/null and b\/(.+) differ/.exec(line)?.[1] ?? '';
  }
  return found
    .filter((f) => f.name)
    .slice(0, MAX_FILES_PER_PATCH)
    .map(({ name, status, lines }) => ({
      path: `${top}/${name}`,
      status,
      added: lines.filter((l) => l[0] === '+').map((l) => l.slice(1).replace(/\r$/, '')),
      removed: lines.filter((l) => l[0] === '-').map((l) => l.slice(1).replace(/\r$/, '')),
      before: status === 'A' ? null : textOf(lines, '-'),
      after: status === 'D' || lines.length === 0 ? null : textOf(lines, '+'),
    }));
}

/** One side of a full-context patch, byte for byte as the file held it; null when too long. */
function textOf(lines: readonly string[], mark: '+' | '-'): string | null {
  let text = '';
  let mine = false;
  for (const line of lines) {
    // "\ No newline at end of file" speaks of the line above it.
    if (line[0] === '\\') text = mine ? text.slice(0, -1) : text;
    else {
      mine = line[0] === ' ' || line[0] === mark;
      if (mine) text += `${line.slice(1)}\n`;
    }
  }
  return text.length > MAX_FILE_CHARS ? null : text;
}

/** What the commit did to its files, as steps of the turn. */
function commitFiles({ repo, at, diff }: Commit): CommitFile[] {
  // git keeps whole seconds, so an edit in the commit's own second came before it.
  const until = (at + 1) * 1000;
  return patchFiles(diff, repo).map((file) => ({ until, file }));
}

/** The files by the top folder of their repo; a file outside a repo drops out. */
function byRepo(files: readonly ShellFile[]): Map<string, ShellFile[]> {
  const repos = new Map<string, ShellFile[]>();
  for (const file of files) {
    const top = topOf(path.dirname(file.path));
    if (top === undefined || (!repos.has(top) && repos.size === MAX_REPOS)) continue;
    const held = repos.get(top) ?? [];
    if (held.length < MAX_FILES_PER_PATCH) repos.set(top, [...held, file]);
  }
  return repos;
}

/** A file git does not track yet, as a new file; a binary or long one comes without its text. */
function newFile(file: string): TurnFile {
  const after = textAt(file);
  return { path: file, status: 'A', added: linesOf(after ?? ''), removed: [], before: null, after };
}

/** What one repo shows of the files: changes against HEAD, and new files it does not ignore. */
async function repoFiles(top: string, files: readonly ShellFile[], run: Run): Promise<TurnFile[]> {
  const names = files.map((f) => path.relative(top, f.path).replaceAll('\\', '/'));
  const literal = '--literal-pathspecs';
  const quoting = ['-c', 'core.quotePath=false'];
  // The hook must not take the index lock, which a plain diff does to refresh the file times.
  const options = [literal, ...quoting, '-c', 'diff.autoRefreshIndex=false'];
  const diff = await run(top, [...options, 'diff', 'HEAD', ...PATCH_OPTIONS, '--', ...names]);
  const changed = patchFiles(diff ?? '', top);
  // A deleted file can be back on disk untracked, so its name is still asked for.
  const given = new Set(changed.filter((f) => f.status !== 'D').map((f) => fileKey(f.path)));
  const rest = names.filter((name) => !given.has(fileKey(`${top}/${name}`)));
  const others = [literal, 'ls-files', '--others', '--exclude-standard', '-z', '--', ...rest];
  const listed = rest.length > 0 ? await run(top, others) : undefined;
  const untracked = (listed ?? '').split('\0').filter(Boolean);
  const read = [...changed, ...untracked.map((name) => newFile(`${top}/${name}`))];
  const asked = new Set(files.map((f) => fileKey(f.path)));
  return read.filter((file) => asked.has(fileKey(file.path)));
}

const isCommitting = (turn: Turn): boolean =>
  turn.work.commands.some((c) => COMMIT_COMMAND.test(c));

/** The files the shell may have written, as git shows them; no git call without one. */
async function shellChanges(turn: Turn, run: Run): Promise<TurnFile[]> {
  const named = shellFiles(turn.work.commands, turn.folders, turn.start, turn.end);
  const edited = new Set(turn.edits.map(({ file }) => fileKey(file.path)));
  const byTool = (f: ShellFile): boolean => edited.has(fileKey(f.path));
  const asked = named.filter((f) => !byTool(f));
  // Only the commits tell which edits went into one, and they are read at the same time.
  if (isCommitting(turn)) asked.push(...named.filter(byTool));
  const read = [...byRepo(asked)].map(([top, files]) => repoFiles(top, files, run));
  return (await Promise.all(read)).flat();
}

/** The turn's commits, read from the repos it touched; no git call without a commit command. */
async function committed(turn: Turn, run: Run): Promise<Commit[]> {
  if (!isCommitting(turn)) return [];
  const read = reposOf(turn.folders).map((repo) => commitsOf(repo, turn, run));
  const all = (await Promise.all(read)).flat();
  return [...new Map(all.map((c) => [c.sha, c])).values()]
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_COMMITS);
}

/** A turn's work, and beside it the repo of each commit, in the order of `work.commits`. */
export interface RepoWork {
  readonly work: TurnWork;
  readonly commitRepos: readonly string[];
}

/**
 * The turn's work with its commits and the files its shell commands changed; the file tools' work
 * alone when git gives nothing. A shell file counts when a command names it, it was modified during
 * the turn and its repo does not ignore it. A commit whose sha the turn's text never shows
 * (`git commit -q`) is not seen.
 */
export async function repoWork(turn: Turn, git: GitStarter): Promise<RepoWork> {
  const run = budgeted(git);
  // At once: each start of git takes about 100 ms on Windows.
  const [read, shown] = await Promise.all([committed(turn, run), shellChanges(turn, run)]);
  const commits = read.flatMap(commitFiles);
  const changes = foldSteps(commits, turn.edits);
  const byShell = shown.filter((f) => !changes.get(fileKey(f.path))?.isEdited);
  for (const file of byShell) stackShell(changes, file);
  const files = [...changes.values()].flatMap((c) =>
    c.isEdited ? onDisk(c.file, turn.end) : [c.file],
  );
  const work = capped({
    ...turn.work,
    files: files.filter(isChanged),
    commits: read.map((r) => r.message),
  });
  return { work, commitRepos: read.map((r) => r.repo) };
}

/** `repoWork` for a code guard, which gets no new file without text, as a picture has none. */
export async function withRepoWork(turn: Turn, git: GitStarter): Promise<TurnWork> {
  const { work } = await repoWork(turn, git);
  const hasText = (f: TurnFile): boolean =>
    f.status !== 'A' || f.after !== null || f.added.length > 0;
  return { ...work, files: work.files.filter(hasText) };
}
