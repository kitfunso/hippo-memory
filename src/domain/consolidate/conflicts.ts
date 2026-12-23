import { MemoryEntry, EXTRACTED_TAG, Layer, isUserMessage } from '../../base/memory/entry.js';
import {
  calculateStrength,
  type DecayBasis,
  type StrengthModel,
} from '../../base/memory/strength.js';
import { jaccardMinShared, overlapPartners } from './overlap-index.js';
import { isQuarantineScope } from '../trust/quarantine.js';
import { isPersonalScope, isRestrictedScope } from '../../base/scope/recall-scope.js';
import { CONFLICT_STOPWORDS } from '../../base/util/stopwords.js';
import { jaccardSets, tokenizeMin } from '../../base/util/tokenize.js';
import { DECAY_THRESHOLD } from './decay.js';
import type { DetectedConflict } from '../../base/ports/store/consolidation.js';
import type { ConflictSide, LoserFate } from '../../base/ports/store/conflicts.js';
import { BadRequestError } from '../../base/errors/api-errors.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { EVERY_PROJECT_TAG } from '../trust/instruction-detect.js';

// Gate contradictions on content overlap, not shared tags (`feedback`/`policy` are too coarse). The
// Jaccard threshold on stopword-filtered tokens only applies after a polarity signal, so it filters
// drive-by topic similarity, not semantic drift.
const CONFLICT_OVERLAP_THRESHOLD = 0.5;
// Minimum distinctive shared tokens before we trust an overlap score. Filters out cases where two
// memories share only common English + a project name.
const CONFLICT_MIN_RARE_SHARED = 2;
// Polarity is detected on the first N words only. A stray "not" in the middle of a long memory
// shouldn't flip the whole thing negative.
const POLARITY_WINDOW_WORDS = 40;

/** Reads back the rows for `ids`, a page at a time; an id gone since is skipped. */
type PagesOf = (
  ids: readonly string[],
) => Iterable<readonly MemoryEntry[]> | AsyncIterable<readonly MemoryEntry[]>;

export interface DetectConflictsOptions {
  strength: StrengthModel;
  decayOpts?: DecayBasis;
  // Ids this cycle's decay pass rescued: the survivor filter below is recomputed independently, so
  // without this bypass rescued entries would be silently re-excluded from conflict detection.
  rescuedIds?: Set<string>;
  pagesOf?: PagesOf;
}

/** Pairs of live non-semantic memories that contradict each other, in survivor order. With
 * `pagesOf`, the rows are read back one tenant at a time, as a pair never spans tenants, so only
 * that tenant's profiles are held. */
export async function detectConflicts(
  entries: Iterable<MemoryEntry> | AsyncIterable<MemoryEntry>,
  now: Date,
  options: DetectConflictsOptions,
): Promise<DetectedConflict[]> {
  const { strength, decayOpts = {}, rescuedIds = new Set<string>(), pagesOf } = options;
  const held: MemoryEntry[] = [];
  const byTenant = new Map<string, number[]>();
  const ids: string[] = [];
  for await (const entry of entries) {
    const live =
      entry.layer !== Layer.Semantic &&
      // An unreviewed quarantined row must not taint a visible memory as conflicted.
      !isQuarantineScope(entry.scope ?? null) &&
      // A message is a dated record of what the person said, not a claim kept true.
      !isUserMessage(entry) &&
      (rescuedIds.has(entry.id) ||
        calculateStrength(entry, now, strength, decayOpts) >= DECAY_THRESHOLD);
    if (!live) continue;
    const places = byTenant.get(entry.tenantId);
    if (places) places.push(ids.length);
    else byTenant.set(entry.tenantId, [ids.length]);
    ids.push(entry.id);
    if (!pagesOf) held.push(entry);
  }
  const found: Array<readonly [number, number, DetectedConflict]> = [];
  for (const places of byTenant.values()) {
    const rows = pagesOf
      ? await readPlaces(places, ids, pagesOf)
      : places.map((p) => conflictRow(p, held[p]));
    found.push(...tenantConflicts(rows));
  }
  return found.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , conflict]) => conflict);
}

/** What the pair checks read of one live row, and its place in survivor order. */
interface ConflictRow {
  place: number;
  id: string;
  trace: boolean;
  superseded: boolean;
  /** Extracted facts and session digests restate other rows, so they are never one side of a
   * conflict. */
  restated: boolean;
  scope: MemoryEntry['scope'];
  tenantId: string;
  originProject: MemoryEntry['originProject'];
  profile: ConflictProfile;
}

