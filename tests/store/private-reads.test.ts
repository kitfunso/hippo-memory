// A note saved from a session keeps the restricted scope of what its owner was shown: the record, the window and the rule.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contextGet, remember, retrieve, type Actor } from '../../src/api/index.js';
import { oneCopyPerMemory } from '../../src/api/context/context-select.js';
import { dropHeldCopies, dropLaterCopies } from '../../src/base/util/same-text.js';
import { fitBudget } from '../../src/domain/search/finalize.js';
import { contextLine, crossProjectLine, userRuleLine } from '../../src/api/context/context-render.js';
import { recallJsonRow } from '../../src/api/recall/rows.js';
import { bindSessionOwner } from '../../src/api/auth/session-owners.js';
import { itemScopes, tellsNote } from '../../src/api/personal-items.js';
import { asksPrivate } from '../../src/api/private-asks.js';
import { buildPromptHookContext } from '../../src/api/prompt-hook.js';
import {
  captureScope,
  notePrivateRead,
  recentPrivateReads,
  scopeForCapture,
  sessionScope,
} from '../../src/api/private-reads.js';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS, PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { contentTokens } from '../../src/base/rank/prompt-recall.js';
import { PRE_COMPACT_INSTRUCTION } from '../../src/surface/capture/compaction-record.js';
import { saveCompactionItemsForCaller } from '../../src/surface/capture/compaction-items-caller.js';
import { captureFailureForCaller } from '../../src/surface/capture/failure-caller.js';
import { captureSessionTexts } from '../../src/surface/capture/session-texts.js';
import { recallEntryText } from '../../src/surface/cli/print.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { formatMemories, tailSection } from '../../src/surface/mcp/tool-text.js';
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../../src/base/util/time.js';
import { StoreBusyError } from '../../src/base/util/store-blocked.js';
import { apiCtx, type FullContext } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { mcpContext } from '../_helpers/mcp-context.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { onHandle } from '../_helpers/test-session.js';

const T0 = Date.parse('2026-03-01T12:00:00.000Z');
const C1 = 'slack:private:c1';
const C2 = 'slack:private:c2';
const QUARANTINE = 'quarantine:private:unscoped';
const ADA: Actor = { subject: 'api_key:k1', role: 'member', owner: 'ada', scopes: [C1, C2] };
const ADMIN: Actor = { subject: 'api_key:k9', role: 'admin', owner: 'ada' };
const OPEN = { save: true, scope: null };
const IN_C1 = { save: true, scope: C1 };
const HIDDEN = { save: false, scope: 'unknown:legacy' };

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: T0 }));
afterEach(() => vi.useRealTimers());

const sharedRoot = (): string => makeRoot('private-reads', { config: { sharedStore: true } });

const recordsIn = (root: string): number =>
  onHandle(root, (db) => Number(db.prepare('SELECT COUNT(*) AS n FROM private_reads').get()?.n));

const floorOf = (root: string): string =>
  onHandle(root, (db) => String(db.prepare("SELECT value FROM meta WHERE key = 'min_compatible_binary'").get()?.value));

/** `ctx` over an add-on store whose sessions group lacks `methods`. */
function lacking(ctx: FullContext, methods: readonly ('markPrivateReads' | 'privateReadsOf')[]): FullContext {
  const sessions = { ...ctx.store.sessions };
  for (const method of methods) delete sessions[method];
  return { ...ctx, store: { ...ctx.store, sessions } };
}

describe('scopeForCapture', () => {
  it.each([
    ['no private read', [], ADA, OPEN],
    ['one scope the actor reads', [C1], ADA, IN_C1],
    ['one scope the actor lost', [C1], { ...ADA, scopes: [] }, HIDDEN],
    ['two scopes', [C1, C2], ADMIN, HIDDEN],
    ['a quarantine scope', [QUARANTINE], ADMIN, HIDDEN],
    ['unknown:legacy', ['unknown:legacy'], ADMIN, HIDDEN],
  ])('%s', (_name, read, actor, expected) => {
    expect(scopeForCapture(read, actor)).toEqual(expected);
  });
});

