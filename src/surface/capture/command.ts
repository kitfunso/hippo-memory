import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createMemory,
  isUserMessage,
  Layer,
  USER_MESSAGE_TAG,
  USER_RULE_TAG,
  type MemoryEntry,
} from '../../base/memory/entry.js';
import { statedText } from '../../base/session/lead-label.js';
import { duplicateKey, storedTextKeys } from '../../base/util/same-text.js';
import {
  endsEveryUse,
  isFileCopy,
  retiredBefore,
  ruleReplaces,
} from '../../base/memory/rule-replaces.js';
import { isCertainReason, storedDefect } from '../../base/memory/memory-quality.js';
import { maskEmails, redactSecretsStrict } from '../../base/util/secret-detect.js';
import type { HippoConfig } from '../../base/config/config.js';
import {
  inGlobalStore,
  homeProjectNames,
  projectId,
  projectNames,
  type ProjectRef,
} from '../../base/scope/project-identity.js';
import { captureQuestion } from '../../base/records/forgotten-value.js';
import { LOCAL_MESSAGE_OWNER } from '../../base/scope/recall-scope.js';
import { isGlobalStoreRoot, isInitialized } from '../../host/project-identity.js';
import { isSharedStore } from '../../host/config-file.js';
import { readTextFile } from '../../host/json-file.js';
import { errorMessage, log, errorFields, type LineLog } from '../../base/util/log.js';
import { teeStdStreams } from '../../host/stream-tee.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import { READ_PAGE_ROWS } from '../../base/util/pages.js';
import {
  boldTwins,
  extractFromTexts,
  scrubbedItems,
  isStatedRule,
  type BoldTwin,
  type ExtractedItem,
} from './extract.js';
import { neighbourFinder, neighbourText, withAllowedNeighbours } from './neighbours.js';
import { followUpRules, usageLine, withFollowUpRules, type FollowUpRule } from './follow-up.js';
import {
  type SessionTurn,
  collectSessionTurns,
  sessionTail,
  resolveLastSessionTranscript,
} from './transcript.js';
import type { CaptureDedup, CapturedOutcome } from '../../base/ports/store/capture.js';
import type { HeldText } from '../../base/ports/store/types.js';
import type { HippoStore, StoreGroups } from '../../base/ports/store.js';
import type { Llm } from '../../base/ports/llm.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { evalClock } from '../../infra/eval-switches.js';
import { chatStart } from '../../infra/transcript-tail.js';
import { messageRef, userMessageItems } from './user-messages.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';

export interface CaptureOptions {
  source: 'stdin' | 'file' | 'last-session';
  filePath?: string;
  /** Explicit transcript path for `--last-session`. Without one, `stdinText` is used, then
   * auto-discovery under `<claude config dir>/projects/` on a manual run. */
  transcriptPath?: string;
  /** Read from stdin by the caller (cli.ts), which owns the bounded wait.
   * `stdinTimedOut` marks an empty read "unknown", not "no payload". */
  stdinText?: string;
  stdinTimedOut?: boolean;
  sessionTurns?: readonly SessionTurn[];
  /** HIPPO_CAPTURE_SCRIPTED: a scripted session's user turns are the person's. */
  scriptedIsHuman?: boolean;
  /** The session the turns came from; without it a transcript's file name stands in. */
  sessionId?: string;
  /** Save the messages the person typed too. Only a session-end worker sets it, and only for the
   * folder's own store, so a scanned transcript never gets them; capture drops it for a global or shared store. */
  saveMessages?: boolean;
  /** False when `sessionTurns` is a later slice of the session (a turn capture), so its first user
   * turn answers the agent. */
  fromStart?: boolean;
  /** Tee stdout/stderr to this log file while capture runs, so SessionEnd output (lost in TUI teardown) shows via
   *  `hippo last-sleep`.
   *  Appends, because `hippo sleep` writes the same file first. */
  logFile?: string | null;
  dryRun: boolean;
  global: boolean;
  /**
   * The caller's tenant: the dedup read counts only its memories, except under `global`, which
   * counts every tenant's.
   */
  tenantId: string;
  /** The session's project: rows are stamped with its id, and dedup reads its rows under either
   * name. */
  originProject?: ProjectRef;
}

