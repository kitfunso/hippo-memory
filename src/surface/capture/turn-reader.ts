// Reads the work of one turn from a Claude Code transcript, and adds what its repos show of it.
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TurnFile, TurnWork } from '../../base/guards/turn-work.js';
import type { GitRunner } from '../../base/ports/git.js';
import { isObjectLike, isStringValue } from '../../base/session/capture-contract.js';
import { tryParseJson } from '../../base/util/json.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { gitConfigPath } from '../../host/project-remote.js';
import { PRE_COMPACT_TAIL_BYTES, readOpenTranscriptTail } from '../../infra/transcript-tail.js';
import { fromGitBash, isNetworkPath, shellFiles, type ShellFile } from './shell-files.js';
import { CLAUDE_CODE_COMMAND_PREFIXES, SCRIPTED_CLAUDE_ENTRYPOINT } from './transcript.js';

const TAIL_MAX_BYTES = 64 * 1024 * 1024;
const GIT_BUDGET_MS = 5_000;
const GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_REPOS = 4;
const MAX_COMMITS = 10;
const MAX_FILES_PER_PATCH = 60;
const MAX_FILE_CHARS = 400_000;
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

interface TurnEdit {
  /** When the file was written, in ms. */
  readonly at: number;
  readonly file: TurnFile;
}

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
}