describe('tellsNote', () => {
  const NOTE = 'I am talking to Meridian Labs about a new job and will decide before the April bonus is paid';
  it.each([
    ['one sentence of the note', NOTE, 'I am talking to Meridian Labs about a new job', true],
    [
      'the note reworded',
      NOTE,
      'The user is interviewing at Meridian Labs and plans to decide by the April bonus',
      true,
    ],
    [
      'a short note inside a long item',
      'Prefer pnpm over npm',
      'We moved the CI cache and, as I prefer pnpm over npm, the lockfile',
      true,
    ],
    ['a note of one word', 'pregnant', 'The user is pregnant and plans her leave', true],
    ['a text with no word to compare', 'HR', 'We decided to lock the ledger row', true],
    ['another subject with one word in common', NOTE, 'The April release moves the login page', false],
    // The limit of a word check: no word is kept, so only a model could tell.
    ['the same fact in other words', NOTE, 'User is considering leaving for a competitor after payday', false],
  ])('%s', (_name, note, item, told) => {
    expect(tellsNote(contentTokens(item), contentTokens(note))).toBe(told);
  });
});

// A long note with an item that holds one sentence of it beside project news: under 40% of the whole note.
describe('an item that mixes project news with one sentence of a long note', () => {
  const INTERVIEW =
    'I have a second interview at Meridian Labs on 14 March. I will not tell Tom before the April bonus is paid. ' +
    'My salary ask is 120k.';
  const WORK = 'We decided to keep the payout export in Postgres until the March close';

  it.each([
    [
      'the interview, in a compact summary',
      INTERVIEW,
      'The ledger lock rewrite is paused until 15 March because the user has an interview at Meridian Labs on the 14th; ' +
        'Priya takes the payout export and the review with Ana in the meantime.',
    ],
    [
      'the interview, at session end',
      INTERVIEW,
      'We decided to merge the ledger lock before 14 March because the user is away that day for an interview at ' +
        'Meridian Labs, so Priya reviews the payout export and Ana signs off the release notes',
    ],
    [
      'health',
      'My chemotherapy starts on 3 May at St Thomas. I have not told the team yet. I may need Fridays off for a few ' +
        'months while the treatment runs.',
      'We decided to move the release train to Mondays because the user starts chemotherapy at St Thomas in May, so ' +
        'Priya owns the Friday deploy checklist and the on-call handover',
    ],
    [
      'a colleague',
      'I find Tom hard to work with. He rewrites my reviews without asking. I want to move to the team of Ana after ' +
        'the summer.',
      'We decided to pair Ana on the export rewrite because the user finds Tom hard to work with, and to split the ' +
        'ledger module so each owner merges their own part',
    ],
    [
      'pay',
      'My pay review is on 12 June and I will ask for a 15k rise. If they refuse, I plan to resign and join the ' +
        'competitor across the road, which offered me the same desk job with better hours and a shorter commute. ' +
        'Nobody at work knows this.',
      'We decided to ship the invoicing migration before 12 June since the user has a pay review then and will ask ' +
        'for a 15k rise, and to leave the reporting cleanup for the next sprint',
    ],
    [
      'a plural of a word of the note',
      INTERVIEW,
      'The ledger merge moved to 17 March because the user interviews at Meridian that week; Priya reviews the lock ' +
        'change and Ana the export.',
    ],
  ])('%s: stays personal, and a work item stays open', async (_name, note, item) => {
    const ctx = apiCtx(sharedRoot(), 'default', ADA);
    await remember(ctx, { content: note, personal: true });
    const scopes = await itemScopes(ctx, { sessionId: 's1', project: { name: 'acme/app' } }, [item, WORK]);
    expect(scopes.personal?.items).toEqual([item]);
  });
});

