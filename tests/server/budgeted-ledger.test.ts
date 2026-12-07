import { describe, expect, it, vi } from 'vitest';
import type { Ledger } from '../../src/base/ports/store/ledger.js';
import { hashArm } from '../../src/base/session/pilot-arm.js';
import { StoreRuntime } from '../../src/db/store-runtime.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { budgetedLedger } from '../../src/surface/server/budgeted-ledger.js';
import { makeRoot } from '../_helpers/make-root.js';

const HELD = 's-held';

function stalled(ledger: Ledger): Ledger {
  return { ...ledger, pilotArm: () => new Promise(() => undefined), lastSent: () => new Promise(() => undefined) };
}

describe('budgetedLedger pilotArm', () => {
  it('keeps a stored holdout when the writer is late, where the hash would send the session context', async () => {
    const store = sqliteStore(makeRoot('budgeted-arm'));
    try {
      expect(await store.ledger.pilotArm('default', HELD, 10_000, { write: true })).toBe('holdout');
      expect(hashArm(HELD, 1)).toBe('hippo');
      const ledger = budgetedLedger(
        { books: stalled(store.ledger), reads: () => store.ledger },
        new StoreRuntime(),
        false,
      );
      expect(await ledger.pilotArm('default', HELD, 1, { write: true })).toBe('holdout');
    } finally {
      await store.close();
    }
  });

  it('skips context when the stored arm read is late, read-only or not, and books nothing for a quick writer', async () => {
    const store = sqliteStore(makeRoot('budgeted-arm-late'));
    try {
      expect(hashArm('s-new', 1)).toBe('hippo');
      for (const readOnly of [true, false]) {
        const both = { books: stalled(store.ledger), reads: () => stalled(store.ledger) };
        const ledger = budgetedLedger(both, new StoreRuntime(), readOnly);
        expect(await ledger.pilotArm('default', 's-new', 1, { write: !readOnly })).toBe('holdout');
      }
      let booked = 0;
      const quick: Ledger = {
        ...store.ledger,
        pilotArm: (...args) => {
          booked += 1;
          return store.ledger.pilotArm(...args);
        },
      };
      const ledger = budgetedLedger({ books: quick, reads: () => stalled(store.ledger) }, new StoreRuntime(), false);
      expect(await ledger.pilotArm('default', 's-new', 1, { write: true })).toBe('holdout');
      expect(booked).toBe(0);
    } finally {
      await store.close();
    }
  });
});

describe('budgetedLedger lastSent', () => {
  it('reads the last sent block through the readers while the writer is stalled; when they are late lastSent gives null and lastSentInTime no answer, so the hook can read again', async () => {
    const store = sqliteStore(makeRoot('budgeted-last-sent'));
    try {
      const sent = { hash: 'block-1', skipsSince: 2 };
      const answering: Ledger = { ...store.ledger, lastSent: () => Promise.resolve(sent) };
      const quick = budgetedLedger({ books: stalled(store.ledger), reads: () => answering }, new StoreRuntime(), false);
      expect(await quick.lastSent('default', 's-1', 'hook_recall')).toEqual(sent);
      expect(await quick.lastSentInTime('default', 's-1', 'hook_recall')).toEqual(sent);
      const late = budgetedLedger({ books: answering, reads: () => stalled(store.ledger) }, new StoreRuntime(), false);
      expect(await late.lastSent('default', 's-1', 'hook_recall')).toBeNull();
      expect(await late.lastSentInTime('default', 's-1', 'hook_recall')).toBeUndefined();
    } finally {
      await store.close();
    }
  });
});

describe('budgetedLedger read budget', () => {
  it('aborts each read it stops waiting for, so a stalled read frees its reader', async () => {
    const store = sqliteStore(makeRoot('budgeted-abort'));
    try {
      const budgets: AbortSignal[] = [];
      const watched = (budget: AbortSignal): Ledger => {
        budgets.push(budget);
        return stalled(store.ledger);
      };
      const ledger = budgetedLedger({ books: stalled(store.ledger), reads: watched }, new StoreRuntime(), false);
      expect(await ledger.lastSentInTime('default', 's-1', 'hook')).toBeUndefined();
      expect(await ledger.pilotArm('default', 's-1', 1, { write: false })).toBe('holdout');
      expect(budgets).toHaveLength(2);
      for (const budget of budgets) {
        expect(budget.aborted).toBe(true);
        expect(String(budget.reason)).toContain('ran past its 150 ms budget');
      }
    } finally {
      await store.close();
    }
  });

  it('gives no answer for a read that settles past its budget by the clock before the budget timer runs, and aborts it', async () => {
    const store = sqliteStore(makeRoot('budgeted-clock'));
    const realNow = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now');
    try {
      const sent = { hash: 'block-1', skipsSince: 2 };
      const budgets: AbortSignal[] = [];
      let answer = (): void => undefined;
      const reads = (budget: AbortSignal): Ledger => {
        budgets.push(budget);
        return {
          ...store.ledger,
          lastSent: () =>
            new Promise((resolve) => {
              answer = () => resolve(sent);
            }),
        };
      };
      const ledger = budgetedLedger({ books: stalled(store.ledger), reads }, new StoreRuntime(), false);
      const read = ledger.lastSentInTime('default', 's-1', 'hook');
      clock.mockImplementation(() => realNow() + 1_000);
      answer();
      expect(await read).toBeUndefined();
      expect(budgets.map((budget) => [budget.aborted, String(budget.reason)])).toEqual([
        [true, expect.stringContaining('ran past its 150 ms budget')],
      ]);
    } finally {
      clock.mockRestore();
      await store.close();
    }
  });
});
