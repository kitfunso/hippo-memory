import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { USER_RULE_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import { sqliteStore } from '../../src/entry/store-kit.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { onDb, start, undoAll } from '../_helpers/store-worker-server.js';
import { heldPosts, heldTimeouts } from '../_helpers/store-call-holds.js';
import { isRecallArgs } from '../_helpers/prompt-hook-server.js';
import { needsHippoDb } from '../_helpers/store-switch.js';
import { initTestStore } from '../_helpers/store-template.js';
import { makeRoot } from '../_helpers/make-root.js';
import { trySymlink } from '../_helpers/symlink.js';
import { waitFor } from '../_helpers/wait-for.js';
import {
  RECALL_HEADING,
  GLOBAL_PIN,
  RECALLED,
  RECALL_ON,
  HELD_RECALL_MS,
  RECALL_READ,
  type World,
  remember,
  pin,
  within,
  mintKey,
  world,
  project,
  foldsNoCase,
  payload,
  turn,
  contextOf,
  refusal,
  ledgerRows,
  statusOf,
  bookHoldout,
} from '../_helpers/context-prompt-route.js';

// Part 3 of 3 of the POST /v1/context/prompt tests: project and linked servers, the holdout and the delivery ledger.
afterEach(undoAll);

describe.skipIf(needsHippoDb('db'))('POST /v1/context/prompt', () => {
  it('a session id another tenant booked into the holdout does not hold this tenant out', async () => {
    const w = await world();
    const cwd = project(w, 'tenants', { pilot: { holdoutRateBp: 10_000 } });
    const root = join(cwd, '.hippo');
    pin(root, 'the acme project pin', { tenantId: 'acme' });
    await bookHoldout(w, cwd, 's-shared');
    writeFileSync(join(root, 'config.json'), JSON.stringify({ pilot: { holdoutRateBp: 1 } }));
    const acme = await mintKey(w.home, true, 'acme');
    const text = await contextOf(await turn(w, payload(cwd, 's-shared'), { 'x-hippo-tenant': 'acme' }, acme));
    expect(text).toContain('the acme project pin');
  });

  it('a server on a project store answers its own folder and refuses another listed folder with 403', async () => {
    const w = await world();
    const own = project(w, 'served');
    const other = project(w, 'not-served');
    const ownRoot = join(own, '.hippo');
    pin(ownRoot, 'the served project pin');
    pin(join(other, '.hippo'), 'the other project pin');
    const served = { ...w, server: await start(ownRoot), hookKey: await mintKey(ownRoot, true) };
    expect(await contextOf(await turn(served, payload(own)))).toContain('the served project pin');
    const refused = await refusal(await turn(served, payload(other, 's-2')));
    expect(refused).toEqual({ status: 403, text: expect.stringContaining('only a server on the global store') });
    expect(refused.text).not.toContain('the other project pin');
  });

  it('a server started through a folder link refuses the link once it points at another store, and books nothing in either', async () => {
    const w = await world();
    const own = project(w, 'served-start');
    const other = project(w, 'served-moved-to');
    const link = join(within(w, 'served-link'), 'linked');
    if (!trySymlink(own, link, 'junction')) return;
    pin(join(own, '.hippo'), 'the served project pin');
    pin(join(other, '.hippo'), 'the other project pin');
    const served = {
      ...w,
      server: await start(join(link, '.hippo')),
      hookKey: await mintKey(join(own, '.hippo'), true),
    };
    expect(await contextOf(await turn(served, payload(own)))).toContain('the served project pin');
    unlinkSync(link);
    expect(trySymlink(other, link, 'junction')).toBe(true);
    const refused = await refusal(await turn(served, payload(link, 's-2')));
    expect(refused.status, refused.text).toBe(403);
    expect(refused.text).not.toContain('the other project pin');
    expect([ledgerRows(join(own, '.hippo'), 's-2'), ledgerRows(join(other, '.hippo'), 's-2')]).toEqual([[], []]);
  });

  it('a global server started through a HIPPO_HOME link answers a folder with no store from that store after the link moves', async () => {
    const home = makeRoot('prompt-hook-linked-home');
    const moved = makeRoot('prompt-hook-moved-home');
    const link = join(makeRoot('prompt-hook-home-link', { init: false }), 'home');
    if (!trySymlink(home, link, 'junction')) return;
    vi.stubEnv('HIPPO_HOME', link);
    pin(home, GLOBAL_PIN);
    pin(moved, 'the moved home pin');
    const base = makeRoot('prompt-hook', { init: false });
    const w: World = { base, home, hookKey: await mintKey(home, true), server: await start(link) };
    unlinkSync(link);
    expect(trySymlink(moved, link, 'junction')).toBe(true);
    const text = await contextOf(await turn(w, payload(within(w, 'no-store'))));
    expect(text).toContain(GLOBAL_PIN);
    expect(text).not.toContain('the moved home pin');
  });

  it('a project server keeps the global pins of the home it started with after the HIPPO_HOME link moves', async () => {
    const w = await world();
    const own = project(w, 'served-home-moves');
    const ownRoot = join(own, '.hippo');
    const moved = makeRoot('prompt-hook-moved-home');
    pin(moved, 'the moved home pin');
    const link = join(within(w, 'home-link'), 'home');
    if (!trySymlink(w.home, link, 'junction')) return;
    vi.stubEnv('HIPPO_HOME', link);
    const served = { ...w, server: await start(ownRoot), hookKey: await mintKey(ownRoot, true) };
    unlinkSync(link);
    expect(trySymlink(moved, link, 'junction')).toBe(true);
    const text = await contextOf(await turn(served, payload(own)));
    expect(text).toContain(GLOBAL_PIN);
    expect(text).not.toContain('the moved home pin');
  });

  it.skipIf(process.platform === 'win32')(
    'a server on a folder named with a backslash refuses the folder whose path reads the same with slashes',
    async () => {
      const w = await world();
      const parent = within(w, 'posix-names');
      const named = join(parent, 'a\\b');
      const nested = join(parent, 'a', 'b');
      for (const dir of [named, nested]) {
        initTestStore(join(dir, '.hippo'));
        registerWorkspace(w.home, dir);
      }
      pin(join(named, '.hippo'), 'the backslash folder pin');
      pin(join(nested, '.hippo'), 'the nested folder pin');
      const served = {
        ...w,
        server: await start(join(named, '.hippo')),
        hookKey: await mintKey(join(named, '.hippo'), true),
      };
      expect(await contextOf(await turn(served, payload(named)))).toContain('the backslash folder pin');
      const refused = await refusal(await turn(served, payload(nested, 's-2')));
      expect(refused.status, refused.text).toBe(403);
      expect(refused.text).not.toContain('the nested folder pin');
    },
  );

  it('a server on a project store refuses the folder whose name differs from its own only in case', async ({
    skip,
  }) => {
    const w = await world();
    const parent = within(w, 'case-names');
    skip(!foldsNoCase(parent), 'this folder folds case in its names');
    const [upper, lower] = [join(parent, 'Repo'), join(parent, 'repo')];
    for (const dir of [upper, lower]) {
      initTestStore(join(dir, '.hippo'));
      registerWorkspace(w.home, dir);
    }
    pin(join(upper, '.hippo'), 'the upper-case folder pin');
    pin(join(lower, '.hippo'), 'the lower-case folder pin');
    const served = {
      ...w,
      server: await start(join(upper, '.hippo')),
      hookKey: await mintKey(join(upper, '.hippo'), true),
    };
    expect(await contextOf(await turn(served, payload(upper)))).toContain('the upper-case folder pin');
    const refused = await refusal(await turn(served, payload(lower, 's-2')));
    expect(refused.status, refused.text).toBe(403);
    expect(refused.text).not.toContain('the upper-case folder pin');
  });

  it('a store with its own key lookup keeps it for the hook key', async () => {
    const w = await world((home) => ({ ...sqliteStore(home), findApiKey: async () => null }));
    const refused = await refusal(await turn(w, payload(within(w, 'custom-auth'))));
    expect(refused.status, refused.text).toBe(401);
  });

  it('a folder that gets its own store after a first turn reads as its own project from then on', async () => {
    const w = await world();
    const folder = within(w, 'late-init');
    const cwd = join(folder, 'src');
    mkdirSync(cwd);
    expect(await statusOf(await turn(w, payload(cwd, 's-1')))).toBe(200);
    const root = join(folder, '.hippo');
    initTestStore(root);
    registerWorkspace(w.home, folder);
    pin(root, 'the late project pin');
    pin(root, 'the late pin from another project', { originProject: 'elsewhere' });
    const text = await contextOf(await turn(w, payload(cwd, 's-2')));
    expect(text).toContain('the late project pin');
    expect(text).not.toContain('the late pin from another project');
  });

  it('a session booked into the holdout stays there after the rate drops, read-only or not, and a new session gets the pins', async () => {
    const w = await world();
    const cwd = project(w, 'held', { pilot: { holdoutRateBp: 10_000 } });
    const root = join(cwd, '.hippo');
    pin(root, 'the held project pin');
    await bookHoldout(w, cwd, 's-held');
    writeFileSync(join(root, 'config.json'), JSON.stringify({ pilot: { holdoutRateBp: 1 } }));
    expect(await statusOf(await turn(w, payload(cwd, 's-held')))).toBe(204);
    expect(await statusOf(await turn(w, payload(cwd, 's-held'), { 'x-hippo-read-only': '1' }))).toBe(204);
    expect(await contextOf(await turn(w, payload(cwd, 's-new')))).toContain('the held project pin');
  });

  it('with the delivery ledger on, a recalled row in the answer is booked as emitted prompt recall', async () => {
    const w = await world();
    const cwd = project(w, 'delivery', { ...RECALL_ON, deliveryLedger: { enabled: true } });
    const root = join(cwd, '.hippo');
    const recalled = createMemory(RECALLED);
    writeEntry(root, recalled);
    expect(await contextOf(await turn(w, payload(cwd)))).toContain(RECALLED);
    const candidates = (): unknown[] =>
      onDb(root, (db) =>
        db
          .prepare(
            `SELECT e.prompt_recall, c.pool, c.outcome FROM delivery_candidates c
             JOIN delivery_events e ON e.id = c.event_id WHERE c.memory_id = ?`,
          )
          .all(recalled.id),
      );
    await waitFor(() => candidates().length > 0, { what: 'the recalled row in the delivery ledger' });
    expect(candidates()).toEqual([{ prompt_recall: 1, pool: 'prompt-recall', outcome: 'emitted' }]);
  });

  it('with the delivery ledger on, a user rule the hook block leaves out is not booked as emitted', async () => {
    const w = await world();
    const cwd = project(w, 'delivery-rule', { deliveryLedger: { enabled: true } });
    const root = join(cwd, '.hippo');
    const ruleFields: Partial<MemoryEntry> = {
      pinned: true,
      source: 'capture',
      confidence: 'observed',
      tags: [USER_RULE_TAG],
      scope: null,
    };
    const rule = { ...createMemory('the user rule the hook block leaves out'), ...ruleFields };
    const kept = { ...createMemory('the delivered project pin'), pinned: true };
    writeEntry(root, rule);
    writeEntry(root, kept);
    const text = await contextOf(await turn(w, payload(cwd)));
    expect(text).toContain('the delivered project pin');
    expect(text).not.toContain('the user rule the hook block leaves out');
    const outcomes = (id: string): unknown[] =>
      onDb(root, (db) => db.prepare('SELECT outcome, reason FROM delivery_candidates WHERE memory_id = ?').all(id));
    await waitFor(() => outcomes(kept.id).length > 0, { what: 'the delivered pin in the delivery ledger' });
    expect(outcomes(kept.id)).toEqual([{ outcome: 'emitted', reason: null }]);
    expect(outcomes(rule.id)).toEqual([{ outcome: 'rejected', reason: 'render-omitted' }]);
  });

  it('a late recall still gives each of four turns at once its pins', async () => {
    const w = await world();
    const cwd = project(w, 'busy-readers', RECALL_ON);
    const root = join(cwd, '.hippo');
    pin(root, 'the busy project pin');
    remember(root, RECALLED);
    expect(await contextOf(await turn(w, payload(cwd, 's-0')))).toContain(RECALL_HEADING);
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', String(HELD_RECALL_MS));
    const budgets = heldTimeouts(HELD_RECALL_MS);
    const reads = heldPosts((job) => job.op === RECALL_READ && isRecallArgs(job.args));
    const answered = Promise.all([1, 2, 3, 4].map(async (n) => contextOf(await turn(w, payload(cwd, `s-${n}`)))));
    try {
      await budgets.fireUntilSettled(answered, 'every turn answered once its recall budget ran out');
    } finally {
      reads.release();
      await Promise.allSettled([answered]);
    }
    for (const text of await answered) {
      expect(text).toContain('the busy project pin');
      expect(text).not.toContain(RECALL_HEADING);
    }
  });
});
