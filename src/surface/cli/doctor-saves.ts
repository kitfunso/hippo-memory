// Which chat files and cursors show that hippo saves: what `hippo doctor` reads for each agent.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isObjectLike, isStringValue } from '../../base/session/capture-contract.js';
import { claudeFolderName, cwdsIn } from '../../base/util/claude-session.js';
import { claudeConfigDir, codexHomeDir } from '../../base/util/agent-homes.js';
import { envCaptureScripted, processEnv } from '../../base/util/env.js';
import { isJsonObjectLiteral, isJsonString, tryParseJson } from '../../base/util/json.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { DAY_MS } from '../../base/util/time.js';
import { tryReadJsonFile } from '../../host/json-file.js';
import { resolveProjectIdentity } from '../../host/project-identity.js';
import { realpathOrResolve } from '../../host/real-path.js';
import { diskAgentFiles } from '../../infra/agent-files.js';
import { chatStart, readTranscriptTail } from '../../infra/transcript-tail.js';
import { savedCursors, type SavedCursor } from '../capture/session-worker.js';
import { codexProgram, collectSessionTurns, type TranscriptRecord } from '../capture/transcript.js';
import { hippoPluginIsOn, hooksSince } from '../hooks-install/json-hooks.js';
import { HIPPO_REPLY_SAVE_MARKER } from '../hooks-install/rules/shared.js';
import type { DoctorCheck } from './doctor.js';

const HEAD_BYTES = 1024 * 1024;
const TAIL_BYTES = 8 * 1024 * 1024;
const MAX_TAILS = 50;
/** A reply this new may still be on its way to the store. */
const SETTLE_MS = 60_000;
/** A day inside the age at which a cursor is pruned. */
const MAX_AGE_MS = 29 * DAY_MS;

/** What doctor knows of the setup before it reads a chat. */
export interface SavesInput {
  readonly home: string;
  readonly cwd: string;
  readonly now: Date;
  /** The stores that could save a chat of this folder. */
  readonly stores: readonly string[];
  /** A store exists, is not shared and has `capture.userMessages` on. */
  readonly repliesSaved: boolean;
}

/** What one agent's chats and cursors show. */
export interface AgentSaves {
  readonly line: DoctorCheck;
  /** A save of this agent worked in the last 30 days. */
  readonly saved: boolean;
  /** Chats of this project with a finished reply that was not saved. */
  readonly unsaved: number;
  /** A chat file since the install is older than a cursor lives. */
  readonly oldChats: boolean;
}

interface ChatHead {
  readonly sessionId: string;
  readonly cwd: string;
}

/** The newest finished reply and the typed turn before it. */
interface Reply {
  readonly typedMs: number;
  readonly repliedMs: number;
}

interface ChatFile {
  readonly file: string;
  readonly mtimeMs: number;
}

interface Agent {
  readonly id: 'claude-save' | 'codex-save';
  readonly name: string;
  readonly cursors: readonly SavedCursor[];
  /** Null when the reply hook is not installed or its install time is unknown. */
  readonly sinceMs: number | null;
  /** Newest first. */
  readonly files: readonly ChatFile[];
  /** Null for a chat of another project, one a program runs, or a file hippo cannot read. */
  readonly head: (file: string) => ChatHead | null;
  /** The time of a line that ends a reply, or NaN. */
  readonly finishedAt: (record: TranscriptRecord) => number;
}

function skipped<E>(file: string, err: E): void {
  log.debug(`doctor: ${file} left out: ${errorMessage(err)}`, errorFields(err));
}

function inProject(cwd: string): (chatCwd: string) => boolean {
  const here = resolveProjectIdentity(cwd);
  if (here.name !== '') return (chat) => resolveProjectIdentity(chat).root === here.root;
  const folder = realpathOrResolve(cwd);
  return (chat) => realpathOrResolve(chat) === folder;
}

