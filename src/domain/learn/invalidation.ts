// Invalidation by text: finding the memories a migration, removal or deprecation names, and weakening them.
import { untrustedField, type UntrustedKind } from '../../domain/trust/instruction-detect.js';
import type { StoreWith } from '../../base/ports/store.js';
import { INVALIDATION_STOPWORDS } from '../../base/util/stopwords.js';
import { joinAccents } from '../../base/util/same-text.js';
import { CJK_LETTERS, hasCjk, splitCjkRuns } from '../../base/util/tokenize.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import {
  INVALIDATED_TAG,
  markStale,
  retiredNote,
  type RetiredNote,
} from '../../base/memory/stale-mark.js';
import type { RetiringAct } from '../../base/ports/store.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import { ownScopeTouches } from '../../base/scope/recall-scope.js';
import { vetSecrets } from '../../base/util/secret-detect.js';
import { staysForReview } from '../../base/memory/keep-rules.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import { READ_PAGE_ROWS } from '../../base/util/pages.js';
import { truncateCodePointSafe } from '../../base/util/limits.js';

const HEADLINE_CHARS = 60;
// Every word of the target: one shared word ("user" of "user settings") names nothing.
const MENTION_TOKEN_MATCH_MIN = 1;

export interface InvalidationTarget {
  from: string;
  to: string | null;
  type: 'migration' | 'removal' | 'deprecation';
}

export interface InvalidationResult {
  invalidated: number;
  targets: string[]; // IDs of affected memories
  skippedPinned: string[]; // matched but pinned — never touched
  dryRun: boolean;
  preview: { id: string; headline: string; untrusted?: UntrustedKind }[]; // what was (or would be) hit
}

/** A result with the rows it marked, as they stand now, for what must follow them. */
export interface Invalidated extends InvalidationResult {
  readonly weakened: readonly MemoryEntry[];
}

export interface InvalidationOptions {
  /** Evaluate matches but write nothing. */
  dryRun?: boolean;
  /** Consider ONLY this memory id (no content/tag matching). */
  onlyId?: string;
}

const TRIVIAL_REMOVAL_WORDS = new Set([
  'extra',
  'unused',
  'empty',
  'old',
  'whitespace',
  'spaces',
  'blank',
  'dead',
  'commented',
]);

const SURPLUS = [...TRIVIAL_REMOVAL_WORDS, 'unnecessary', 'redundant', 'stale', 'outdated'].join(
  '|',
);
// Lines nobody keeps a note about, wherever they stood: "unused imports from the auth module".
const SURPLUS_LINES = new RegExp(
  String.raw`^(?:(?:the|some|all)\s+)?(?:${SURPLUS})\b.*?\s` +
    String.raw`(?:code|comments?|notes?|mentions?|calls?|imports?|variables?|checks?|logs?)` +
    String.raw`(?=\s+(?:from|in|on|about|at|around)\b|$)`,
  'i',
);
// Gone in one case only, or from one test: the thing itself stays.
const STAYS_ELSEWHERE =
  /\s(?:when(?:ever)?|if|unless)\s|\s(?:from|in)\s(?:.*\s)?(?:test_\w+\S*|test)$/i;