/** The folder a capture writes to, the global one under `global`, and its store, which the CLI
 * root builds. */
export interface CaptureTarget {
  readonly root: string;
  readonly config: HippoConfig;
  readonly store: Pick<StoreGroups, 'captures' | 'folderFiles' | 'rejections' | 'entryWrites'> &
    Pick<HippoStore, 'entriesWhere'>;
  /** Embeds each captured row, off the capture's path. */
  readonly embed: (entry: MemoryEntry) => void;
  /** Takes away the shared copies of the rules of `project` that `reversals` retired; the lines say
   * what went. */
  readonly dropRetiredCopies?: (
    reversals: readonly MemoryEntry[],
    project: readonly string[],
  ) => Promise<readonly string[]>;
  /** Picks the rules in the person's follow-up turns; without it capture reads word patterns only. */
  readonly llm?: Llm;
  /** The model a customer-endpoint `llm` always calls, named in the usage line; unset for Anthropic's. */
  readonly llmModel?: string;
  /** Why no `llm` came when the config asked for one; printed inside the capture's log. */
  readonly llmMissing?: string;
}

export async function runCapture(target: CaptureTarget, options: CaptureOptions): Promise<void> {
  // Tee to a log file for the SessionEnd hook; APPEND, because `hippo sleep` runs first in that
  // sequence and already wrote its header and body.
  const restoreStdio = options.logFile ? beginLogTee(options.logFile) : null;
  try {
    await runCaptureCore(target, namedFor(target, options));
    if (options.logFile) console.log('[hippo] capture complete');
  } catch (err) {
    if (options.logFile) console.log(`[hippo] capture failed: ${errorMessage(err)}`);
    throw err;
  } finally {
    if (restoreStdio) restoreStdio();
  }
}

/** Append-mode tee: mirror every stdout/stderr chunk to `logFile` until the returned restore
 * function is called. */
function beginLogTee(logFile: string): () => void {
  if (!writeLogBanner(logFile)) return () => {};

  return teeStdStreams(logFile);
}

/** Creates the log's folder and appends the banner line; false, after a warning, when the log
 * cannot be written. */
function writeLogBanner(logFile: string): boolean {
  try {
    fs.mkdirSync(path.dirname(logFile), PRIVATE_DIR);
    fs.appendFileSync(
      logFile,
      `[hippo] ${new Date().toISOString()} capturing session...\n`,
      'utf8',
    );
  } catch (err) {
    log.warn(`could not open log file ${logFile}: ${errorMessage(err)}`, errorFields(err));
    return false;
  }
  return true;
}

/** The capture's project as the target knows it, or a folder's plain name would stand on a row that
 * every folder of that name reads. */
function namedFor({ root }: CaptureTarget, options: CaptureOptions): CaptureOptions {
  const { originProject } = options;
  const inShared = isGlobalStoreRoot(root) && !isSharedStore(root);
  if (originProject === undefined || !inShared) return options;
  return { ...options, originProject: inGlobalStore(originProject) };
}