function conflictRow(place: number, e: MemoryEntry): ConflictRow {
  return {
    place,
    id: e.id,
    trace: e.layer === Layer.Trace,
    superseded: isSuperseded(e),
    restated: e.tags.includes(EXTRACTED_TAG) || e.tags.includes('session-digest'),
    scope: e.scope,
    tenantId: e.tenantId,
    // A row found in each project pairs as a row with no project does, never beside a project's row.
    originProject: e.tags.includes(EVERY_PROJECT_TAG) ? null : e.originProject,
    profile: conflictProfile(e.content),
  };
}

async function readPlaces(
  places: readonly number[],
  ids: readonly string[],
  pagesOf: PagesOf,
): Promise<ConflictRow[]> {
  const placeOf = new Map(places.map((p) => [ids[p], p]));
  const rows: ConflictRow[] = [];
  for await (const page of pagesOf(places.map((p) => ids[p]))) {
    for (const e of page) rows.push(conflictRow(placeOf.get(e.id)!, e));
  }
  return rows;
}

/** One tenant's conflicts, each with the survivor places of its two sides. */
function tenantConflicts(
  rows: readonly ConflictRow[],
): Array<readonly [number, number, DetectedConflict]> {
  // A row that is never one side of a conflict stays out of the pair search, the cost of a sleep.
  const able = rows.filter(
    (r) => !r.superseded && !r.restated && (r.profile.pos | r.profile.neg) !== 0,
  );
  const partnersOf = overlapPartners(
    able.map((r) => r.profile.distinct),
    jaccardMinShared(CONFLICT_OVERLAP_THRESHOLD, CONFLICT_MIN_RARE_SHARED),
  );
  const found: Array<readonly [number, number, DetectedConflict]> = [];
  for (const [i, a] of able.entries()) {
    for (const j of partnersOf(i)) {
      const b = able[j];
      // Traces are variants of each other, not contradictions: two strategies for the same task can
      // both be valid, and conflict detection is for stated-rule disagreement, not strategy
      // diversity.
      if ((a.trace && b.trace) || !recalledTogether(a, b)) continue;
      const reasonAndScore = describeConflict(a.profile, b.profile);
      if (!reasonAndScore) continue;
      found.push([a.place, b.place, { memoryAId: a.id, memoryBId: b.id, ...reasonAndScore }]);
    }
  }
  return found;
}

type RecallFields = Pick<MemoryEntry, 'scope' | 'tenantId' | 'originProject'>;

/** One project's ambient context can show both: same tenant, and the same project or a
 * user-global row beside a project's. */
function recalledTogether(a: RecallFields, b: RecallFields): boolean {
  // A restricted row pairs only inside its own scope; any other pair shows its id to someone else.
  if ((isRestrictedScope(a.scope) || isRestrictedScope(b.scope)) && a.scope !== b.scope) {
    return false;
  }
  if (a.tenantId !== b.tenantId) return false;
  const [x, y] = [a.originProject ?? null, b.originProject ?? null];
  return x === y || (x === '' && y !== null) || (y === '' && x !== null);
}

type ConflictPolarity = 'positive' | 'negative' | 'neutral';

interface ConflictProfile {
  readonly distinct: Set<string>;
  /** Bit k: the opening says kind k's first half (CONFLICT_KINDS, then POLARITY_BIT). */
  readonly pos: number;
  /** Bit k: the opening says kind k's second half. */
  readonly neg: number;
}

function conflictProfile(text: string): ConflictProfile {
  const opening = openingWindow(text);
  // Polarity is measured only in the first POLARITY_WINDOW_WORDS, so a stray negation deep in a
  // prose memory doesn't flip the intent. Pad with spaces so space-delimited patterns match words
  // at the start/end.
  const window = ' ' + opening.toLowerCase() + ' ';
  const polarity = inferConflictPolarity(opening);
  return {
    distinct: distinctiveTokens(text),
    pos: sideBits(window, 'pos') | (polarity === 'positive' ? POLARITY_BIT : 0),
    neg: sideBits(window, 'neg') | (polarity === 'negative' ? POLARITY_BIT : 0),
  };
}

function describeConflict(
  a: ConflictProfile,
  b: ConflictProfile,
): { reason: string; score: number } | null {
  // The cheap opposite-words test runs first; the overlap tests read every token.
  const conflictType = classifyConflictType(a, b);
  if (!conflictType) return null;

  // Require at least N shared distinctive tokens so two short memories sharing only "the project
  // name" don't register.
  let shared = 0;
  for (const t of a.distinct) if (b.distinct.has(t)) shared++;
  if (shared < CONFLICT_MIN_RARE_SHARED) return null;

  // Jaccard on stopword-stripped tokens.
  const overlapScore = jaccardSets(a.distinct, b.distinct);
  if (overlapScore < CONFLICT_OVERLAP_THRESHOLD) return null;

  return {
    reason: conflictType,
    score: overlapScore,
  };
}