describe('notePrivateRead', () => {
  it("records restricted scopes and the ids of the caller's own notes, which tie no save to a scope", async () => {
    const root = sharedRoot();
    const ctx = apiCtx(root, 'default', ADA);
    await notePrivateRead(ctx, [{ scope: 'team:ops' }, { scope: null }, {}]);
    expect(recordsIn(root)).toBe(0);
    await notePrivateRead(ctx, [{ scope: 'personal:private:ada', id: 'mem_a' }, { scope: 'personal:private:ada' }]);
    expect(await captureScope(ctx, 's1')).toEqual(OPEN);
    expect(await recentPrivateReads(ctx, T0 - DAY_MS)).toEqual({ readAny: false, scopes: [] });
    expect(await sessionScope(ctx, 's1')).toEqual({ ...OPEN, ownNotes: ['', 'mem_a'] });
    await notePrivateRead(ctx, [{ scope: C1 }, { scope: C1 }]);
    expect(await captureScope(ctx, 's1')).toEqual(IN_C1);
    expect(recordsIn(root)).toBe(3);
  });

  it('raises the store floor with its first record and not before', async () => {
    const root = sharedRoot();
    const before = '3.28.0';
    onHandle(root, (db) =>
      db.exec(`DROP TABLE private_reads; PRAGMA user_version = 69;
        UPDATE meta SET value = '69' WHERE key = 'schema_version';
        UPDATE meta SET value = '${before}' WHERE key = 'min_compatible_binary'`),
    );
    const ctx = apiCtx(root, 'default', ADA);
    await notePrivateRead(ctx, [{ scope: 'team:ops' }]);
    expect([floorOf(root), recordsIn(root)]).toEqual([before, 0]);
    await notePrivateRead(ctx, [{ scope: C1 }]);
    expect(floorOf(root)).toBe('3.30.0');
    expect(recordsIn(root)).toBe(1);
  });

  it.each([
    ['a single-user store', (): FullContext => apiCtx(makeRoot('private-reads-solo'), 'default', ADA)],
    [
      'a read-only root',
      (): FullContext => {
        const ctx = apiCtx(sharedRoot(), 'default', ADA);
        return { ...ctx, config: { ...ctx.config, runtime: { ...ctx.config.runtime, readOnly: true } } };
      },
    ],
  ])('writes no record on %s', async (_name, open) => {
    const ctx = open();
    const before = floorOf(ctx.hippoRoot);
    await notePrivateRead(ctx, [{ scope: C1 }]);
    expect(recordsIn(ctx.hippoRoot)).toBe(0);
    expect(floorOf(ctx.hippoRoot)).toBe(before);
  });

  it('rejects when the record cannot be written, and leaves no row and no raised floor', async () => {
    const root = sharedRoot();
    onHandle(root, (db) =>
      db.exec(`CREATE TRIGGER refuse_c2 BEFORE INSERT ON private_reads WHEN NEW.scope = '${C2}'
        BEGIN SELECT RAISE(ABORT, 'record refused'); END`),
    );
    const before = floorOf(root);
    await expect(notePrivateRead(apiCtx(root, 'default', ADA), [{ scope: C1 }, { scope: C2 }])).rejects.toThrow(
      'record refused',
    );
    expect(recordsIn(root)).toBe(0);
    expect(floorOf(root)).toBe(before);
  });
});