async function runCaptureCore(target: CaptureTarget, options: CaptureOptions): Promise<void> {
  if (options.global) {
    await target.store.folderFiles.ensure();
  } else if (!isInitialized(target.root)) {
    console.error(
      `No hippo store at ${target.root} (searched ${process.cwd()} and its parents up to your home directory). ` +
        `Run \`hippo init\` first.`,
    );
    process.exitCode = 1;
    return;
  }

  const read = readCaptureTexts(options);
  if (read === null) return;
  const { texts, userTexts, firstFollowUp, followUps, turns } = read;

  if (texts.every((text) => text.trim().length === 0)) {
    console.log('No text to capture from.');
    return;
  }

  const scrub = (text: string): string => maskEmails(redactSecretsStrict(text));
  const scrubbed = texts.map(scrub);
  const dedup = await captureDedup(target, options);
  const rules = await modelRules(target, dedup, followUps);
  const neighbours = neighbourFinder(target.config);
  const patterned = extractFromTexts(scrubbed, userTexts, firstFollowUp, neighbours);
  const transcriptPath = read.transcriptPath ?? options.transcriptPath;
  const named = { ...options, transcriptPath, sessionId: captureSession(options, transcriptPath) };
  const messages = typedMessages(target, named, turns, scrub);
  const extracted = [
    ...scrubbedItems(withFollowUpRules(patterned, rules, scrub), scrub).map((item) =>
      withSource(item, turns, named.sessionId, scrub),
    ),
    ...messages,
  ];

  if (extracted.length === 0) {
    console.log('No actionable items found in the input.');
    return;
  }

  const held = await storedKeysInView(target.store, dedup, extracted, boldTwins(scrubbed, scrub));

  const saved = await captureFromCli(target, named, dedup, extracted, held);
  await replaceJoinedPins(target.store, named, rules, saved);
}

/** A reply save pins each sentence before the model joins them, so the joined rule replaces those
 * pins of the same chat. They are superseded, never deleted. */
async function replaceJoinedPins(
  store: CaptureTarget['store'],
  { tenantId, sessionId }: CaptureOptions,
  rules: readonly FollowUpRule[],
  saved: readonly MemoryEntry[],
): Promise<void> {
  if (tenantId === undefined || sessionId === undefined) return;
  for (const rule of rules.filter(({ sentences }) => sentences.length > 1)) {
    const successor = saved.find((e) => duplicateKey(e.content) === duplicateKey(rule.content));
    if (!successor) continue;
    const parts = new Set(rule.sentences.map((s) => duplicateKey(statedText(s))));
    const filter = { tenantId, sessionId, live: true } as const;
    const reader = { tenantId, actor: CLI_ACTOR, ownScope: null, role: 'admin' } as const;
    try {
      const { entries } = await store.entriesWhere(filter, { limit: READ_PAGE_ROWS, newest: true });
      // A correction from another chat may have retired it on the save; the write below would undo that.
      if (!entries.some((e) => e.id === successor.id)) continue;
      for (const old of entries.filter((e) => e.pinned && parts.has(duplicateKey(e.content)))) {
        await store.entryWrites.supersede({ ...reader, oldId: old.id, successor });
      }
    } catch (err) {
      // The capture is stored by now, so this only warns.
      log.warn(
        `could not replace the pins of a joined rule: ${errorMessage(err)}`,
        errorFields(err),
      );
    }
  }
}

/** A saved rule that ends every use of `X` may have retired a rule other projects read a copy of. The
 * capture is stored by now, so a failure only warns. */
async function dropRetiredCopies(
  target: CaptureTarget,
  { ruleProject = [] }: CaptureDedup,
  saved: readonly MemoryEntry[],
): Promise<void> {
  const reversals = saved.filter(
    ({ tags, content }) => tags.includes(USER_RULE_TAG) && endsEveryUse(content),
  );
  if (ruleProject.length === 0 || reversals.length === 0) return;
  try {
    const lines = (await target.dropRetiredCopies?.(reversals, ruleProject)) ?? [];
    for (const line of lines) console.log(line);
  } catch (err) {
    log.warn(
      `could not remove the shared copies of a replaced rule: ${errorMessage(err)}`,
      errorFields(err),
    );
  }
}

/** The typed messages to save, none when this capture saves no messages. */
function typedMessages(
  { root, config }: CaptureTarget,
  options: CaptureOptions,
  turns: readonly SessionTurn[],
  scrub: (text: string) => string,
): ExtractedItem[] {
  // Every project reads the global store (the home folder's own) and every member a shared one.
  const keeps =
    options.saveMessages === true &&
    config.capture.userMessages &&
    !isGlobalStoreRoot(root) &&
    !isSharedStore(root);
  return keeps ? userMessageItems(turns, scrub, options.sessionId) : [];
}

