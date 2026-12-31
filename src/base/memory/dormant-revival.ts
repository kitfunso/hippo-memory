// How a dormant memory comes back: the api states the scoring as data and the store applies this
// rule inside its write.
import { calculateStrength, type StrengthModel } from './strength.js';
import { createMemory, type MemoryEntry } from './entry.js';
import { keepRestoredNote } from './keep-rules.js';

/** A revived row's scoring: a fresh half-life of `halfLifeDays` days, and its strength under
 * `strength`. */
export interface DormantRevival {
  readonly halfLifeDays: number;
  readonly strength: StrengthModel;
}

/** A dormant row brought back by hand: as if just recalled, and an import set aside with its note
 * is kept again. */
export function reviveDormant(
  dormant: { readonly entry: MemoryEntry; readonly reason: string },
  now: Date,
  revival: DormantRevival,
): MemoryEntry {
  return keepRestoredNote(asRecalled(dormant, now, revival));
}

/** The dormant row as if just recalled at `now`; a row set aside by audit repair comes back
 * `verified`. */
function asRecalled(
  dormant: { readonly entry: MemoryEntry; readonly reason: string },
  now: Date,
  revival: DormantRevival,
): MemoryEntry {
  // createMemory fills fields a snapshot predates; its placeholder only meets the minimum length,
  // so a short row restores.
  const revived: MemoryEntry = {
    ...createMemory('dormant snapshot defaults', { baseHalfLifeDays: revival.halfLifeDays }, now),
    ...dormant.entry,
    lastRetrieved: now.toISOString(),
  };
  if (dormant.reason === 'quality-repair') revived.confidence = 'verified';
  return { ...revived, strength: calculateStrength(revived, now, revival.strength) };
}