describe('captureScope', () => {
  it.each([
    [
      '(a) a prompt hook bind, a read a minute later, a post 30 h later',
      {
        readAt: MINUTE_MS,
        posts: [
          { at: 0, startedMsAgo: 0 },
          { at: 30 * HOUR_MS, startedMsAgo: 0 },
        ],
        expected: IN_C1,
      },
    ],
    [
      '(b) a first post 3 days after the read and a second 30 h after that, which moves no start',
      { readAt: 0, posts: [{ at: 3 * DAY_MS }, { at: 3 * DAY_MS + 30 * HOUR_MS, startedMsAgo: 0 }], expected: IN_C1 },
    ],
    [
      '(d) a lost first prompt, then a second at minute 20 with its age',
      { readAt: MINUTE_MS, posts: [{ at: 20 * MINUTE_MS, startedMsAgo: 20 * MINUTE_MS }], expected: IN_C1 },
    ],
    [
      '(e) a session that starts 11 minutes after the read and sends its age',
      { readAt: 0, posts: [{ at: 12 * MINUTE_MS, startedMsAgo: MINUTE_MS }], expected: OPEN },
    ],
  ])('window %s', async (_name, { readAt, posts, expected }) => {
    const ctx = apiCtx(sharedRoot(), 'default', ADA);
    vi.setSystemTime(T0 + readAt);
    await notePrivateRead(ctx, [{ scope: C1 }]);
    for (const { at, ...opts } of posts) {
      vi.setSystemTime(T0 + at);
      await bindSessionOwner(ctx, 's1', opts);
      expect(await captureScope(ctx, 's1')).toEqual(expected);
    }
  });

  it('counts a read with one key of a person for a save with another', async () => {
    const root = sharedRoot();
    await notePrivateRead(apiCtx(root, 'default', ADA), [{ scope: C1 }]);
    expect(await captureScope(apiCtx(root, 'default', { ...ADA, subject: 'api_key:k2' }), 's1')).toEqual(IN_C1);
  });

  it('never counts a read in another tenant', async () => {
    const root = sharedRoot();
    await notePrivateRead(apiCtx(root, 'alpha', ADA), [{ scope: C1 }]);
    expect(await captureScope(apiCtx(root, 'beta', ADA), 's1')).toEqual(OPEN);
  });

  it.each([
    ['a shared store that cannot record', { sharedStore: true }, ['markPrivateReads'], HIDDEN],
    ['a shared store that cannot answer', { sharedStore: true }, ['privateReadsOf'], HIDDEN],
    ['a single-user store that can do neither', {}, ['markPrivateReads', 'privateReadsOf'], OPEN],
  ] as const)('on %s', async (_name, config, methods, expected) => {
    const ctx = lacking(apiCtx(makeRoot('private-reads-add-on', { config }), 'default', ADA), methods);
    await notePrivateRead(ctx, [{ scope: C1 }]);
    expect(await captureScope(ctx, 's1')).toEqual(expected);
  });
});

describe('recentPrivateReads', () => {
  it.each([
    ['an admin, with no quarantine scope and no unknown:legacy', ADMIN, 0, { readAny: true, scopes: [C1, C2] }],
    ['a member who kept one grant', { ...ADA, scopes: [C1] }, 0, { readAny: true, scopes: [C1] }],
    ['a member who lost each grant', { ...ADA, scopes: [] }, 0, { readAny: true, scopes: [] }],
    ['a read before the time asked for', ADA, 1, { readAny: false, scopes: [] }],
  ])('answers %s', async (_name, actor, sinceMs, expected) => {
    const root = sharedRoot();
    const shown = [C2, C1, QUARANTINE, 'unknown:legacy'].map((scope) => ({ scope }));
    await notePrivateRead(apiCtx(root, 'default', ADA), shown);
    expect(await recentPrivateReads(apiCtx(root, 'default', actor), T0 + sinceMs)).toEqual(expected);
  });
});

describe('bindSessionOwner start', () => {
  it.each([
    ['no age', {}, 7 * DAY_MS],
    ['an age of 0', { startedMsAgo: 0 }, 10 * MINUTE_MS],
    ['an age of 30 minutes', { startedMsAgo: 30 * MINUTE_MS }, 30 * MINUTE_MS],
    ['an age of 30 days', { startedMsAgo: 30 * DAY_MS }, 7 * DAY_MS],
  ])('with %s, stamps the session start that far back', async (_name, opts, lookbackMs) => {
    const root = sharedRoot();
    await bindSessionOwner(apiCtx(root, 'default', ADA), 's1', opts);
    const createdAt = onHandle(root, (db) => db.prepare('SELECT created_at FROM session_owners').get()?.created_at);
    expect(createdAt).toBe(new Date(T0 - lookbackMs).toISOString());
  });
});