/** The item with the time and the reference of the person's turn that said it, if one did. */
function withSource(
  item: ExtractedItem,
  turns: readonly SessionTurn[],
  sessionId: string | undefined,
  scrub: (text: string) => string,
): ExtractedItem {
  const after = item.turnsFromEnd;
  if (after === undefined) return item;
  const turn = turns.filter(({ role }) => role === 'user').at(-1 - after);
  if (!turn) return item;
  return { ...item, saidAt: turn.at, artifactRef: messageRef(sessionId, turn, scrub) };
}

const warnLine: LineLog = (line, opts) => log.warn(line, opts?.fields);

/** The rules the model finds in the person's later turns, when the target has one. */
async function modelRules(
  { llm, llmModel, llmMissing }: CaptureTarget,
  { ruleProject = [] }: CaptureDedup,
  followUps: readonly string[],
): Promise<readonly FollowUpRule[]> {
  if (!llm) {
    if (llmMissing) warnLine(llmMissing);
    return [];
  }
  // A rule with no project to belong to would pin into every project.
  if (ruleProject.length === 0) return [];
  const { rules, usage } = await followUpRules(followUps, llm, warnLine);
  if (usage) console.log(usageLine(usage, llmModel));
  return rules;
}

async function captureFromCli(
  target: CaptureTarget,
  options: CaptureOptions,
  dedup: CaptureDedup,
  extracted: readonly ExtractedItem[],
  { keys, ruleKeys }: HeldKeys,
): Promise<readonly MemoryEntry[]> {
  const { store, config, embed } = target;
  const writeOpts: CaptureWriteOptions = {
    tenantId: options.global ? undefined : options.tenantId,
    originProject: options.originProject,
    sessionId: options.sessionId,
    lean: false,
    dedup,
    chatStartedAt: chatStart(options.transcriptPath),
    now: evalClock()(),
  };
  if (options.dryRun) {
    const preview = await previewCapture({ store, config }, writeOpts, extracted, keys, ruleKeys);
    printCaptureTally(options, preview);
    return [];
  }
  const into = { store, config, embed };
  const { saved, ...tally } = await captureExtractedItems(
    into,
    writeOpts,
    extracted,
    keys,
    ruleKeys,
  );
  printCaptureTally(options, tally);
  await dropRetiredCopies(target, dedup, saved);
  return saved;
}

/** The session given, or the one the transcript is named for. */
function captureSession(
  { sessionId, transcriptPath }: CaptureOptions,
  found = transcriptPath,
): string | undefined {
  if (sessionId !== undefined || !found) return sessionId;
  return sessionFromName(found);
}

/** The session id that a transcript's own name gives. */
export function sessionFromName(file: string): string {
  const name = path.basename(file, '.jsonl');
  // A Copilot log is `<session id>/events.jsonl`.
  if (name === 'events') return path.basename(path.dirname(file));
  // A Codex log is `rollout-<date>T<time>-<session id>.jsonl`.
  return name.replace(/^rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-/, '');
}

/** A message is the transcript and an item is what capture made of it, so each dedupes in its own
 * lane: the same text can be both, and a held message never stops a rule. */
function laneKey(item: { readonly content: string; readonly tags?: readonly string[] }): string {
  const key = duplicateKey(item.content);
  return isUserMessage(item) ? `${USER_MESSAGE_TAG}\n${key}` : key;
}

/** Held keys, each twin's clean text too when a held row has its old text and repair keeps that
 * row: a pinned row, or one whose text is no certain defect. A held message adds its lane key. */
export function heldKeysOf(all: readonly HeldText[], twins: readonly BoldTwin[]): Set<string> {
  const rows = all.filter((row) => !isUserMessage(row));
  const keys = storedTextKeys(rows);
  for (const key of twinKeys(rows, twins)) keys.add(key);
  for (const row of all) if (isUserMessage(row)) keys.add(laneKey(row));
  return keys;
}

