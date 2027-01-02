// The rule pages that hippo builds by itself, and the way around a build that `hippo rules build`
// shares. It does not import rules.ts, so the worker hands it the typed build.
import * as fs from 'node:fs';
import type { Llm } from '../../base/ports/llm.js';
import { envNoPlanPays } from '../../base/util/env.js';
import { errorFields, errorMessage, log } from '../../base/util/log.js';
import { DAY_MS } from '../../base/util/time.js';
import {
  isBuilt,
  latest,
  linesOf,
  pageAt,
  pageKey,
  switchedOn,
  withFolderPages,
  withPage,
  type RuleBook,
} from '../../domain/rule-page/book.js';
import {
  buildRulePage,
  type Answered,
  type BuildInput,
  type RunInput,
} from '../../domain/rule-page/build.js';
import {
  JOIN_SYSTEM,
  READ_SYSTEM,
  type Message,
  type RulePage,
} from '../../domain/rule-page/page.js';
import { loadConfig } from '../../host/config-file.js';
import { PRIVATE_DIR } from '../../host/private-dir.js';
import { claudeCodeLlm, claudePayer } from '../../infra/claude-code-llm.js';
import { changeBook, hasOldPage, readRuleBook } from '../../infra/rule-page-file.js';
import { releaseUnread, takeUnread, type UnreadChat } from '../capture/session-worker.js';
import { typedHistory, type TypedHistory } from '../capture/typed-history.js';
import { cliInfra } from './api-context.js';
import { noPageReason } from './session-rules.js';

const CALL_LIMIT_MS = 2 * 60_000;
const DAY_CALLS = 300;
// Claude Code deletes a chat after 30 days, so no older time has to be kept.
const KEPT_MS = 30 * DAY_MS;

/** A project to build, with its new messages; none for a join that did not finish. */
export type Due = readonly [key: string, messages: readonly Message[]];

export interface PagesBuild {
  readonly due: readonly Due[];
  /** The build of one project: its page, its messages and its save. */
  readonly input: (due: Due, index: number) => BuildInput | RunInput;
  readonly stopped: (cause: string) => void;
  /** The last write of a typed build, after every project. */
  readonly end?: () => void;
}

/** One build for each project, so no model call holds the words of two. */
export async function buildPages({ due, input, stopped, end }: PagesBuild): Promise<void> {
  for (const [index, project] of due.entries()) {
    const result = await buildRulePage(input(project, index));
    if (result.kind === 'stopped') return stopped(result.cause);
  }
  end?.();
}

/** What differs between `hippo rules build` and the same build in a run. */
export interface TypedBuild {
  /** The book as the build found it. */
  readonly stored: RuleBook;
  readonly say: (line: string) => void;
  readonly model: (system: string) => Llm;
  /** Gives the book as written, or null when it may not be written. */
  readonly write: (next: RuleBook) => RuleBook | null;
  readonly stopped: (cause: string) => void;
}

interface Run {
  readonly root: string;
  readonly tenantId: string;
  readonly typedBuild: (build: TypedBuild) => Promise<{ readonly book: RuleBook }>;
}

const now = (): string => cliInfra().clock().toISOString();

function bookOf(root: string): RuleBook | null {
  const file = readRuleBook(root);
  return file.kind === 'book' ? file.book : null;
}

/** Who would pay for a run now. */
export async function payerNow(root: string): ReturnType<typeof claudePayer> {
  if (envNoPlanPays()) return 'none';
  // claude starts in this folder, which a person with project stores only does not have yet.
  fs.mkdirSync(root, PRIVATE_DIR);
  return claudePayer(root);
}

/** Why the settings let no page be built, or null. */
function settingsRefusal({ root, tenantId }: Pick<Run, 'root' | 'tenantId'>): string | null {
  const shared = noPageReason(tenantId);
  if (shared !== null) return shared;
  const { capture, pinnedInject } = loadConfig(root);
  if (!capture.userMessages) return 'capture.userMessages is false';
  if (!pinnedInject.enabled) return 'pinnedInject.enabled is false';
  return null;
}

