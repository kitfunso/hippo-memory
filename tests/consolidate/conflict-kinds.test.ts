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

  it.each([
    ['both rules say "always" and "never"', `${TOPIC} always and never the disk`, `always ${TOPIC} and never the disk`],
    ['both rules say "must not"', `${TOPIC} must not wait`, `now ${TOPIC} must not wait`],
  ])('leaves two rules that agree alone: %s', async (_name, a, b) => {
    expect(await reasons(a, b)).toEqual([]);
  });

  it.each([
    ['Always use pnpm, never npm', 'Always use npm, never pnpm'],
    ['Never install with pip, always with uv here', 'Always install with pip here, never with uv'],
    ['Builds must use pnpm and must not use npm', 'Builds must use npm and must not use pnpm'],
  ])('finds two rules that each ask for what the other bars: %s', async (a, b) => {
    const found = ['always/never mismatch on overlapping statement'];
    expect(await reasons(a, b)).toEqual(found);
    expect(await reasons(b, a)).toEqual(found);
  });

  it.each([
    ['Always use pnpm, never npm', 'Always use pnpm in CI, never npm or yarn'],
    ['Always use pnpm, never npm', 'Never use npm, always use pnpm'],
    ['Always run release tests, never skip tests', 'Always run release tests in CI, never merge before tests run'],
  ])('leaves two rules that ask for the same thing alone: %s', async (a, b) => {
    expect(await reasons(a, b)).toEqual([]);
    expect(await reasons(b, a)).toEqual([]);
  });

  it.each([
    ['Always use vitest in the web package, never jest', 'Never use vitest in the web package', 1],
    ['Never use uv to install Python packages, pip works', 'Always use uv to install Python packages, never pip', 1],
    [
      'Always disable telemetry on the build agents, never enable it there',
      'Never disable telemetry on the build agents',
      1,
    ],
    ['Enable HTTP keepalive and disable request buffering', 'Disable HTTP keepalive', 1],
    ['Enable HTTP keepalive and disable request buffering', 'Enable HTTP keepalive', 0],
    ['Always use playwright for browser tests, never selenium', 'Always use playwright for browser tests', 0],
    ['Always use pnpm to install packages, never npm or yarn', 'Never use npm to install packages', 0],
    ['Always use zod for request bodies, never joi', 'Never use joi for request bodies, use zod instead', 0],
  ])('holds a one-part rule against the half it is about: %s / %s', async (a, b, pairs) => {
    expect(await reasons(a, b)).toHaveLength(pairs);
    expect(await reasons(b, a)).toHaveLength(pairs);
  });

  it('still finds "must" against "must not"', async () => {
    expect(await reasons(`${TOPIC} must wait`, `${TOPIC} must not wait`)).toEqual([
      'always/never mismatch on overlapping statement',
    ]);
  });

  it('never pairs a memory whose opening says neither half of any kind', async () => {
    expect(await reasons(`${TOPIC} daily`, `${TOPIC} broken`)).toEqual([]);
  });
});