/** The held keys that also stop a stated rule written for `ruleProject` (its names): every copy
 * but a file's and one the store's write replaces, which holds the rule's exact text, so a bold
 * twin still stops it. */
export function ruleHeldKeysOf(
  all: readonly HeldText[],
  twins: readonly BoldTwin[],
  ruleProject: readonly string[],
): Set<string> {
  const rows = all.filter((row) => !isUserMessage(row) && !isFileCopy(row));
  const keys = storedTextKeys(rows.filter((row) => !ruleReplaces(row, ruleProject)));
  for (const key of twinKeys(rows, twins)) keys.add(key);
  return keys;
}

function twinKeys(rows: readonly HeldText[], twins: readonly BoldTwin[]): string[] {
  const keys = storedTextKeys(rows);
  const pinned = storedTextKeys(rows.filter((row) => row.pinned));
  return twins
    .filter(({ old }) =>
      (isCertainReason(storedDefect(old)) ? pinned : keys).has(duplicateKey(old)),
    )
    .map((twin) => duplicateKey(twin.clean));
}

/** The held keys, and those that also stop a stated rule. */
interface HeldKeys {
  readonly keys: Set<string>;
  readonly ruleKeys: ReadonlySet<string>;
}

// Dedup only against rows this capture's reader sees: another tenant's or project's rows are
// hidden, so they must not stop its own copy.
async function storedKeysInView(
  store: Pick<StoreGroups, 'captures'>,
  { tenantId, project, everyScope, ruleProject = [] }: CaptureDedup,
  extracted: readonly ExtractedItem[],
  twins: readonly BoldTwin[],
): Promise<HeldKeys> {
  // The lookup matches stored text exactly, so it also asks for the lines as capture once stored them.
  const texts = [...extracted.map((item) => item.content), ...twins.map((twin) => twin.old)];
  const rows = await store.captures.textsHolding(tenantId, texts, { project, everyScope });
  const ruleKeys = ruleHeldKeysOf(rows, twins, ruleProject);
  for (const item of extracted.filter(isStatedRule)) {
    const stopping = rows.filter((row) => !retiredBefore(row, item.saidAt));
    const key = duplicateKey(item.content);
    if (!ruleHeldKeysOf(stopping, twins, ruleProject).has(key)) ruleKeys.delete(key);
  }
  return { keys: heldKeysOf(rows, twins), ruleKeys };
}

async function captureDedup(
  { root, store }: CaptureTarget,
  options: CaptureOptions,
): Promise<CaptureDedup> {
  const tenantId = options.global ? ALL_TENANTS : options.tenantId;
  const origin = options.originProject;
  if (origin !== undefined && projectId(origin) !== '') {
    const names = projectNames(origin);
    return { tenantId, everyScope: true, project: names, ruleProject: names };
  }
  const ruleProject = origin === undefined ? homeProjectNames(await store.folderFiles.home()) : [];
  const noRuleHome = isGlobalStoreRoot(root) && ruleProject.length === 0;
  return { tenantId, everyScope: true, ruleProject, noRuleHome };
}

function printCaptureTally(
  options: CaptureOptions,
  { captured, skipped, rejected }: CaptureTally,
): void {
  const prefix = options.dryRun ? '[dry-run] ' : '';
  const globalPrefix = options.global ? '[global] ' : '';
  console.log(
    `\n${prefix}${globalPrefix}Captured ${captured} items (${skipped} skipped as duplicates` +
      (rejected > 0 ? `, ${rejected} rejected` : '') +
      ')',
  );
}

/** A capture's raw texts, the person's first: user turns before `firstFollowUp` are the request,
 * the rest answer the agent. `followUps` holds those later turns whole, for the model. */
interface CaptureTexts {
  readonly texts: string[];
  readonly userTexts: number;
  readonly firstFollowUp?: number;
  readonly followUps: string[];
  /** Every turn of the session or slice, for the messages the person typed. */
  readonly turns: readonly SessionTurn[];
  /** The transcript capture read, when it read one itself. */
  readonly transcriptPath?: string;
}