function distinctiveTokens(text: string): Set<string> {
  return new Set(tokenizeMin(text, 3).filter((t) => !CONFLICT_STOPWORDS.has(t)));
}

function openingWindow(text: string): string {
  return text.split(/\s+/).slice(0, POLARITY_WINDOW_WORDS).join(' ');
}

// Matched on opening windows only, so " on " and " off " as prepositions deep in long prose don't
// read as enabled/disabled. Whole-word boundaries so " on " alone doesn't match "on/off".
const CONFLICT_KINDS = [
  {
    reason: 'enabled/disabled mismatch on overlapping statement',
    pos: [' enabled ', ' enable '],
    neg: [' disabled ', ' disable '],
  },
  {
    reason: 'true/false mismatch on overlapping statement',
    pos: [' true ', ' true.', ' true,', ' yes '],
    neg: [' false ', ' false.', ' false,', ' no '],
  },
  {
    reason: 'always/never mismatch on overlapping statement',
    pos: [' always ', ' must '],
    neg: [' never ', ' must not '],
  },
] as const;
const POLARITY_BIT = 1 << CONFLICT_KINDS.length;

function sideBits(window: string, half: 'pos' | 'neg'): number {
  let bits = 0;
  CONFLICT_KINDS.forEach((kind, k) => {
    if (containsAny(window, kind[half])) bits |= 1 << k;
  });
  return bits;
}

/** The first kind, in CONFLICT_KINDS order and then polarity, where one side says one half and the
 * other side the other. */
function classifyConflictType(a: ConflictProfile, b: ConflictProfile): string | null {
  const opposed = (a.pos & b.neg) | (a.neg & b.pos);
  if (opposed === 0) return null;
  const kind = CONFLICT_KINDS.find((_, k) => (opposed & (1 << k)) !== 0);
  return kind?.reason ?? 'negation polarity mismatch on overlapping statement';
}

function inferConflictPolarity(text: string): ConflictPolarity {
  const lowered = ` ${text.toLowerCase()} `;
  const negativePatterns = [
    ' not ',
    ' never ',
    ' no ',
    " don't ",
    ' do not ',
    " doesn't ",
    ' does not ',
    " can't ",
    ' cannot ',
    " shouldn't ",
    ' should not ',
    ' disabled ',
    ' disable ',
    ' off ',
    ' false ',
    ' missing ',
    ' broken ',
    ' failed ',
  ];
  const positivePatterns = [
    ' enabled ',
    ' enable ',
    ' works ',
    ' working ',
    ' true ',
    ' available ',
    ' present ',
    ' on ',
    ' always ',
    ' must ',
  ];

  if (containsAny(lowered, negativePatterns)) return 'negative';
  if (containsAny(lowered, positivePatterns)) return 'positive';
  return 'neutral';
}

function containsAny(text: string, needles: readonly string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}

/** A weakened loser keeps this share of its half-life, so it fades faster than the kept side. */
export const WEAKEN_HALF_LIFE_FACTOR = 0.5;
/** A weakened loser's half-life never drops under this, so repeated resolves cannot drive it to
 * zero. */
export const WEAKEN_MIN_HALF_LIFE_DAYS = 1;

/** What the caller asked for the loser: forget deletes it, rejectLoser also tombstones its
 * value. */
export interface LoserChoice {
  readonly forget?: boolean;
  readonly rejectLoser?: boolean;
}

/** The loser's fate, every number in it: a store applies it as given. A rejection is a
 * tenant-wide tombstone, so it may not carry a personal row's value, and its sweep stays within
 * `ownScope`, what the caller may touch. */
export function conflictLoserFate(
  choice: LoserChoice,
  loser: ConflictSide,
  ownScope: string | null,
): LoserFate {
  if (choice.rejectLoser !== true) {
    if (choice.forget === true) return { kind: 'remove' };
    return {
      kind: 'weaken',
      halfLifeFactor: WEAKEN_HALF_LIFE_FACTOR,
      minHalfLifeDays: WEAKEN_MIN_HALF_LIFE_DAYS,
    };
  }
  if (isPersonalScope(loser.scope)) {
    throw new BadRequestError(
      `cannot reject the value of personal memory ${loser.id}: a rejection reaches the whole tenant, ` +
        `so its reason would show to everyone; resolve with forget instead`,
    );
  }
  return { kind: 'reject', ownScope };
}
