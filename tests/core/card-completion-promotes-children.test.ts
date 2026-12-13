// Completing a card promotes exactly its backlog children whose parents are all done, in card_deps order, and touches no other child.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Card } from '../../src/base/records/card.js';
import { closeHippoDb, openHippoDb, RequestStores } from '../../src/db/index.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import { cardDetailOf } from '../_helpers/card-detail.js';

const TENANT = 'default';
// SAFETY: node:sqlite has no bundled types; prepare takes SQL text and returns a statement object.
let root: string;
// One handle per test for the seeding and reads, as one CLI command shares it.
let session: RequestStores;
let store: ReturnType<typeof sqliteStore>;

beforeEach(() => {
  root = makeRoot('card-promotion');
  session = new RequestStores();
  store = sqliteStore(root, { session });
});

afterEach(() => {
  session.close();
});

async function toReview(id: string): Promise<void> {
  await store.cards.claim(TENANT, id, 'test-runtime');
  await store.cards.review(TENANT, id);
}

async function finish(id: string): Promise<void> {
  await toReview(id);
  await store.cards.complete(TENANT, id, 'success');
}

async function card(id: string): Promise<Card> {
  const found = (await store.cards.detail(TENANT, id))?.card;
  if (!found) throw new Error(`card ${id} is missing`);
  return found;
}

interface Family {
  readonly parent: string;
  /** Children the completion must promote: each is in backlog and every parent of it is done once `parent` is. */
  readonly promotable: Set<string>;
  readonly others: Card[];
}

/** A parent in review with `children` children: every fourth waits on an open second parent, every fifth already left backlog, the rest are promotable. */
async function seedFamily(children: number): Promise<Family> {
  const parent = (await store.cards.create(TENANT, { title: 'parent' })).id;
  const doneParent = (await store.cards.create(TENANT, { title: 'done parent' })).id;
  const openParent = (await store.cards.create(TENANT, { title: 'open parent' })).id;
  const promotable = new Set<string>();
  const otherIds: string[] = [];
  const ids: string[] = [];
  for (let i = 0; i < children; i++) {
    const second = i % 4 === 3 ? [openParent] : i % 3 === 1 ? [doneParent] : [];
    ids.push((await store.cards.create(TENANT, { title: `child ${i}`, dependsOn: [parent, ...second] })).id);
  }
  await finish(doneParent);
  const db = openHippoDb(root);
  const toReady = db.prepare(
    "UPDATE cards SET status = 'ready', updated_at = ? WHERE id = ? AND tenant_id = ? AND status = 'backlog'",
  );
  try {
    ids.forEach((id, i) => {
      if (i % 5 === 4) toReady.run(new Date().toISOString(), id, TENANT);
      if (i % 4 === 3 || i % 5 === 4) otherIds.push(id);
      else promotable.add(id);
    });
  } finally {
    closeHippoDb(db);
  }
  await toReview(parent);
  return { parent, promotable, others: await Promise.all(otherIds.map(card)) };
}

// Each case writes a family of cards and their dependency rows to a real store, one statement at a time.
describe('completeCard child promotion', () => {
  it('promotes the unblocked backlog children of a parent, in card_deps order', async () => {
    const family = await seedFamily(10);
    const result = await store.cards.complete(TENANT, family.parent, 'success');

    const deps = (await cardDetailOf(root, TENANT, family.parent))?.deps;
    const inDepsOrder = (deps?.children ?? []).filter((id) => family.promotable.has(id));
    expect(result?.promotedChildren).toEqual(inDepsOrder);
    expect(result?.promotedChildren).toHaveLength(family.promotable.size);
    expect(result?.card.status).toBe('done');
    for (const id of family.promotable) {
      expect(await card(id)).toMatchObject({
        status: 'ready',
        leaseUntil: null,
        heartbeatAt: null,
        assigneeRuntime: null,
      });
    }
    expect(await Promise.all(family.others.map((before) => card(before.id)))).toEqual(family.others);
  });

  it('promotes nothing when the parent is shelved', async () => {
    const family = await seedFamily(10);
    const result = await store.cards.complete(TENANT, family.parent, 'failure');
    expect(result?.promotedChildren).toEqual([]);
    const promotable = await Promise.all([...family.promotable].map((id) => card(id)));
    expect(promotable.map((child) => child.status)).toEqual([...family.promotable].map(() => 'backlog'));
  });
});