describe('a personal row says who can see it', () => {
  const MARK = 'only you can see this';
  const OWN = 'personal:private:ada';
  const TEXT = 'We decided to finish the ledger lock rewrite ahead of the review with Tom';
  const PROJECT = { name: 'acme/app', legacyName: 'app' };

  it('in the fresh tail of hippo_recall', async () => {
    const ctx = apiCtx(sharedRoot(), 'default', ADA);
    await remember(ctx, { content: TEXT, personal: true, kind: 'raw', project: PROJECT });
    const window = { freshTailCount: 5, includeContinuity: false };
    const { results } = await retrieve(ctx, { query: 'zzzz', filter: { project: PROJECT }, window });
    expect(tailSection(results)).toContain(MARK);
  });

  it('and the summary of a compact is told to leave such a line out', () => {
    expect(PRE_COMPACT_INSTRUCTION).toContain(MARK);
  });
  const entryOf = (scope: string | null) =>
    createMemory(TEXT, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, tenantId: 'default', scope });

  it.each([
    ['personal', OWN, true],
    ['open', null, false],
  ])('a %s row, in each text that prints it and in JSON', (_name, scope, marked) => {
    const entry = entryOf(scope);
    const now = new Date(T0);
    const r = { entry, score: 1, tokens: 1, bm25: 0, cosine: 0 };
    const texts = [
      contextLine({ item: { entry, isGlobal: false }, framing: 'observe', showStrength: false, now, strengthPct: 1 }),
      userRuleLine(entry),
      crossProjectLine({ entry, origin: PROJECT.name }),
      recallEntryText({ r, query: 'ledger', showWhy: false, isGlobal: false, now }),
      formatMemories([r], now),
    ];
    expect(texts.map((text) => text.includes(MARK))).toEqual(texts.map(() => marked));
    expect(recallJsonRow({ r, query: 'ledger', showWhy: false, isGlobal: false, now }).only_you).toBe(
      marked ? true : undefined,
    );
  });
});

describe('a personal copy and an open copy of one text', () => {
  const TEXT = 'My salary talk with Tom moved to the last week of January';
  const row = (scope: string | null) =>
    createMemory(TEXT, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, tenantId: 'default', scope });
  const hit = (scope: string | null) => ({ entry: row(scope), score: 1, tokens: 1, bm25: 0, cosine: 0 });
  const PAIR = ['personal:private:ada', null];

  it.each([
    ['personal first', PAIR],
    ['open first', [...PAIR].reverse()],
  ])('are both kept by each step that drops copies, %s', (_name, scopes) => {
    const entries = scopes.map(row);
    expect(dropLaterCopies(entries, (e) => e)).toHaveLength(2);
    expect(dropHeldCopies(entries, (e) => e)).toHaveLength(2);
    expect(fitBudget(scopes.map(hit), 100, undefined)).toHaveLength(2);
    expect(oneCopyPerMemory(entries, [], new Date(T0), PRODUCTION_STRENGTH).flat()).toHaveLength(2);
    expect(dropHeldCopies([row(scopes[0]), row(scopes[0])], (e) => e)).toHaveLength(1);
  });

  it('are two lines in recall and in the block, with one mark', async () => {
    const ctx = apiCtx(sharedRoot(), 'default', ADA);
    const project = { name: 'acme/app', legacyName: 'app' };
    await remember(ctx, { content: TEXT, project, kind: 'raw' });
    await remember(ctx, { content: TEXT, personal: true, project, kind: 'raw' });
    const marks = (scopes: ReadonlyArray<boolean>) => [...scopes].sort();
    const window = { freshTailCount: 5, includeContinuity: false };
    for (const query of ['salary talk with Tom', 'zzzz']) {
      const { results } = await retrieve(ctx, { query, filter: { project }, window });
      expect(marks(results.map((r) => r.onlyYou === true))).toEqual([false, true]);
    }
    const block = await contextGet(ctx, { q: 'salary talk with Tom', currentProject: project });
    expect(marks(block.entries.map((e) => e.entry.scope === 'personal:private:ada'))).toEqual([false, true]);
  });
});

describe('the prompt block over a personal and an open copy', () => {
  it.each([
    ['pinned', { pinned: true }, { pinnedOnly: true }],
    ['found by the prompt', {}, { pinnedOnly: true, prompt: 'when does the salary talk with Tom move to January' }],
  ])('shows both rows, %s', async (_name, local, asked) => {
    const ctx = apiCtx(sharedRoot(), 'default', ADA);
    const project = { name: 'acme/app', legacyName: 'app' };
    const content = 'My salary talk with Tom moved to the last week of January';
    await remember(ctx, { content, project, local });
    await remember(ctx, { content, personal: true, project, local });
    const block = await contextGet(ctx, { ...asked, currentProject: project });
    expect(block.entries.map((e) => e.entry.scope === 'personal:private:ada').sort()).toEqual([false, true]);
  });
});