function isTrivialRemoval(target: string): boolean {
  const words = target.split(/\s+/);
  const trivial = words.some((w) => TRIVIAL_REMOVAL_WORDS.has(w.toLowerCase()));
  if (words.length <= 2 && trivial) return true;
  const [clause] = target.replace(/(?:\s\(#\d+\)|\.)$/, '').split(/[,;]|\sand\s/);
  return SURPLUS_LINES.test(clause) || STAYS_ELSEWHERE.test(clause);
}

interface InvalidationPattern {
  readonly re: RegExp;
  readonly type: InvalidationTarget['type'];
  /** Group 2 names the replacement. */
  readonly hasTo: boolean;
  /** A match this refuses ends the search with no target. */
  readonly refuses?: (from: string) => boolean;
}

// Where a commit names its own act: a clause that opens with the verb, or "by removing". The verb in
// "crash when removing X", "removed rows" or "dropdown" tells of something else.
const OWN_ACT =
  String.raw`(?:^\P{L}*(?=\p{L})|[:;,.)\]\u2013\u2014-]\s+|\b[A-Z]+-\d+\s+|` +
  String.raw`(?<!\badd(?:s|ed|ing)?\s)\band\s+|\bby\s+(?=\w+ing\b))` +
  String.raw`(?:(?:\w+ly|also|now|this|we|(?:begin|start|continu|finish|complet)\w*(?:\s+\w+){0,2}?)\s+)?`;
const REMOVE = String.raw`(?:remov(?:e[sd]?|ing|al(?=\s+of))|drop(?:s|ped|ping)?)`;
const DEPRECATE = String.raw`deprecat(?:e[sd]?|ing|ion(?=\s+of))`;
// "Use A instead of deprecated B" moves away from B.
const AWAY_FROM = String.raw`\b(?:instead\s+of|away\s+from|off|avoid\w*|(?:stop\w*|no\s+longer)\s+us\w+)`;

function ownAct(verbAndObject: string): RegExp {
  return new RegExp(OWN_ACT + verbAndObject, 'iu');
}

// Ordered: the first pattern that matches wins.
const INVALIDATION_PATTERNS: readonly InvalidationPattern[] = [
  {
    re: ownAct(
      String.raw`(?:migrat\w+|switch(?:ed|es|ing)?|convert\w*|transition\w*)\s+(?:from\s+)?(.+?)\s+to\s+(.+)`,
    ),
    type: 'migration',
    hasTo: true,
  },
  {
    re: ownAct(String.raw`(?:mov(?:e|ed|es|ing)|upgrad\w+)\s+from\s+(.+?)\s+to\s+(.+)`),
    type: 'migration',
    hasTo: true,
  },
  { re: ownAct(String.raw`replac\w+\s+(.+?)\s+with\s+(.+)`), type: 'migration', hasTo: true },
  {
    re: new RegExp(
      String.raw`(?:${OWN_ACT}(?:${DEPRECATE}|${REMOVE}(?:\s+\S+){0,2}?\s+deprecated)|` +
        String.raw`${AWAY_FROM}\s+(?:the\s+)?deprecated)\s+(.+)`,
      'iu',
    ),
    type: 'deprecation',
    hasTo: false,
  },
  {
    re: ownAct(String.raw`${REMOVE}\s+(.+)`),
    type: 'removal',
    hasTo: false,
    refuses: isTrivialRemoval,
  },
];

/** Extract what was replaced/removed from a commit message.
 *  Returns null if the commit isn't a breaking/migration change. */
export function extractInvalidationTarget(message: string): InvalidationTarget | null {
  const body = message.replace(/^[a-z]+(\([^)]*\))?:\s*/i, '').trim();
  for (const { re, type, hasTo, refuses } of INVALIDATION_PATTERNS) {
    const match = body.match(re);
    if (!match) continue;
    const from = match[1].trim();
    // "10" or "v2" names no tool.
    if (!/\p{L}{2,}/u.test(from)) return null;
    if (refuses?.(from)) return null;
    return { from, to: hasTo ? match[2].trim() : null, type };
  }
  return null;
}

/** Find memories that reference the invalidated pattern and weaken them (halve half_life_days once,
 * confidence 'stale', add 'invalidated' tag; pinned are skipped). Tag matching is EXACT: the
 * FULL pattern must equal a tag, so a pattern merely containing a common tag word cannot
 * mass-weaken every memory with that tag. The write records `actor` and the reason `target.to`. */
export async function invalidateMatching(
  store: StoreWith<'learning' | 'lessonWrites'>,
  target: InvalidationTarget,
  tenantId: string,
  options?: InvalidationOptions,
  actor = CLI_ACTOR,
): Promise<Invalidated> {
  const write = ({ weakened, before }: Matched): Promise<void> => {
    const act = retiringAct(actor, before, (row) => personsNote(target, row));
    return store.lessonWrites.writeTogether(weakened, act);
  };
  // Only that tenant's memories are weakened; the onlyId read is tenant-scoped, so another tenant's
  // id is invisible.
  if (options?.onlyId !== undefined) {
    const entries = [await store.learning.readEntry(options.onlyId, tenantId)].filter(
      (entry) => entry !== null,
    );
    const found = weakenMatches(entries, target, options);
    await write(found);
    return { ...found.result, weakened: found.weakened };
  }
  const { result, weakened } = await matchPages(store, target, tenantId, options);
  if (weakened.length === 0) return { ...result, weakened };
  // The pages took a while: each match is read again, so one another session forgot stays forgotten.
  const ids = weakened.map((entry) => entry.id);
  const fresh = weakenMatches(await store.entriesByIds(ids, tenantId), target, options);
  // One write for every page, so a failed invalidation weakens none of them.
  await write(fresh);
  const { invalidated, targets } = fresh.result;
  return { ...result, invalidated, targets, weakened: fresh.weakened };
}

/** The match pass over every page of the tenant's rows that may mention the pattern. */
async function matchPages(
  store: StoreWith<'learning'>,
  target: InvalidationTarget,
  tenantId: string,
  options: InvalidationOptions | undefined,
) {
  const tokens = invalidationTokenize(target.from);
  const tag = foldTag(target.from).trim();
  const result: InvalidationResult = {
    invalidated: 0,
    targets: [],
    skippedPinned: [],
    dryRun: options?.dryRun === true,
    preview: [],
  };
  const weakened: MemoryEntry[] = [];
  let after: EntryCursor | undefined;
  do {
    const page = await store.learning.entriesMentioning(tokens, tag, tenantId, {
      limit: READ_PAGE_ROWS,
      after,
    });
    const found = weakenMatches(page.entries, target, options);
    result.invalidated += found.result.invalidated;
    result.targets.push(...found.result.targets);
    result.skippedPinned.push(...found.result.skippedPinned);
    result.preview.push(...found.result.preview);
    weakened.push(...found.weakened);
    after = page.next ?? undefined;
  } while (after);
  return { result, weakened };
}

/** invalidateMatching for a batch of commits: matches against `live`, the caller's list of the
 * tenant's rows, and keeps it current. Each match is read again before it is weakened, so a row
 * another writer changed since the list was read is never written back stale. */
export async function invalidateMatchingAmong(
  store: StoreWith<'lessonWrites'>,
  live: MemoryEntry[],
  target: InvalidationTarget,
  tenantId: string,
  actor = CLI_ACTOR,
): Promise<InvalidationResult> {
  const seen = weakenMatches(live, target, { dryRun: true }).result;
  const ids = [...seen.targets, ...seen.skippedPinned];
  const fresh = new Map(
    (await store.entriesByIds(ids, tenantId)).map((entry) => [entry.id, entry]),
  );
  const { result, weakened, before } = weakenMatches(
    ids.flatMap((id) => fresh.get(id) ?? []),
    target,
  );
  if (weakened.length > 0) {
    // No words of the commit: they can name what a reader of this note may not see.
    const act = retiringAct(actor, before, () => ({ by: 'commit' }));
    await store.lessonWrites.writeTogether(weakened, act);
  }
  const byId = new Map(weakened.map((entry) => [entry.id, entry]));
  for (let i = 0; i < live.length; i++) live[i] = byId.get(live[i].id) ?? live[i];
  return result;
}

/** The marked rows and, in the same order, each as it was read just before. */
interface Matched {
  readonly weakened: readonly MemoryEntry[];
  readonly before: readonly MemoryEntry[];
}

/** What a write of the marked rows records on each. */
function retiringAct(
  actor: string,
  before: readonly MemoryEntry[],
  noteOf: (row: MemoryEntry) => RetiredNote,
): RetiringAct {
  const notes = before.flatMap((row) => {
    const note = retiredNote(row, noteOf(row));
    return note ? [[row.id, note] as const] : [];
  });
  return { actor, notes: Object.fromEntries(notes) };
}

// An admin lists the audit log, so the reason for a private note stays out of it.
function personsNote(target: InvalidationTarget, row: MemoryEntry): RetiredNote {
  if (target.to === null) return { by: 'invalidate' };
  const open = ownScopeTouches(null, row.scope ?? null);
  const reason = open ? vetSecrets(target.to).content : 'not kept, the note is private';
  return { by: 'invalidate', reason };
}

/** Whether `entry` is a row any of `targets` would weaken or skip, by the match pass's own test. */
export function invalidationMatcher(
  targets: readonly InvalidationTarget[],
): (entry: MemoryEntry) => boolean {
  const patterns = targets.map((t) => ({
    tokens: invalidationTokenize(t.from),
    tag: foldTag(t.from).trim(),
  }));
  return (entry) => patterns.some((p) => referencesPattern(entry, p.tokens, p.tag));
}

function referencesPattern(entry: MemoryEntry, fromTokens: string[], exactTag: string): boolean {
  const contentTokens = invalidationTokenize(entry.content);
  const tagTokens = entry.tags.map(foldTag);
  const tokenMatch = matchScore(fromTokens, contentTokens);
  const tagMatch = tagTokens.includes(exactTag);
  return tokenMatch >= MENTION_TOKEN_MATCH_MIN || tagMatch;
}

/** The match pass: returns a weakened copy of each unpinned match and writes nothing. */
function weakenMatches(
  entries: readonly MemoryEntry[],
  target: InvalidationTarget,
  options?: InvalidationOptions,
) {
  const fromTokens = invalidationTokenize(target.from);
  const exactTag = foldTag(target.from).trim();
  const dryRun = options?.dryRun === true;
  const result: InvalidationResult = {
    invalidated: 0,
    targets: [],
    skippedPinned: [],
    dryRun,
    preview: [],
  };
  const weakened: MemoryEntry[] = [];
  const before: MemoryEntry[] = [];

  for (const entry of entries) {
    if (options?.onlyId !== undefined) {
      if (entry.id !== options.onlyId) continue;
    } else if (!referencesPattern(entry, fromTokens, exactTag)) continue;
    // A held row is weakened only when a person names it by id.
    if (options?.onlyId === undefined && staysForReview(entry)) continue;

    // Pinned check runs AFTER matching so pinned would-be targets are observable in skippedPinned
    // (pattern mode and onlyId mode alike).
    if (entry.pinned) {
      result.skippedPinned.push(entry.id);
      continue;
    }

    countTarget(result, entry);
    if (dryRun) continue;

    before.push(entry);
    weakened.push(markStale(entry, INVALIDATED_TAG));
  }

  return { result, weakened, before };
}

/** The one-line text a preview row shows for an entry. */
export function previewHeadline(entry: MemoryEntry): string {
  return truncateCodePointSafe(entry.content.replace(/\s+/g, ' '), HEADLINE_CHARS);
}

function countTarget(result: InvalidationResult, entry: MemoryEntry): void {
  result.invalidated++;
  result.targets.push(entry.id);
  result.preview.push({
    id: entry.id,
    headline: previewHeadline(entry),
    ...untrustedField(entry.tags),
  });
}

const NOT_INVALIDATION_WORD = new RegExp(String.raw`[^\p{L}\p{M}\p{N}\s_.${CJK_LETTERS}-]`, 'gu');

const foldTag = (tag: string): string => joinAccents(tag).toLowerCase();

function invalidationTokenize(text: string): string[] {
  return (
    joinAccents(text)
      .toLowerCase()
      .replace(NOT_INVALIDATION_WORD, ' ')
      .split(/\s+/)
      // The dot that ends a sentence is no part of its last word; one inside node.js or before .env is.
      .map((word) => word.replace(/\.+$/, ''))
      .flatMap(splitCjkRuns)
      .filter((t) => (t.length >= 2 || hasCjk(t)) && !INVALIDATION_STOPWORDS.has(t))
  );
}

function matchScore(fromTokens: string[], contentTokens: string[]): number {
  if (fromTokens.length === 0) return 0;
  const contentSet = new Set(contentTokens);
  const matches = fromTokens.filter((t) => contentSet.has(t)).length;
  return matches / fromTokens.length;
}