const NEXT_START = { plan: 'told-next', login: 'ask-next', none: 'no-plan' } as const;

/** At a chat's end, until hippo has decided: who pays sets what the next chat start does. */
export async function firstLook(
  root: string,
  tenantId: string,
  was: 'no-plan' | undefined,
): Promise<void> {
  if (settingsRefusal({ root, tenantId }) !== null) return;
  const next = NEXT_START[await payerNow(root)];
  if (next === was) return;
  changeBook(root, (book) => (book.auto === was ? { ...book, auto: next } : null));
}

/** Why no call may go out now, or null; `count` 1 books the call in the same write. */
async function callRefusal(run: Run, since: string, count: 0 | 1): Promise<string | null> {
  const set = settingsRefusal(run);
  if (set !== null) return set;
  const payer = await payerNow(run.root);
  const day = now().slice(0, 10);
  // Stays when the lock is held, and then a typed build works now.
  let why: string | null = 'a build runs now';
  changeBook(run.root, (book) => {
    const on = switchedOn(book.auto);
    if (on?.since !== since) {
      why = 'automatic was turned off';
      return null;
    }
    const n = on.calls?.day === day ? on.calls.n : 0;
    const paid = payer === 'plan' || (payer === 'login' && on.anyLogin === true);
    why = !paid ? 'no Claude plan pays' : n >= DAY_CALLS ? 'the calls of one day are used' : null;
    return why === null ? { ...book, auto: { ...on, calls: { day, n: n + count } } } : null;
  });
  return why;
}

function noteStop({ root }: Run, why: string): void {
  log.debug(`rules: the run stopped: ${why}`);
  changeBook(root, (book) => {
    const on = switchedOn(book.auto);
    return on ? { ...book, auto: { ...on, stopped: { at: now(), why } } } : null;
  });
}

/** Starts a run: moves `since` up to 30 days ago, drops the older read times and the last stop.
 * null when it was not saved. */
function rolled({ root }: Run, was: string): string | null {
  const floor = new Date(cliInfra().clock().getTime() - KEPT_MS).toISOString();
  const since = latest([was, floor]) ?? floor;
  const saved = changeBook(root, (book) => {
    const on = switchedOn(book.auto);
    if (on?.since !== was) return null;
    const { stopped: _before, ...kept } = on;
    const read = on.read?.filter((at) => Date.parse(at) > Date.parse(since));
    return { ...book, auto: { ...kept, since, ...(read && { read }) } };
  });
  return saved ? since : null;
}

interface Target {
  readonly since: string;
  readonly key: string;
  readonly merged: (book: RuleBook) => RuleBook;
}

/** The answer on the page that is on disk now, and its messages as read, in one write. */
function saveAnswer(root: string, { since, key, merged }: Target, answered: Answered) {
  let page: RulePage | null = null;
  changeBook(root, (book) => {
    const on = switchedOn(book.auto);
    if (on?.since !== since) return null;
    const had = new Set(on.read?.map((at) => Date.parse(at)));
    if (answered.read.some((at) => had.has(Date.parse(at)))) return null;
    const from = merged(book);
    const next = answered.again(pageAt(from, key) ?? null);
    if (next === null) return null;
    // A page with nothing on it would show as a build that did not finish.
    const empty = next.page === null && next.dropped.length === 0;
    const saved = empty ? from : withPage(from, key, next);
    page = pageAt(saved, key) ?? next;
    return { ...saved, auto: { ...on, read: [...(on.read ?? []), ...answered.read] } };
  });
  return page;
}

interface Guarded {
  readonly system: string;
  readonly timeoutMs?: number;
  /** True after a write was refused, so no further call is paid for. */
  readonly lost?: () => boolean;
}