function newestFirst(files: readonly string[]): ChatFile[] {
  const stated = files.flatMap((file) => {
    try {
      return [{ file, mtimeMs: fs.statSync(file).mtimeMs }];
    } catch (err) {
      skipped(file, err);
      return [];
    }
  });
  return stated.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function listed(dir: string, recursive: boolean): string[] {
  const listing = diskAgentFiles.listFiles(dir, { recursive });
  if (listing.status === 'unreadable') log.debug(`doctor: not listed: ${listing.reason}`);
  return listing.status === 'ok' ? listing.files.map((name) => path.join(dir, name)) : [];
}

/** The chat files in the folders Claude Code names after this project or a folder in it. */
function claudeFiles(projects: string, cwd: string): string[] {
  const here = resolveProjectIdentity(cwd);
  const roots = [realpathOrResolve(cwd), ...(here.name === '' ? [] : [here.root])];
  const prefixes = roots.map(claudeFolderName);
  let folders: string[] = [];
  try {
    if (fs.existsSync(projects)) folders = diskAgentFiles.folderNames(projects);
  } catch (err) {
    skipped(projects, err);
  }
  return folders
    .filter((folder) => prefixes.some((prefix) => folder.startsWith(prefix)))
    .flatMap((folder) => listed(path.join(projects, folder), false))
    .filter((file) => file.endsWith('.jsonl') && !path.basename(file).startsWith('agent-'));
}

function headText(file: string): string {
  try {
    return diskAgentFiles.readHead(file, HEAD_BYTES) ?? '';
  } catch (err) {
    skipped(file, err);
    return '';
  }
}

function claudeHead(file: string, isHere: (cwd: string) => boolean): ChatHead | null {
  const cwd = cwdsIn(headText(file))[0];
  if (cwd === undefined || !isHere(cwd)) return null;
  return { sessionId: path.basename(file, '.jsonl'), cwd };
}

function codexHead(file: string, isHere: (cwd: string) => boolean): ChatHead | null {
  const meta = tryParseJson(headText(file).split('\n', 1)[0] ?? '');
  if (!isJsonObjectLiteral(meta) || meta.type !== 'session_meta') return null;
  const program = codexProgram(meta);
  if (program === 'sub-agent' || (program === 'exec' && !envCaptureScripted())) return null;
  const { payload } = meta;
  if (!isJsonObjectLiteral(payload)) return null;
  const { cwd, id } = payload;
  return isJsonString(cwd) && isJsonString(id) && isHere(cwd) ? { sessionId: id, cwd } : null;
}

function timeOf(record: TranscriptRecord & { readonly timestamp?: unknown }): number {
  const at = record.timestamp;
  return isStringValue(at) ? Date.parse(at) : Number.NaN;
}

function claudeFinishedAt(record: TranscriptRecord): number {
  const { type, isSidechain, message } = record;
  const ended =
    type === 'assistant' &&
    isSidechain !== true &&
    isObjectLike(message) &&
    'stop_reason' in message &&
    message.stop_reason === 'end_turn';
  return ended ? timeOf(record) : Number.NaN;
}

/** A turn that ends in an error completes too, with no message and no Stop hook. */
function codexFinishedAt(record: TranscriptRecord): number {
  const { type, payload } = record;
  if (type !== 'event_msg' || !isObjectLike(payload)) return Number.NaN;
  const kind = 'type' in payload ? payload.type : undefined;
  const last = 'last_agent_message' in payload ? payload.last_agent_message : undefined;
  const failed = 'error' in payload && Boolean(payload.error);
  const ended = kind === 'task_complete' || kind === 'turn_complete';
  return ended && isStringValue(last) && last !== '' && !failed ? timeOf(record) : Number.NaN;
}

function lastReply(file: string, finishedAt: Agent['finishedAt']): Reply | null {
  const replies: number[] = [];
  const visit = (record: TranscriptRecord): void => {
    const at = finishedAt(record);
    if (!Number.isNaN(at)) replies.push(at);
  };
  let tail: string;
  try {
    tail = readTranscriptTail(file, TAIL_BYTES);
  } catch (err) {
    skipped(file, err);
    return null;
  }
  const opts = { scriptedIsHuman: envCaptureScripted() };
  const turns = collectSessionTurns(tail, visit, opts);
  const repliedMs = replies.reduce((newest, at) => Math.max(newest, at), -Infinity);
  const typed = turns
    .filter((turn) => turn.role === 'user')
    .map((turn) => Date.parse(turn.at ?? ''));
  const typedMs = typed
    .filter((at) => at <= repliedMs)
    .reduce((newest, at) => Math.max(newest, at), -Infinity);
  return typedMs === -Infinity ? null : { typedMs, repliedMs };
}

interface Saves {
  /** This chat's cursor, null when it has none. */
  readonly chatMs: number | null;
  /** The newest save of the same agent among this project's chats. */
  readonly projectMs: number;
}

function isUnsaved({ typedMs, repliedMs }: Reply, saves: Saves, nowMs: number): boolean {
  const age = nowMs - repliedMs;
  if (age <= SETTLE_MS || age >= MAX_AGE_MS || repliedMs <= saves.projectMs) return false;
  return saves.chatMs === null || saves.chatMs < typedMs;
}

/** When the first store that could save a chat was made; 0 where the OS does not say. */
function firstStoreMs(stores: readonly string[]): number {
  const born = stores.flatMap((store) => {
    const db = fs.statSync(path.join(store, 'hippo.db'), { throwIfNoEntry: false });
    return db && db.birthtimeMs > 0 ? [db.birthtimeMs] : [];
  });
  return born.length > 0 ? Math.min(...born) : 0;
}

function projectSaveMs(agent: Agent): number {
  const newest = [...agent.cursors].sort((a, b) => b.savedAtMs - a.savedAtMs);
  const here = newest.find((c) => agent.head(realpathOrResolve(c.source)) !== null);
  return here?.savedAtMs ?? 0;
}

function chatCursor(agent: Agent, file: string, sessionId: string): SavedCursor | undefined {
  const real = realpathOrResolve(file);
  return (
    agent.cursors.find((c) => realpathOrResolve(c.source) === real) ??
    agent.cursors.find((c) => c.sessionId === sessionId)
  );
}

/** The chats of this project whose last finished reply was not saved, newest reply first. */
function unsavedChats(agent: Agent, input: SavesInput): string[] {
  if (agent.sinceMs === null || !input.repliesSaved) return [];
  const since = Math.max(agent.sinceMs, firstStoreMs(input.stores));
  const nowMs = input.now.getTime();
  const projectMs = projectSaveMs(agent);
  const found: Array<{ readonly sessionId: string; readonly repliedMs: number }> = [];
  let tails = 0;
  for (const { file, mtimeMs } of agent.files) {
    if (mtimeMs < since || nowMs - mtimeMs >= MAX_AGE_MS || mtimeMs <= projectMs) continue;
    const head = agent.head(file);
    if (head === null) continue;
    const began = chatStart(file);
    if (began === undefined || Date.parse(began) < since) continue;
    if (++tails > MAX_TAILS) break;
    const reply = lastReply(file, agent.finishedAt);
    const chatMs = chatCursor(agent, file, head.sessionId)?.savedAtMs ?? null;
    if (reply && isUnsaved(reply, { chatMs, projectMs }, nowMs)) {
      found.push({ sessionId: head.sessionId, repliedMs: reply.repliedMs });
    }
  }
  return found.sort((a, b) => b.repliedMs - a.repliedMs).map((chat) => chat.sessionId);
}

function saveLine(agent: Agent, unsaved: readonly string[]): DoctorCheck {
  const last = agent.cursors.reduce((newest, c) => Math.max(newest, c.savedAtMs), 0);
  const when = new Date(last).toISOString().slice(0, 16).replace('T', ' ');
  const seen = last > 0 ? `last save that worked ${when} UTC` : 'no save seen in the last 30 days';
  const detail = `${agent.name}: ${seen}`;
  if (unsaved.length === 0) return { id: agent.id, status: 'info', detail };
  return {
    id: agent.id,
    status: 'warn',
    detail:
      `${detail}; ${unsaved.length} chat(s) of this project finished a reply that was not saved ` +
      `(newest ${unsaved[0].slice(0, 8)})`,
    fix:
      'see that the hippo hooks run (/hooks) and read ~/.hippo/logs/, then finish one reply in a ' +
      'new chat and run hippo doctor again',
  };
}

function agentSaves(agent: Agent, input: SavesInput): AgentSaves {
  const unsaved = unsavedChats(agent, input);
  const nowMs = input.now.getTime();
  const { sinceMs } = agent;
  return {
    line: saveLine(agent, unsaved),
    saved: agent.cursors.length > 0,
    unsaved: unsaved.length,
    oldChats:
      sinceMs !== null &&
      agent.files.some((f) => f.mtimeMs >= sinceMs && nowMs - f.mtimeMs > MAX_AGE_MS),
  };
}

/** When the plugin was last installed or updated; null when its record cannot be read. */
function pluginSince(claudeDir: string): number | null {
  const record = tryReadJsonFile(path.join(claudeDir, 'plugins', 'installed_plugins.json'));
  const plugins = isJsonObjectLiteral(record) ? record.plugins : undefined;
  if (!isJsonObjectLiteral(plugins)) return null;
  const times = Object.entries(plugins)
    .filter(([name]) => name.startsWith('hippo-memory@'))
    .flatMap(([, entries]) => (Array.isArray(entries) ? entries : []))
    .map((entry) => {
      if (!isJsonObjectLiteral(entry)) return Number.NaN;
      const at = entry.lastUpdated ?? entry.installedAt;
      return isJsonString(at) ? Date.parse(at) : Number.NaN;
    })
    .filter((time) => !Number.isNaN(time));
  return times.length > 0 ? Math.max(...times) : null;
}

function holdsReplyHook(file: string): boolean {
  return JSON.stringify(tryReadJsonFile(file) ?? '').includes(HIPPO_REPLY_SAVE_MARKER);
}

function claudeSince(claudeDir: string): number | null {
  const settings = path.join(claudeDir, 'settings.json');
  if (hippoPluginIsOn(tryReadJsonFile(settings))) return pluginSince(claudeDir);
  return holdsReplyHook(settings) ? hooksSince(settings) : null;
}

function isUnder(file: string, folder: string): boolean {
  return realpathOrResolve(file).startsWith(realpathOrResolve(folder) + path.sep);
}

/** Claude Code's last save, and the chats of this project it did not save. */
export function claudeSaves(input: SavesInput): AgentSaves {
  const claudeDir = claudeConfigDir(input.home, processEnv());
  const projects = path.join(claudeDir, 'projects');
  const isHere = inProject(input.cwd);
  const agent: Agent = {
    id: 'claude-save',
    name: 'Claude Code',
    cursors: savedCursors().filter((c) => c.runtime !== 'codex' && isUnder(c.source, projects)),
    sinceMs: claudeSince(claudeDir),
    files: newestFirst(claudeFiles(projects, input.cwd)),
    head: (file) => claudeHead(file, isHere),
    finishedAt: claudeFinishedAt,
  };
  return agentSaves(agent, input);
}

/** Codex's last save, and the chats of this project it did not save. */
export function codexSaves(input: SavesInput): AgentSaves {
  const codexDir = codexHomeDir(input.home, processEnv());
  const hooks = path.join(codexDir, 'hooks.json');
  const rollouts = listed(path.join(codexDir, 'sessions'), true).filter((file) => {
    const name = path.basename(file);
    return name.startsWith('rollout-') && name.endsWith('.jsonl');
  });
  const isHere = inProject(input.cwd);
  const agent: Agent = {
    id: 'codex-save',
    name: 'Codex',
    cursors: savedCursors().filter((c) => c.runtime === 'codex'),
    sinceMs: holdsReplyHook(hooks) ? hooksSince(hooks) : null,
    files: newestFirst(rollouts),
    head: (file) => codexHead(file, isHere),
    finishedAt: codexFinishedAt,
  };
  return agentSaves(agent, input);
}

/** The settings file that turns every Claude Code hook off, or null. Local settings win over
 * project settings, and those over the user's. */
export function hooksOffFile(home: string, cwd: string): string | null {
  const here = resolveProjectIdentity(cwd);
  const folders = [...new Set([...(here.name === '' ? [] : [here.root]), path.resolve(cwd)])];
  const inFolders = (name: string): string[] => folders.map((f) => path.join(f, '.claude', name));
  const files = [
    path.join(claudeConfigDir(home, processEnv()), 'settings.json'),
    ...inFolders('settings.json'),
    ...inFolders('settings.local.json'),
  ];
  let off: string | null = null;
  for (const file of files) {
    const settings = tryReadJsonFile(file);
    const value = isJsonObjectLiteral(settings) ? settings.disableAllHooks : undefined;
    if (value === true) off = file;
    else if (value === false) off = null;
  }
  return off;
}