/** The raw texts for the chosen source, one per session turn, the person's turns first; null after printing why a
 *  last-session capture has nothing.
 *  Only a session says who spoke, so a piped or file capture counts no user texts. */
function readCaptureTexts(options: CaptureOptions): CaptureTexts | null {
  switch (options.source) {
    case 'stdin': {
      try {
        return { texts: [fs.readFileSync(0, 'utf8')], userTexts: 0, followUps: [], turns: [] };
      } catch (err) {
        log.warn(`reading stdin failed: ${errorMessage(err)}`, errorFields(err));
        console.error('No input on stdin. Pipe text in or use --file <path>.');
        process.exitCode = 1;
        return null;
      }
    }
    case 'file': {
      if (!options.filePath) {
        console.error('Missing file path. Usage: hippo capture --file <path>');
        process.exitCode = 1;
        return null;
      }
      if (!fs.existsSync(options.filePath)) {
        console.error(`File not found: ${options.filePath}`);
        process.exitCode = 1;
        return null;
      }
      return {
        texts: [readTextFile(options.filePath)],
        userTexts: 0,
        followUps: [],
        turns: [],
      };
    }
    case 'last-session':
      return readSessionTexts(options);
  }
}

function readSessionTexts(options: CaptureOptions): CaptureTexts | null {
  let turns = options.sessionTurns;
  let transcriptPath: string | undefined;
  if (!turns) {
    const resolved = resolveLastSessionTranscript(options.transcriptPath, options.stdinText, {
      mayScan: !options.stdinTimedOut,
    });
    if (!resolved) {
      console.log('No transcript found. Pass --transcript <path> or run from a SessionEnd hook.');
      return null;
    }
    turns = collectSessionTurns(fs.readFileSync(resolved, 'utf8'), undefined, {
      scriptedIsHuman: options.scriptedIsHuman,
    });
    transcriptPath = resolved;
  }
  const { users, assistants } = sessionTail(turns);
  if (users.length === 0 && assistants.length === 0) {
    console.log('Transcript had no user/assistant messages to summarise.');
    return null;
  }
  // The first user turn is the request; a tail that cut it off, or a later slice, holds only replies.
  const userTurns = turns.filter((t) => t.role === 'user').map((t) => t.text);
  const opener = options.fromStart !== false && users.length === userTurns.length ? 1 : 0;
  return {
    texts: [...users, ...assistants],
    userTexts: users.length,
    firstFollowUp: opener,
    followUps: userTurns.slice(opener),
    turns,
    transcriptPath,
  };
}

export interface CaptureTally {
  captured: number;
  skipped: number;
  rejected: number;
}

interface CaptureDone extends CaptureTally {
  /** The rows the write stored. */
  readonly saved: readonly MemoryEntry[];
}

/** What a capture's rows carry. The CLI passes no tenant for the global store, so `global` never
 * reaches the writes. */
export interface CaptureWriteOptions {
  readonly tenantId: string | undefined;
  readonly originProject: ProjectRef | undefined;
  readonly sessionId?: string;
  /** The audit actor; the CLI's own writes leave it out and audit as `cli`. */
  readonly actor?: string;
  /** No stats and no embedding, since embedding runs a model in a server process. */
  readonly lean: boolean;
  /** The rows the dedup read; the store's write reads them again before it writes. */
  readonly dedup: CaptureDedup;
  /** When the chat began, for an item with no time of its own. */
  readonly chatStartedAt?: string;
  /** The restricted scope each row is saved in; absent or null saves it open. */
  readonly scope?: string | null;
  /** The instant each captured memory is stamped with. */
  readonly now: Date;
}

/** A folder's store with the config its root loaded for this capture, and where its rows'
 * vectors go. */
export interface ConfiguredStore {
  readonly store: Pick<StoreGroups, 'captures'>;
  readonly config: HippoConfig;
  readonly embed: (entry: MemoryEntry) => void;
}

/** The entries to write, and per item the entry whose outcome it takes, or -1 for a text the
 * store already holds. */