/** The model of a run, which asks before each call whether it may go out. */
function guardedModel(run: Run, since: string, { system, timeoutMs, lost }: Guarded): Llm {
  // The settings that the question who pays sees.
  const llm = claudeCodeLlm({ system, cwd: run.root, settings: 'project', timeoutMs });
  return {
    send: async (request) => {
      const why = lost?.() ? 'the pages changed meanwhile' : await callRefusal(run, since, 1);
      if (why === null) return llm.send(request);
      return { ok: false, failure: { kind: 'config', message: why } };
    },
  };
}

/** One build for each project with an unread message; the projects, or null when it stopped. */
async function buildUnread(run: Run, since: string, history: TypedHistory) {
  const merged = (book: RuleBook): RuleBook => [...history.projects].reduce(withFolderPages, book);
  const read = new Set(switchedOn(bookOf(run.root)?.auto)?.read?.map((at) => Date.parse(at)));
  const unread = history.messages.filter((m) => !read.has(Date.parse(m.at)));
  const keys = [...new Set(unread.map((m) => pageKey(m.project)))];
  const change = guardedModel(run, since, { system: READ_SYSTEM, timeoutMs: CALL_LIMIT_MS });
  let done = true;
  await buildPages({
    due: keys.map((key): Due => [key, unread.filter((m) => pageKey(m.project) === key)]),
    input: ([key, messages]) => {
      const book = bookOf(run.root);
      return {
        page: (book && pageAt(merged(book), key)) ?? null,
        messages,
        change,
        save: (_page, answered) =>
          answered ? saveAnswer(run.root, { since, key, merged }, answered) : null,
        say: (line) => log.debug(`rules: ${line}`),
        now: now(),
      };
    },
    stopped: (cause) => {
      done = false;
      noteStop(run, cause);
    },
  });
  return done ? keys : null;
}

interface Mark {
  readonly since: string;
  readonly key: string;
  readonly isDue: (page: RulePage, day: string) => boolean;
}

/** Writes today on a page that is due for a join, before any call; that page, else null. */
function markJoin(root: string, { since, key, isDue }: Mark): RulePage | null {
  const day = now().slice(0, 10);
  let sent: RulePage | null = null;
  const marked = changeBook(root, (book) => {
    const page = pageAt(book, key);
    if (switchedOn(book.auto)?.since !== since || !page || !isDue(page, day)) return null;
    sent = { ...page, joinTry: { nextId: page.nextId, day } };
    return { ...book, pages: { ...book.pages, [key]: sent } };
  });
  return marked ? sent : null;
}

/** Joins the lines of a full page, so that no rule falls off the session start. */
async function joinFull(run: Run, since: string, key: string): Promise<void> {
  // Lazy, so `hippo rules` does not load it.
  const { isFull, joinDue, notesToJoin } = await import('../../domain/rule-page/full-page.js');
  const isDue = (page: RulePage, day: string) => isFull(linesOf([page])) && joinDue(page, day);
  const sent = markJoin(run.root, { since, key, isDue });
  if (sent === null) return;
  const same = (book: RuleBook | null): boolean =>
    JSON.stringify(book && pageAt(book, key)) === JSON.stringify(sent);
  const lost = (): boolean => !same(bookOf(run.root));
  const save = (made: RulePage): RulePage | null => {
    let saved: RulePage | null = null;
    changeBook(run.root, (book) => {
      if (switchedOn(book.auto)?.since !== since || !same(book)) return null;
      // `joinedTo` stays: a typed build that stopped can have notes that wait for their join.
      const page = { ...made.page!, joinedTo: sent.page!.joinedTo };
      const next = withPage(book, key, { ...sent, page, joinTry: { nextId: sent.nextId } });
      saved = pageAt(next, key)!;
      return next;
    });
    return saved;
  };
  await buildPages({
    due: [[key, []]],
    input: ([, messages]) => ({
      // With no page the builder joins these notes, also when it has nothing new to read.
      page: { ...sent, notes: notesToJoin(sent), page: null },
      messages,
      read: guardedModel(run, since, { system: READ_SYSTEM, lost }),
      join: guardedModel(run, since, { system: JOIN_SYSTEM, lost }),
      whole: true,
      save,
      say: (line) => log.debug(`rules: ${line}`),
      now: now(),
    }),
    stopped: (cause) => noteStop(run, lost() ? 'the pages changed meanwhile' : cause),
  });
}

