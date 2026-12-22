// Each conflict kind pairs two memories whose openings say opposite halves; a memory whose opening
// says neither half of any kind never pairs, however much it overlaps.
import { describe, expect, it } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { detectConflicts } from '../../src/domain/consolidate/conflicts.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';

const NOW = new Date('2026-10-01T00:00:00.000Z');
const TOPIC = 'the nightly billing export writes invoices into the warehouse bucket';

async function reasons(a: string, b: string, fields: Partial<MemoryEntry>[] = []): Promise<string[]> {
  const rows = [a, b].map((text, k) => ({
    ...createMemory(text, {}),
    id: `c${k}`,
    created: NOW.toISOString(),
    lastRetrieved: NOW.toISOString(),
    ...fields[k],
  }));
  const found = await detectConflicts(rows, NOW, { strength: PRODUCTION_STRENGTH });
  return found.map((c) => c.reason);
}

describe('conflict kinds', () => {
  it.each([
    ['enabled/disabled', `${TOPIC} is enabled`, `${TOPIC} is disabled`],
    ['true/false', `retries for ${TOPIC} yes`, `retries for ${TOPIC} false.`],
    ['true/false', `${TOPIC} true, said ops`, `${TOPIC} no longer`],
    ['always/never', `${TOPIC} always`, `${TOPIC} never`],
    ['negation polarity', `${TOPIC} works`, `${TOPIC} broken`],
  ])('finds a %s mismatch', async (kind, a, b) => {
    expect(await reasons(a, b)).toEqual([`${kind} mismatch on overlapping statement`]);
  });

  const open = { originProject: 'web' };
  const one = { originProject: '', scope: 'slack:private:C1' };
  const two = { originProject: '', scope: 'slack:private:C2' };

  it.each([
    ['a private row and an open row', one, open, 0],
    ['two rows of one private scope', one, one, 1],
    ['rows of two private scopes', one, two, 0],
    ['two open rows', open, open, 1],
  ])('pairs %s only inside one restricted scope', async (_name, a, b, pairs) => {
    expect(await reasons(`${TOPIC} is enabled`, `${TOPIC} is disabled`, [a, b])).toHaveLength(pairs);
  });

  it('names the first kind when a pair matches two', async () => {
    expect(await reasons(`${TOPIC} enabled and works`, `${TOPIC} disabled and broken`)).toEqual([
      'enabled/disabled mismatch on overlapping statement',
    ]);
  });

  it('never pairs a memory whose opening says neither half of any kind', async () => {
    expect(await reasons(`${TOPIC} daily`, `${TOPIC} broken`)).toEqual([]);
  });
});