interface CapturePlan {
  readonly entries: MemoryEntry[];
  /** Per entry, the person's turns after the one that said it. */
  readonly turns: (number | undefined)[];
  readonly saidAt: (string | undefined)[];
  readonly keys: string[];
  readonly slots: number[];
}

const saidLater = (item: ExtractedItem, previous: ExtractedItem): boolean =>
  item.saidAt !== undefined &&
  (previous.saidAt === undefined || Date.parse(item.saidAt) > Date.parse(previous.saidAt));

/** Building can throw, so build only the latest occurrence of each new text. */
function planCapture(
  extracted: readonly ExtractedItem[],
  isHeld: (item: ExtractedItem, key: string) => boolean,
  build: (item: ExtractedItem) => MemoryEntry,
): CapturePlan {
  const chosen: ExtractedItem[] = [];
  const slots: number[] = [];
  const firstSlot = new Map<string, number>();
  for (const item of extracted) {
    const key = laneKey(item);
    let slot = isHeld(item, key) ? -1 : firstSlot.get(key);
    if (slot === undefined) {
      slot = chosen.push(item) - 1;
      firstSlot.set(key, slot);
    } else if (slot >= 0 && saidLater(item, chosen[slot])) {
      chosen[slot] = item;
    }
    slots.push(slot);
  }
  return {
    entries: chosen.map(build),
    turns: chosen.map((item) => item.turnsFromEnd),
    saidAt: chosen.map((item) => item.saidAt),
    keys: [...firstSlot.keys()],
    slots,
  };
}

/** Whether a held text stops `item`: any copy stops a note, only a `ruleKeys` copy a stated rule. */
function heldCheck(
  keys: ReadonlySet<string>,
  ruleKeys: ReadonlySet<string>,
): (item: ExtractedItem, key: string) => boolean {
  return (item, key) => (isStatedRule(item) ? ruleKeys : keys).has(key);
}

/** Writes each new text once; a repeat of a captured text in the same batch counts as skipped,
 * as a held one does. */
export async function captureExtractedItems(
  { store, config, embed }: ConfiguredStore,
  options: CaptureWriteOptions,
  extracted: readonly ExtractedItem[],
  keys: Set<string>,
  ruleKeys: ReadonlySet<string> = keys,
): Promise<CaptureDone> {
  const plan = planCapture(extracted, heldCheck(keys, ruleKeys), (item) =>
    captureEntry(item, options, config.defaultHalfLifeDays),
  );
  const { actor, lean, dedup, chatStartedAt } = options;
  const { turns: turnsFromEnd, saidAt } = plan;
  const order = { turnsFromEnd, saidAt, chatStartedAt };
  const entries = await withAllowedNeighbours(store.captures, plan.entries, { dedup, ...order });
  const outcomes = await store.captures.write(entries, { actor, lean, dedup, ...order });
  const tally: CaptureTally = { captured: 0, skipped: 0, rejected: 0 };
  const counted = new Set<number>();
  for (const slot of plan.slots) {
    const outcome: CapturedOutcome = slot === -1 ? 'skipped' : outcomes[slot];
    tally[counted.has(slot) && outcome === 'captured' ? 'skipped' : outcome]++;
    counted.add(slot);
  }
  outcomes.forEach((outcome, i) => {
    if (outcome !== 'captured') return;
    keys.add(plan.keys[i]);
    if (!options.lean) embed(entries[i]);
  });
  return { ...tally, saved: entries.filter((_, i) => outcomes[i] === 'captured') };
}

interface PreviewStore {
  readonly store: Pick<StoreGroups, 'captures' | 'rejections'>;
  readonly config: Pick<HippoConfig, 'defaultHalfLifeDays'>;
}

/** A dry run asks the store the same rejected-value question the write's gate does, so a
 * tombstoned item previews as rejected rather than captured. */