const pagesOf = (book: RuleBook): string => JSON.stringify([book.pages, book.readTo]);

/** The first build after an update is the typed one, once a day until it ends; false when it stopped. */
async function firstBuild(run: Run, since: string): Promise<boolean> {
  const stored = bookOf(run.root);
  if (!stored || isBuilt(stored) || !hasOldPage(run.root)) return true;
  // The guard has just written today's count, so 0 means no call today.
  if (switchedOn(stored.auto)?.calls?.n) return true;
  let wrote = pagesOf(stored);
  let lost = false;
  let done = true;
  await run.typedBuild({
    stored,
    say: (line) => log.debug(`rules: ${line}`),
    model: (system) => guardedModel(run, since, { system, lost: () => lost }),
    write: (next) => {
      let saved: RuleBook | null = null;
      changeBook(run.root, (book) => {
        const on = switchedOn(book.auto);
        if (on?.since !== since || pagesOf(book) !== wrote) return null;
        const read = [...new Set([...(on.read ?? []), ...(switchedOn(next.auto)?.read ?? [])])];
        saved = { ...next, auto: { ...on, read } };
        wrote = pagesOf(saved);
        return saved;
      });
      lost ||= saved === null;
      return saved;
    },
    stopped: (cause) => {
      done = false;
      noteStop(run, cause);
    },
  });
  return done;
}

/** Reads the taken chats into the pages; gives back those that stay unread. */
async function readChats(run: Run, chats: readonly UnreadChat[]): Promise<readonly UnreadChat[]> {
  const file = readRuleBook(run.root);
  // A read can fail for a moment while another process renames the file, so the chats keep waiting.
  if (file.kind === 'unreadable') return chats;
  const on = file.kind === 'book' ? switchedOn(file.book.auto) : undefined;
  if (!on) return [];
  // Asked before a chat file is opened.
  const why = await callRefusal(run, on.since, 0);
  if (why !== null) {
    noteStop(run, why);
    return chats;
  }
  const since = rolled(run, on.since);
  if (since === null) return chats;
  if (!(await firstBuild(run, since))) return chats;
  const history = await typedHistory(since, { files: chats.map((chat) => chat.file) });
  const keys = await buildUnread(run, since, history);
  if (keys === null) return chats;
  // The messages are on their pages already, so a failed join gives no chat back.
  try {
    for (const key of keys) await joinFull(run, since, key);
  } catch (error) {
    log.debug(`rules: the join failed: ${errorMessage(error)}`, errorFields(error));
  }
  // A chat file that is gone has nothing left to read.
  const failed = chats.filter((c) => history.unreadFiles.includes(c.file) && fs.existsSync(c.file));
  if (failed.length > 0) log.debug(`rules: ${failed.length} chat files cannot be read`);
  return failed;
}

/** One run over every chat that waits. */
export async function runRules({ root, tenantId, typedBuild }: Run): Promise<void> {
  // So the project folder can be renamed while the run works.
  process.chdir(root);
  const chats = takeUnread();
  if (chats.length === 0) return;
  let unread: readonly UnreadChat[] = chats;
  try {
    unread = await readChats({ root, tenantId, typedBuild }, chats);
  } catch (error) {
    log.debug(`rules: the run failed: ${errorMessage(error)}`, errorFields(error));
  } finally {
    const at = now();
    for (const chat of chats) {
      releaseUnread(chat.id, unread.includes(chat) ? { ...chat, at } : undefined);
    }
  }
}