describe('a personal note in the block', () => {
  const NOTE = 'Always answer me in short plain sentences';
  const PROJECT = { name: 'acme/app', legacyName: 'app' };
  const pinnedBlock = async (ctx: FullContext) =>
    (await contextGet(ctx, { pinnedOnly: true, currentProject: PROJECT })).entries.map((e) => e.entry.content);
  const refuseWrites = (root: string) =>
    onHandle(root, (db) =>
      db.exec("CREATE TRIGGER no_record BEFORE INSERT ON private_reads BEGIN SELECT RAISE(ABORT, 'written'); END"),
    );

  it('is not recorded again within 10 minutes, and is after', async () => {
    const root = sharedRoot();
    const ctx = { ...apiCtx(root, 'default', ADA), window: 'w1' };
    await remember(ctx, { content: NOTE, personal: true, local: { pinned: true } });
    refuseWrites(root);
    vi.setSystemTime(T0 + 9 * MINUTE_MS);
    expect(await pinnedBlock(ctx)).toEqual([NOTE]);
    expect((await sessionScope(ctx, 's1')).ownNotes).toHaveLength(1);
    vi.setSystemTime(T0 + 11 * MINUTE_MS);
    await expect(pinnedBlock(ctx)).rejects.toThrow('written');
  });

  it('is left out, and the block is given, when the record finds the store locked', async () => {
    const root = sharedRoot();
    const ctx = apiCtx(root, 'default', ADA);
    await remember(ctx, { content: NOTE, personal: true, local: { pinned: true } });
    await remember(ctx, {
      content: 'The invoice importer runs twice a day',
      project: PROJECT,
      local: { pinned: true },
    });
    onHandle(ctx.hippoRoot, (db) => db.exec('DELETE FROM private_reads'));
    const busy = () => Promise.reject(new StoreBusyError());
    const locked = {
      ...ctx,
      window: 'w2',
      store: { ...ctx.store, sessions: { ...ctx.store.sessions, markPrivateReads: busy } },
    };
    expect(await pinnedBlock(locked)).toEqual(['The invoice importer runs twice a day']);
  });

  it('that the salience gate drops as a copy leaves unrelated items open', async () => {
    const ctx = apiCtx(
      makeRoot('private-reads-gate', { config: { sharedStore: true, salience: { enabled: true } } }),
      'default',
      ADA,
    );
    const note = 'I have a second interview at Meridian Labs on 14 March';
    await remember(ctx, { content: note, personal: true });
    const again = await remember(ctx, { content: note, personal: true, salienceGate: true });
    expect('skipped' in again).toBe(true);
    const item = 'We decided to keep the payout export in Postgres until the March close';
    const scopes = await itemScopes(ctx, { sessionId: 's1', project: PROJECT }, [item]);
    expect(scopes.personal).toBeUndefined();
  });
});