async function previewCapture(
  { store: { captures, rejections }, config }: PreviewStore,
  options: CaptureWriteOptions,
  extracted: readonly ExtractedItem[],
  keys: ReadonlySet<string>,
  ruleKeys: ReadonlySet<string>,
): Promise<CaptureTally> {
  const tally: CaptureTally = { captured: 0, skipped: 0, rejected: 0 };
  const plan = planCapture(extracted, heldCheck(keys, ruleKeys), (item) =>
    captureEntry(item, options, config.defaultHalfLifeDays),
  );
  const refused = await rejections.refusedAmong(
    plan.entries.map(({ tenantId, id: entryId, content }) => ({ tenantId, entryId, content })),
  );
  const question =
    plan.entries.length &&
    captureQuestion(plan.entries, {
      dedup: options.dedup,
      saidAt: plan.saidAt,
      chatStartedAt: options.chatStartedAt,
    });
  const forgotten = question
    ? ((await rejections.forgottenAmong?.(question.tenantId, question.checks())) ?? [])
    : [];
  const { dedup, chatStartedAt } = options;
  const { entries, saidAt } = plan;
  const allowed = await withAllowedNeighbours(captures, entries, { dedup, saidAt, chatStartedAt });
  extracted.forEach((item, i) => {
    const slot = plan.slots[i];
    const start = truncateCodePointSafe(item.content, 80);
    if (slot === -1) {
      tally.skipped++;
      console.log(`  [skip] (${item.category}) ${start}`);
    } else if (refused[slot] || forgotten[slot]) {
      const cause = refused[slot] ? 'a rejected value' : 'a deleted note';
      console.log(`  [reject] (${item.category}) ${start} - matches ${cause}`);
      tally.rejected++;
    } else {
      console.log(`  [capture] (${item.category}) ${item.content}`);
      const { leadIn } = allowed[slot];
      if (leadIn) console.log(`    ${leadIn}`);
      tally.captured++;
    }
  });
  return tally;
}

function captureEntry(
  item: ExtractedItem,
  options: CaptureWriteOptions,
  baseHalfLifeDays: number,
): MemoryEntry {
  if (isUserMessage(item)) return userMessageEntry(item, options, baseHalfLifeDays);
  // SHORTCUT: every stated rule with a home project pins; cap or age these pins if pins outgrow the hook budget.
  const stated = isStatedRule(item);
  const pinned = stated && options.dedup.noRuleHome !== true;
  const said = stated ? Date.parse(item.saidAt ?? '') : Number.NaN;
  const created = createMemory(
    item.content,
    {
      layer: Layer.Episodic,
      tags: pinned ? [...item.tags, USER_RULE_TAG] : item.tags,
      source: 'capture',
      validFrom: said <= options.now.getTime() ? new Date(said).toISOString() : undefined,
      confidence: 'observed',
      pinned,
      tenantId: options.tenantId,
      scope: options.scope,
      sourceSessionId: options.sessionId,
      artifactRef: item.artifactRef,
      leadIn: neighbourText(item.content, item.beside),
      baseHalfLifeDays,
    },
    options.now,
  );
  if (options.originProject === undefined) return created;
  return { ...created, originProject: projectId(options.originProject) };
}

/** A message the person typed is raw transcript, so it is stored as written (MEMORY_ENVELOPE.md)
 * with its owner and source. */
function userMessageEntry(
  item: ExtractedItem,
  options: CaptureWriteOptions,
  baseHalfLifeDays: number,
): MemoryEntry {
  const created = createMemory(
    item.content,
    {
      kind: 'raw',
      layer: Layer.Episodic,
      tags: [USER_MESSAGE_TAG],
      source: USER_MESSAGE_TAG,
      confidence: 'observed',
      owner: options.actor === undefined ? LOCAL_MESSAGE_OWNER : `user:${options.actor}`,
      artifactRef: item.artifactRef,
      tenantId: options.tenantId,
      scope: options.scope,
      sourceSessionId: options.sessionId,
      baseHalfLifeDays,
    },
    options.now,
  );
  if (options.originProject === undefined) return created;
  return { ...created, originProject: projectId(options.originProject) };
}