interface Entry {
  readonly type?: unknown;
  readonly timestamp?: unknown;
  readonly isMeta?: unknown;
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
  if (entry.type !== 'user' || entry.isMeta === true || entry.isSidechain === true) return false;
  if (entry.isCompactSummary === true) return false;
  return !blocks(entry).some((b) => {
    if (b.type === 'tool_result') return true;
    const head = isStringValue(b.text) ? b.text.trimStart() : '';
    // A task notice is the one machine line Claude Code stops before, so it starts a turn.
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

function patchSide(patch: readonly string[][], drop: '+' | '-'): string {
  return patch
    .map((h) =>
      h
        .filter((l) => l[0] !== drop)
        .map((l) => l.slice(1))
        .join('\n'),
    )
    .join('\n');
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
  const original = isStringValue(r.originalFile) ? r.originalFile : undefined;
  const { oldString, newString } = r;
  let after = content;
  if (after === undefined && original !== undefined && isStringValue(oldString)) {
    const next = String(newString);
    after =
      r.replaceAll === true
        ? original.split(oldString).join(next)
        : original.replace(oldString, () => next);
  }
  const file: TurnFile = {
    path: r.filePath.replaceAll('\\', '/'),
    status: created ? 'A' : 'M',
    added: created ? (content ?? '').split('\n') : marked(patch, '+'),
    removed: created ? [] : marked(patch, '-'),
    before: created ? null : (original ?? patchSide(patch, '+')),
    after: after ?? patchSide(patch, '-'),
  };
  return [{ at: Date.parse(at), file }];
}

function callsOf({ entry }: Line): Call[] {
  if (entry.type !== 'assistant') return [];
  return blocks(entry).flatMap((b) => {
    if (b.type !== 'tool_use' || (b.name !== 'Bash' && b.name !== 'PowerShell')) return [];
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

function turnOf(lines: readonly Line[], start: Line): Turn {
  const own = lines.filter((l) => l.at >= start.at);
  // A sub-agent's lines are not the turn's work.
  const main = own.filter((l) => l.entry.isSidechain !== true);
  const spoken = main.filter((l) => l.entry.type === 'user' || l.entry.type === 'assistant');
  const end = spoken.reduce((at, l) => (l.at > at ? l.at : at), start.at);
  const inside = main.filter((l) => l.at <= end);
  const calls = inside.flatMap(callsOf);
  const committing = calls.filter((c) => COMMIT_COMMAND.test(c.command));
  const cwds = inside.map((l) => l.entry.cwd).filter(isStringValue);
  const edits = inside.flatMap(editOf);
  const commands = calls.map((c) => c.command);
  const { entrypoint } = start.entry;
  return {
    start: start.at,
    end,
    isScripted: isStringValue(entrypoint) && SCRIPTED_CLAUDE_ENTRYPOINT.test(entrypoint),
    work: capped({ files: merged([], edits), commands, commits: [], reply: replyOf(inside) }),
    edits,
    folders: [...new Set([...committing.flatMap(moves), ...calls.flatMap(moves), ...cwds])],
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

/** One file as a commit left it; a later edit of the same file counts from `until`. */
interface CommitFile {
  readonly until: number;
  readonly file: TurnFile;
}

/** One key for each spelling of a path that the file system reads as the same file. */
const fileKey = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);

/** The newest text of each path: commits oldest first, then every edit made after its commit. */
function merged(committed: readonly CommitFile[], edits: readonly TurnEdit[]): TurnFile[] {
  const out = new Map<string, CommitFile>();
  for (const c of committed) out.set(fileKey(c.file.path), c);
  for (const { at, file } of edits) {
    const was = out.get(fileKey(file.path));
    if (was && at < was.until) continue;
    const stacked: TurnFile = was
      ? {
          ...was.file,
          status: was.file.status === 'D' ? 'M' : was.file.status,
          added: [...was.file.added, ...file.added],
          removed: [...was.file.removed, ...file.removed],
          after: file.after,
        }
      : file;
    out.set(fileKey(file.path), { until: was?.until ?? 0, file: stacked });
  }
  return [...out.values()].map((c) => c.file);
}

function capped(work: TurnWork): TurnWork {
  let used = 0;
  const files = work.files.map((f) => {
    used += (f.before?.length ?? 0) + (f.after?.length ?? 0);
    return used > MAX_WORK_CHARS ? { ...f, before: null, after: null } : f;
  });
  return { ...work, files };
}

type Run = (cwd: string, args: readonly string[], input?: string) => string | undefined;

/** git under one time budget for all calls; a failed or late call gives nothing. */
function budgeted(git: GitRunner): Run {
  const deadline = Date.now() + GIT_BUDGET_MS;
  return (cwd, args, input) => {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) return undefined;
    const done = git.run(args, {
      cwd,
      timeoutMs,
      maxBuffer: GIT_OUTPUT_BYTES,
      stderr: 'drop',
      input,
    });
    return done.ok ? done.stdout : undefined;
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
  readonly repo: string;
  readonly sha: string;
  /** Commit time in seconds. */
  readonly at: number;
  readonly parents: string;
}

/** The repo's commits of this turn, oldest first, without those an amend replaced. */
function commitsOf(repo: string, turn: Turn, run: Run): Commit[] {
  const words = new Set(turn.text.match(SHA_WORD));
  if (words.size === 0) return [];
  const since = `--since=${turn.start.slice(0, 19)}Z`;
  // From the named commits, not `--all --reflog`, which takes too long in a repo with many refs.
  const out = run(
    repo,
    [
      'log',
      '--topo-order',
      '--no-merges',
      '--ignore-missing',
      since,
      '--format=%H%x09%ct%x09%P',
      '--stdin',
    ],
    `${[...words].join('\n')}\n`,
  );
  const from = Date.parse(turn.start) / 1000;
  const to = Date.parse(turn.end) / 1000;
  const found = (out ?? '').split('\n').flatMap((line) => {
    const [sha, time, parents] = line.split('\t');
    const at = Number(time);
    if (!sha || at < from || at > to) return [];
    return turn.text.includes(sha.slice(0, 7)) ? [{ repo, sha, at, parents }] : [];
  });
  found.reverse();
  const replaced = (c: Commit): boolean =>
    found.some((o) => o !== c && o.parents === c.parents && o.at >= c.at);
  if (!found.some(replaced)) return found;
  const held = run(repo, ['log', '--branches', '--tags', 'HEAD', since, '--format=%H']);
  return held === undefined ? found : found.filter((c) => held.includes(c.sha) || !replaced(c));
}

/** The files of a `git show` patch with full context; a binary file has no hunk and drops out. */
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
      after: status === 'D' ? null : textOf(lines, '+'),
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

// A patch line starts with a space, +, - or \, so only a header starts a line with NUL and a sha.
const SHOWN_HEADER = /(?<![^\n])\0(?=[0-9a-f]{40}\0)/;

interface ReadCommit {
  readonly message: string;
  readonly files: readonly CommitFile[];
}

/** The given commits in their order, from one `git show` per repo. */
function readCommits(commits: readonly Commit[], run: Run): ReadCommit[] {
  const shown = new Map<string, { message: string; diff: string }>();
  for (const repo of new Set(commits.map((c) => c.repo))) {
    // shortcut: one output bound for all commits of a repo; read one by one if a turn overflows it.
    const out = run(repo, [
      '-c',
      'core.quotePath=false',
      'show',
      '--format=%x00%H%x00%B%x00',
      ...PATCH_OPTIONS,
      ...commits.filter((c) => c.repo === repo).map((c) => c.sha),
    ]);
    for (const record of (out ?? '').split(SHOWN_HEADER).slice(1)) {
      const [sha, message, ...diff] = record.split('\0');
      shown.set(sha, { message: message.trim(), diff: diff.join('\0') });
    }
  }
  return commits.flatMap((c) => {
    const got = shown.get(c.sha);
    if (!got) return [];
    // git keeps whole seconds, so an edit in the commit's own second came before it.
    const until = (c.at + 1) * 1000;
    const files = patchFiles(got.diff, c.repo).map((file) => ({ until, file }));
    return [{ message: got.message, files }];
  });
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

/** A file git does not track yet, as a new file; null for a binary, long or unreadable one. */
function newFile(file: string): TurnFile | null {
  let text: string;
  try {
    // A character takes at most 4 bytes, so a larger file is too long without a read.
    if (fs.statSync(file).size > MAX_FILE_CHARS * 4) return null;
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    log.debug(`turn reader: cannot read a new file: ${errorMessage(err)}`, errorFields(err));
    return null;
  }
  if (text.length > MAX_FILE_CHARS || text.includes('\0')) return null;
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const added = lines.map((l) => l.replace(/\r$/, ''));
  return { path: file, status: 'A', added, removed: [], before: null, after: text };
}

/** What one repo shows of the files: changes against HEAD, and new files it does not ignore. */
function repoFiles(top: string, files: readonly ShellFile[], run: Run): TurnEdit[] {
  const names = files.map((f) => path.relative(top, f.path).replaceAll('\\', '/'));
  const literal = '--literal-pathspecs';
  const quoting = ['-c', 'core.quotePath=false'];
  const diff = run(top, [literal, ...quoting, 'diff', 'HEAD', ...PATCH_OPTIONS, '--', ...names]);
  const others = ['ls-files', '--others', '--exclude-standard', '-z', '--', ...names];
  const untracked = (run(top, [literal, ...others]) ?? '').split('\0').filter(Boolean);
  const read = [
    ...patchFiles(diff ?? '', top),
    ...untracked.flatMap((name) => newFile(`${top}/${name}`) ?? []),
  ];
  const at = new Map(files.map((f) => [fileKey(f.path), f.at]));
  return read.flatMap((file) => {
    const time = at.get(fileKey(file.path));
    return time === undefined ? [] : [{ at: time, file }];
  });
}

/** The files the turn's commands name and changed, as git shows them; no git call without one. */
function shellEdits(turn: Turn, run: Run): TurnEdit[] {
  const named = shellFiles(turn.work.commands, turn.folders, turn.start, turn.end);
  return [...byRepo(named)].flatMap(([top, files]) => repoFiles(top, files, run));
}

/** For each path the last writer wins: a diff against HEAD already holds the edits before it. */
function joined(edits: readonly TurnEdit[], shell: readonly TurnEdit[]): TurnEdit[] {
  const same = (a: TurnEdit, b: TurnEdit): boolean => fileKey(a.file.path) === fileKey(b.file.path);
  const last = shell.filter((s) => !edits.some((e) => same(e, s) && e.at >= s.at));
  return [...edits.filter((e) => !last.some((s) => same(e, s))), ...last];
}

/** The turn's commits, read from the repos it touched; no git call without a commit command. */
function committed(turn: Turn, run: Run): ReadCommit[] {
  if (!turn.work.commands.some((c) => COMMIT_COMMAND.test(c))) return [];
  const all = reposOf(turn.folders).flatMap((repo) => commitsOf(repo, turn, run));
  const newest = [...new Map(all.map((c) => [c.sha, c])).values()]
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_COMMITS);
  return readCommits(newest, run);
}

/**
 * The turn's work with its commits and the files its shell commands changed; the file tools' work
 * alone when git gives nothing. A shell file counts when a command names it, it was modified during
 * the turn and its repo does not ignore it. A commit whose sha the turn's text never shows
 * (`git commit -q`) is not seen.
 */
export function withRepoWork(turn: Turn, git: GitRunner): TurnWork {
  const run = budgeted(git);
  // Commits first: the git budget is shared, and the shell's files must not use it up before them.
  const read = committed(turn, run);
  const edits = joined(turn.edits, shellEdits(turn, run));
  return capped({
    ...turn.work,
    files: merged(
      read.flatMap((r) => r.files),
      edits,
    ),
    commits: read.map((r) => r.message),
  });
}