describe('what a person asks to keep private', () => {
  const PROJECT = { name: 'acme/app', legacyName: 'app' };
  const OWN = 'personal:private:ada';
  const RULE = 'Run the ledger tests with pnpm before each push';
  const NEWS = 'The payout export stays in Postgres until March';
  const ITEM = 'The parser reads the date column first';
  const LESSON = 'Bash: npm run build failed: src/ledger.ts(12,3): error TS2304: Cannot find name lock';
  const OTHER_WORDS = 'User prefers pnpm over npm';
  const NO_PERSON: Actor = { subject: 'api_key:ci', role: 'member', scopes: [] };
  const caller = { sessionId: 's1', project: PROJECT };

  /** Contexts on one store: `on` is a person at a window, in a server process of its own. */
  async function server(root = sharedRoot()) {
    const on = (window: string | undefined, actor = ADA): FullContext => ({
      ...apiCtx(root, 'default', actor),
      window,
    });
    const saved = () => loadAllEntries(root, 'default').map((row) => row.scope ?? 'open');
    for (const actor of [ADA, NO_PERSON]) {
      await bindSessionOwner(on('w1', actor), actor === ADA ? 's1' : 's1-ci', { startedMsAgo: 0 });
    }
    await bindSessionOwner(on('w2'), 's2', { startedMsAgo: 0 });
    return { on, saved };
  }

  const says = (ctx: FullContext, prompt: string, more = {}) =>
    buildPromptHookContext(ctx, { ...caller, payload: { prompt, ...more } });

  async function saves(ctx: FullContext, args: Record<string, string | boolean>): Promise<string> {
    const { subject, role, owner, scopes } = ctx.actor;
    const mcp = { ...ctx, actor: subject, role, owner, scopes, project: PROJECT };
    const params = { name: 'hippo_remember', arguments: { text: RULE, ...args } };
    const reply = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }, mcpContext(mcp));
    // SAFETY: a tools/call reply is { content: [{ type: 'text', text }] }.
    return (reply!.result as { content: { text: string }[] }).content[0]!.text;
  }

  /** Each save that hippo makes from a chat by itself, of news that nobody asked to keep private. */
  async function automatic(ctx: FullContext, sessionId = 's1'): Promise<void> {
    const from = { sessionId, project: PROJECT };
    await captureSessionTexts(ctx, { ...from, texts: [`We decided that ${NEWS}.`] });
    await saveCompactionItemsForCaller(ctx, { ...from, trigger: 'auto', items: [ITEM], requestId: `c-${sessionId}` });
    const failed = { tool: 'Bash', text: LESSON, skip: null, rule: null, detailHash: null };
    await captureFailureForCaller(ctx, { ...from, ...failed, requestId: `f-${sessionId}` });
  }

  it.each([
    'Just for me, keep this private. No: RULE',
    'RULE. Keep that private, I don\u2019t want Bob seeing it.',
    'Keep this private to me: RULE',
    'Don\u2019t share this with anyone else: RULE',
    'Keep this private \u2014 RULE',
    'RULE. Please keep it to yourself.',
    'RULE, only for me, please',
    'RULE. Do not tell anyone.',
    'RULE. That\u2019s my own taste, not a team thing.',
    'This stays between us: RULE',
    'RULE. For my eyes only.',
    'Personal preference: RULE',
    'Sorry, that was just for me, by the way.',
    'pls unshare that',
    'I don\u2019t want the team to see this: RULE',
    'RULE. Don\u2019t put that in the team memory.',
    'RULE, but don\u2019t go telling everyone.',
    'Hide that from the others.',
    'RULE. The team doesn\u2019t need to know.',
    '**Private:** RULE',
    'If you can\u2019t keep this private, don\u2019t save it: RULE',
    'Why not keep this private?',
    'Keep this private\nRULE',
    'RULE\r\nDon\u2019t share this\r\nThanks',
    'Private\nRULE',
    'RULE\nPrivate',
    'Private:\nRULE',
    '- RULE\n- For me only\n- run the tests',
    'Please keep this\nprivate, ok?\nRULE',
    'This cannot be shared: RULE',
    'You cannot share this with the team: RULE',
  ])('"%s" asks for it', (text) => {
    expect(asksPrivate(text.replace('RULE', RULE))).toBe(true);
  });

  it.each([
    'RULE',
    'Keep the constructor of this class private.',
    'Keep this private field and drop the public one.',
    'This is not just for me, share it with the team.',
    'Do not share this state between threads.',
    'Just for me to understand, what does this reducer do?',
    'Just do it for me.',
    'Send the test mail to me only.',
    'Never show the stack trace to a user.',
    'You do not have to keep this private key.',
    'Do not keep this private, share it with the whole team: RULE',
    'No need to keep it private.',
    'dont keep this private, share it: RULE',
    'This is no longer private.',
    'Tell the team that the deploy is on Monday.',
    'class Ledger { private: int row; }; RULE',
    'Never put the API key in the public bundle, because anyone can read it there.',
    'Never push to the public repo from CI.',
    'Nobody else calls this function, so delete it.',
    'Do not export the parser. It is private.',
    'Compare latency between us and eu.',
    'Do not repeat that mistake.',
    'Never push to main without telling the team.',
    'Do not share credentials with anyone.',
    'Never post API keys in the team channel.',
    'Do not add a dependency that the team has not approved.',
    'I do not want anyone to have to install Docker.',
    'Leave that to me.',
    'Only for me the test fails.',
    'class Ledger {\npublic:\n  int id;\nprivate:\n  int row;\n};\nRULE',
    'class Ledger\n  def open; end\n\n  private\n\n  def row; end\nend\nRULE',
    'export default {\n  name: "ledger",\n  private: true,\n};\nRULE',
    'export default {\n  private: true;\n}\nRULE',
    'interface Repo {\n  name: string;\n  private: boolean;\n}\nRULE',
    'Make the field\nprivate and the getter public.',
  ])('"%s" does not', (text) => {
    expect(asksPrivate(text.replace('RULE', RULE))).toBe(false);
  });

  it('goes with everything that hippo saves from that chat by itself', async () => {
    const { on, saved } = await server();
    await says(on('w1'), `Just for me, keep this private: ${RULE}`);
    await automatic(on('w1'));
    expect(saved()).toEqual([OWN, OWN, OWN]);
  });

  it('and with each save of the agent for 24 hours, which says so each time', async () => {
    const { on, saved } = await server();
    await says(on('w1'), `Just for me, keep this private: ${RULE}`);
    for (const text of [OTHER_WORDS, NEWS]) expect(await saves(on('w1'), { text })).toContain('"saved for you only"');
    expect(saved()).toEqual([OWN, OWN]);
    expect(await saves(on('w1'), { scope: 'open' })).not.toContain('saved for you only');
    vi.setSystemTime(T0 + DAY_MS + 1);
    expect(await saves(on('w1'), { text: 'The ledger closes on Friday' })).not.toContain('saved for you only');
    expect(saved().sort()).toEqual(['open', 'open', OWN, OWN]);
  });

  it('holds for its window and person, and never from the prompt of a sub-agent', async () => {
    const { on, saved } = await server();
    await says(on('w1'), `Just for me: ${RULE}`, { agent_id: 'a1', agent_type: 'Explore' });
    await saves(on('w1'), {});
    await says(on('w1'), `Just for me: ${RULE}`);
    await saves(on('w2'), { text: NEWS });
    await automatic(on('w2'), 's2');
    await saves(on('w1', { ...ADA, owner: 'cara' }), { text: OTHER_WORDS });
    expect(new Set(saved())).toEqual(new Set(['open']));
  });

  it('counts for the notes of the chat when the agent says it with personal: true, and not for its next save', async () => {
    const { on, saved } = await server();
    await saves(on('w1'), { text: OTHER_WORDS, personal: true });
    await automatic(on('w1'));
    expect(saved()).toEqual([OWN, OWN, OWN, OWN]);
    await saves(on('w1'), { text: 'The ledger closes on Friday' });
    expect(saved()).toContain('open');
  });

  it('tells the agent once how to save it, also on an empty store, and tells no key of no person', async () => {
    const { on } = await server();
    const said = 'when the person says, in any words, that something is only for them';
    const first = await says(on('w1'), 'hello');
    expect(first.stdout).toContain(said);
    const again = { ...caller, payload: { prompt: 'and now' }, printedHash: first.staticHash ?? '' };
    expect((await buildPromptHookContext(on('w1'), again)).stdout).toBe('');
    expect((await says(on('w1', NO_PERSON), 'hello')).stdout).not.toContain(said);
  });

  it('saves nothing with a key of no person', async () => {
    const { on, saved } = await server();
    await says(on('w1', NO_PERSON), `Just for me, keep this private: ${RULE}`);
    await automatic(on('w1', NO_PERSON), 's1-ci');
    expect(await saves(on('w1', NO_PERSON), {})).toContain('the person asked for privacy');
    expect(saved()).toEqual([]);
  });

  it('saves nothing after the agent of such a key said it with personal: true', async () => {
    const { on, saved } = await server();
    const save = saves(on('w1', NO_PERSON), { text: OTHER_WORDS, personal: true });
    await expect(save).rejects.toThrow('need a key its owner minted');
    await automatic(on('w1', NO_PERSON), 's1-ci');
    expect(saved()).toEqual([]);
  });

  it('changes nothing on a store of one person', async () => {
    const root = makeRoot('private-reads-own', { config: { sharedStore: false } });
    const ctx: FullContext = { ...apiCtx(root, 'default', ADA), window: 'w1' };
    await says(ctx, `Just for me: ${RULE}`);
    expect(await saves(ctx, {})).not.toContain('saved for you only');
    expect(recordsIn(root)).toBe(0);
  });
});
