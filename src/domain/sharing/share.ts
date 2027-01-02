// Sharing local memories to the global store: transfer scoring, share, peers and auto-share.

import {
  BadRequestError,
  ConflictError,
  memoryNotFoundText,
} from '../../base/errors/api-errors.js';
import * as path from 'node:path';
import {
  MemoryEntry,
  generateId,
  COMPACTION_MEMORY_TAG,
  ERROR_TAG,
  EXTRACTED_TAG,
  CAPTURED_NOTE_TAG,
  USER_MESSAGE_TAG,
} from '../../base/memory/entry.js';
import { strengthModelFor } from '../../base/memory/eval-switches.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import {
  AGENT_MEMORY_SOURCE_PREFIX,
  AGENT_MEMORY_TAGS,
} from '../../base/memory/agent-memory-tools.js';
import {
  assertCopyRight,
  isPersonalScope,
  isQuarantineScope,
  scopeReaderOf,
  type ScopeActor,
} from '../../base/scope/recall-scope.js';
import { detectSecret } from '../../base/util/secret-detect.js';
import {
  embedMemoryDetached,
  embedAll,
  folderEmbedTarget,
  type EmbedRun,
} from '../search/embed-memories.js';
import type { ConfiguredFolder } from '../../base/config/configured-folder.js';
import { duplicateKey, heldTextKeys, identityText } from '../../base/util/same-text.js';
import { chunked } from '../../base/util/chunked.js';
import { ALL_TENANTS, type TenantId } from '../../base/util/tenant.js';
import {
  classifyOriginProject,
  projectNames,
  sharedId,
  type ProjectIdentity,
} from '../../base/scope/project-identity.js';
import { isAgentWorded } from '../../base/memory/agent-words.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import { isOutOfDate } from '../../base/memory/stale-mark.js';
import { isReusable } from '../../base/memory/memory-quality.js';
import { log } from '../../base/util/log.js';
import { logEmbedAllFailure } from './search-both.js';
import type { DetachedWork } from '../search/detached-work.js';
import type { SharingStore } from './text-keys.js';
import type {
  EntrySignals,
  PageRequest,
  RequiredStore,
  StoreGroups,
  StoreHome,
  StoreWith,
} from '../../base/ports/store.js';
import type { EntryCursor, HeldText } from '../../base/ports/store/types.js';
import type { Captures, TextsHoldingOptions } from '../../base/ports/store/capture.js';
import { READ_PAGE_ROWS } from '../../base/util/pages.js';
import { AUTO_SHARE_MIN_SCORE } from '../../base/util/limits.js';

/** Tags that indicate project-specific memories (poor transfer candidates) */
const PROJECT_SPECIFIC_TAGS = new Set([
  'file-path',
  'config',
  'deploy',
  'cron',
  'url',
  'auth',
  'field-names',
  'column-names',
  'api-key',
  'endpoint',
]);

/** Tags that indicate transferable memories (good transfer candidates) */
const TRANSFERABLE_TAGS = new Set([
  ERROR_TAG,
  'platform',
  'windows',
  'encoding',
  'python',
  'shell',
  'powershell',
  'quant',
  'backtest',
  'pattern',
  'rule',
  'gotcha',
  'sub-agent',
  'review',
  'best-practice',
]);

/** Tags whose rows only a hand-run share or promote may copy to the global store; derived rows
 * inherit them. */
export const NEVER_AUTO_SHARE_TAGS: ReadonlySet<string> = new Set([
  CAPTURED_NOTE_TAG,
  USER_MESSAGE_TAG,
  'git-learned',
  'session-digest',
  ...AGENT_MEMORY_TAGS,
]);

export function neverAutoShareTags(sources: readonly MemoryEntry[]): string[] {
  return [...NEVER_AUTO_SHARE_TAGS].filter((tag) => sources.some((s) => s.tags.includes(tag)));
}

/** Tags whose rows sleep keeps as written: never merged, never sent to LLM extraction. Conflict
 * detection keeps its own list. */
export const NO_MERGE_TAGS: ReadonlySet<string> = new Set([
  CAPTURED_NOTE_TAG,
  USER_MESSAGE_TAG,
  EXTRACTED_TAG,
  'session-digest',
  COMPACTION_MEMORY_TAG,
  ...AGENT_MEMORY_TAGS,
]);

export { AUTO_SHARE_MIN_SCORE };

/** Below this transfer score a hand-run share copies a row only when forced. */
const SHARE_MIN_SCORE = 0.3;

/** transferScore's weights: where a row with no signal sits, then what each signal adds or takes
 * away. */
const TRANSFER_WEIGHTS = {
  neutral: 0.5,
  perTransferableTag: 0.1,
  perProjectTag: 0.15,
  retrieved: 0.1,
  pinned: 0.1,
  negativeValence: 0.05,
} as const;

/** Recalls after which a memory counts as reused and earns TRANSFER_WEIGHTS.retrieved. */
const REUSED_AFTER_RETRIEVALS = 3;

/** Every trait that lifts transferScore above neutral or makes autoShare skip a row before
 * scoring it. */
const AUTO_SHARE_SIGNALS: EntrySignals = {
  tags: [...TRANSFERABLE_TAGS, ...NEVER_AUTO_SHARE_TAGS],
  sourcePrefix: AGENT_MEMORY_SOURCE_PREFIX,
  minRetrievals: REUSED_AFTER_RETRIEVALS,
  valences: ['negative', 'critical'],
};

/** Estimate how well a memory would transfer to other projects.
 *  Returns 0..1 where >0.5 = good candidate for sharing. */
export function transferScore(entry: MemoryEntry): number {
  let score = TRANSFER_WEIGHTS.neutral;

  const transferableCount = entry.tags.filter((t) => TRANSFERABLE_TAGS.has(t)).length;
  score += transferableCount * TRANSFER_WEIGHTS.perTransferableTag;

  const specificCount = entry.tags.filter((t) => PROJECT_SPECIFIC_TAGS.has(t)).length;
  score -= specificCount * TRANSFER_WEIGHTS.perProjectTag;

  // High-retrieval memories are more likely to be universally useful
  if (entry.retrievalCount >= REUSED_AFTER_RETRIEVALS) score += TRANSFER_WEIGHTS.retrieved;

  // Pinned memories are important to their owner
  if (entry.pinned) score += TRANSFER_WEIGHTS.pinned;

  // Error-tagged memories often encode universal lessons
  if (entry.emotionalValence === 'negative' || entry.emotionalValence === 'critical') {
    score += TRANSFER_WEIGHTS.negativeValence;
  }

  return Math.min(1, Math.max(0, score));
}

/** What a hand-run share did: wrote a copy, left a row below the transfer score alone, or found
 * the global store already holding its text (`existingId` is that row). */
export type ShareOutcome =
  | { readonly kind: 'shared'; readonly entry: MemoryEntry }
  | { readonly kind: 'low-score' }
  | { readonly kind: 'already-shared'; readonly existingId: string };

/** Share a memory to the global store with attribution (source enriched with project path and
 *  timestamp). Writes nothing when the global store holds the text, `force` or not; throws when the
 *  row may not be shared. */
export async function shareMemory(
  local: { readonly store: StoreWith<'folderFiles'> },
  global: ConfiguredFolder<SharingStore & StoreWith<'vectors' | 'vectorWrites' | 'captures'>>,
  id: string,
  options: {
    force?: boolean;
    tenantId: string;
    skipEmbed?: boolean;
    embed: EmbedRun;
    detached: DetachedWork;
    actor: ScopeActor & { readonly subject: string };
  },
): Promise<ShareOutcome> {
  // Tenant A cannot share tenant B's memory to global: the read finds no row of another tenant.
  const [entry] = await local.store.entriesByIds([id], options.tenantId);
  // Before toGlobalEntry, whose personal-row refusal would tell another person the id exists; a
  // missing id and an unreachable one answer alike.
  assertCopyRight(scopeReaderOf(options.actor), entry, id, memoryNotFoundText(id));

  // Built first because it throws for a row that may not be shared, ahead of the held-text answer.
  const globalEntry = toGlobalEntry(
    await local.store.folderFiles.home(),
    entry,
    options.embed.clock(),
  );

  // The caller's tenant and the default scope filter, not autoShare's whole-store view: a copy
  // carries its row's tenant, so another tenant's twin is no copy of this row and must stay unnamed.
  const existingId = await heldCopyId(global.store.captures, entry, options.tenantId);
  if (existingId !== undefined) return { kind: 'already-shared', existingId };

  const lowScore = transferScore(entry) < SHARE_MIN_SCORE && options.force !== true;
  if (lowScore) return { kind: 'low-score' };

  await global.store.entryWrites.writeEntry({ entry: globalEntry, actor: options.actor.subject });

  // Embed here unless the caller opts out: autoShare sets skipEmbed to batch one embedAll(), since
  // embedMemory rewrites the whole index per call.
  if (!options.skipEmbed) embedSharedCopy(global, globalEntry, options);

  return { kind: 'shared', entry: globalEntry };
}

function embedSharedCopy(
  global: ConfiguredFolder<StoreWith<'vectors' | 'vectorWrites'>>,
  entry: MemoryEntry,
  options: { readonly embed: EmbedRun; readonly detached: DetachedWork },
): void {
  const target = {
    groups: { vectors: global.store.vectors, vectorWrites: global.store.vectorWrites },
    embeddings: global.config.embeddings,
    embedderFor: global.embedderFor,
    failureNotices: options.embed.failureNotices,
    strength: strengthModelFor(options.embed.evalSwitches, global.config.runtime),
    clock: options.embed.clock,
  };
  embedMemoryDetached(target, entry, options.detached);
}

/** The global copy of a local row; throws when the row may not be shared. */
function toGlobalEntry(local: StoreHome, entry: MemoryEntry, now: Date): MemoryEntry {
  assertShareable(entry, entry.id);

  // The label keeps the folder name for a user-global row; a NULL row gets `shared::`, which
  // originFromSource reads as no project.
  const fallbackName = local.folderName;
  const originName = sharedOrigin(local, entry);
  const label = originName === '' ? fallbackName : (originName ?? '');
  return {
    ...entry,
    id: generateId('g'),
    source: `shared:${label}:${now.toISOString()}`,
    originProject: originName,
  };
}

/** The project a copy in the shared store belongs to. A row under any name the folder had takes its
 * present id there, or a folder of the same name elsewhere would read it. */
export function sharedOrigin(
  local: StoreHome,
  entry: Pick<MemoryEntry, 'originProject'>,
): string | null {
  const origin = entry.originProject ?? (local.shared ? null : local.project.name);
  const own = origin !== null && projectNames(local.project).includes(origin);
  return own ? sharedId(local.project) : origin;
}

function assertShareable(entry: MemoryEntry, id: string): void {
  // The copy of a superseded row is born superseded and recall drops it.
  if (isSuperseded(entry)) {
    const by = entry.supersededBy;
    throw new ConflictError(
      by === ''
        ? `Refusing to share ${id}: it is already superseded.`
        : `Refusing to share ${id}: it is superseded by ${by}; share that one instead.`,
    );
  }
  // Secret veto: secrets never reach the global store, even with --force; throw loudly, since a
  // silent null reads as "low transfer score" and invites retries.
  const secret = detectSecret(entry);
  if (secret.flagged) {
    throw new BadRequestError(
      `Refusing to share ${id} to the global store: content matches secret material (${secret.reason}). ` +
        `Secrets stay in their owning project's store.`,
    );
  }

  // A quarantined row is unreviewed input, not a lesson; sharing it would spread poison globally.
  if (isQuarantineScope(entry.scope)) {
    throw new BadRequestError(
      `Refusing to share ${id}: it is quarantined pending review. ` +
        `Approve it first via 'hippo quarantine approve ${id}'.`,
    );
  }
  if (isPersonalScope(entry.scope ?? null)) {
    throw new BadRequestError(
      `Refusing to share ${id}: it is a personal memory and stays with its owner on this server.`,
    );
  }
}

/** List all projects that contributed memories to the global store, parsed from
 * 'shared:<project>:' or 'promoted:<path>' sources; ALL_TENANTS is the host-wide view. */
export async function listPeers(
  global: { readonly store: SharingStore },
  tenantId: TenantId,
): Promise<Array<{ project: string; count: number; latest: string }>> {
  if (!(await global.store.folderFiles.home()).exists) return [];

  const tallies = (await global.store.sharing.sourceTallies(tenantId)).sort((a, b) =>
    a.first < b.first ? -1 : a.first > b.first ? 1 : 0,
  );
  const peerMap = new Map<string, { count: number; latest: string }>();

  for (const tally of tallies) {
    let project = 'unknown';

    if (tally.source.startsWith('shared:')) {
      const parts = tally.source.split(':');
      project = parts[1] || 'unknown';
    } else if (tally.source.startsWith('promoted:')) {
      const promotedPath = tally.source.slice('promoted:'.length);
      project = path.basename(path.resolve(promotedPath, '..'));
    } else if (tally.source === 'cli-global') {
      project = 'global-cli';
    }

    const existing = peerMap.get(project);
    if (!existing) {
      peerMap.set(project, { count: tally.count, latest: tally.latest });
    } else {
      existing.count += tally.count;
      if (tally.latest > existing.latest) existing.latest = tally.latest;
    }
  }

  return Array.from(peerMap.entries())
    .map(([project, data]) => ({ project, ...data }))
    .sort((a, b) => b.count - a.count);
}

type AutoShareStats = {
  secretSkipped: number;
  rejectedSkipped?: number;
  neverAutoShareSkipped?: number;
};

interface AutoShareRules {
  /** The local store's project: a row that names another one came from the global store. */
  readonly project: ProjectIdentity;
  readonly minScore: number;
  readonly stats: AutoShareStats | undefined;
}

/** The rules a row must clear before autoShare asks the global store whether it already holds
 * the text. */
function clearsShareRules(
  entry: MemoryEntry,
  { project, minScore, stats }: AutoShareRules,
): boolean {
  // shareMemory refuses superseded, quarantined and personal rows; filtering here keeps sleep from
  // aborting on one.
  if (
    isSuperseded(entry) ||
    isQuarantineScope(entry.scope ?? null) ||
    isPersonalScope(entry.scope ?? null) ||
    isOutOfDate(entry) ||
    !isReusable(entry)
  ) {
    return false;
  }
  // Before the score: these rows describe one project only, and a git seed's 'error' tag clears the
  // bar.
  if (entry.tags.some((t) => NEVER_AUTO_SHARE_TAGS.has(t)) || isAgentWorded(entry)) {
    if (stats) stats.neverAutoShareSkipped = (stats.neverAutoShareSkipped ?? 0) + 1;
    return false;
  }
  // A pulled copy came from the global store: shared again, it brings back a text removed there.
  if (entry.source.startsWith('shared:') || entry.source.startsWith('promoted:')) return false;
  // A merge of pulled copies has a source of its own, but keeps their project ('' for all projects).
  const origin = entry.originProject ?? null;
  if (origin !== null && classifyOriginProject(origin, project) !== 'project') return false;
  return transferScore(entry) >= minScore;
}

/** A row that cleared the rules shares unless the global store holds its text or it carries a
 * secret. */
function isNewAndClean(
  entry: MemoryEntry,
  globalKeys: ReadonlyMap<string, HeldText>,
  stats: AutoShareStats | undefined,
): boolean {
  // Skip if already shared (same text apart from spacing)
  if (globalKeys.has(duplicateKey(identityText(entry)))) return false;

  // Secret veto, checked LAST so the stats counter only counts rows it withheld (a row failing the
  // score or dedupe gate was never going to share). shareMemory would throw here; filtering keeps
  // the sleep pipeline fail-safe.
  if (detectSecret(entry).flagged) {
    if (stats) stats.secretSkipped++;
    return false;
  }

  return true;
}

/** The local rows a page at a time: above the neutral score only a row carrying a signal can
 * share or count as a never-auto-share skip, so only those are read. */
async function* autoSharePages(
  store: Pick<StoreGroups, 'sharing'> & Pick<RequiredStore, 'entriesWhere'>,
  minScore: number,
  tenantId: TenantId,
): AsyncGenerator<MemoryEntry[]> {
  let after: EntryCursor | null = null;
  do {
    const page: PageRequest = { limit: READ_PAGE_ROWS, after: after ?? undefined };
    const { entries, next } =
      minScore > TRANSFER_WEIGHTS.neutral
        ? await store.sharing.entriesWithSignals(AUTO_SHARE_SIGNALS, tenantId, page)
        : await store.entriesWhere({ tenantId }, page);
    yield entries;
    after = next;
  } while (after !== null);
}

/** Which global rows count as a copy; `origin` narrows them to one project's own copies, so a merge
 * that only quotes the text is none. */
interface HeldCopyOptions extends TextsHoldingOptions {
  readonly origin?: string | null;
  /** The row a synced note came from, which holds it whatever its project. */
  readonly syncedFrom?: string;
}

/** Each text key `texts` have that a row in the global store holds, with the first such row, a live
 * one before a superseded one; `tenantId` and `opts` pick which rows count. */
async function heldGlobalTexts(
  captures: Captures,
  texts: readonly string[],
  tenantId: TenantId,
  { origin, syncedFrom, ...opts }: HeldCopyOptions = {},
): Promise<Map<string, HeldText>> {
  const rows = await captures.textsHolding(
    tenantId,
    texts.filter((text) => duplicateKey(text) !== ''),
    // Another project's exact copy must not hide a row of `origin` that only a search finds.
    { ...opts, anyHolder: origin === undefined },
  );
  const held = new Map<string, HeldText>();
  for (const row of rows) {
    // The agent's copy has no file, so it never stands for the person's.
    if (isAgentWorded(row)) continue;
    const other = (row.originProject ?? null) !== origin || row.source === 'consolidation';
    if (origin !== undefined && other && row.id !== syncedFrom) continue;
    for (const key of heldTextKeys(row)) {
      const first = held.get(key);
      if (!first || (isSuperseded(first) && !isSuperseded(row))) held.set(key, row);
    }
  }
  return held;
}

/** The live global row that already holds `entry`'s text, if any. */
export async function heldCopyId(
  captures: Captures,
  entry: MemoryEntry,
  tenantId: TenantId,
  opts?: HeldCopyOptions,
): Promise<string | undefined> {
  const text = identityText(entry);
  const row = (await heldGlobalTexts(captures, [text], tenantId, opts)).get(duplicateKey(text));
  return row && !isSuperseded(row) ? row.id : undefined;
}

/** `held` without the superseded rows whose successor is not in the store: such a row came in dead.
 * One with its successor was replaced there, so its text must not come back. */
async function heldOrReplaced(
  to: Pick<RequiredStore, 'entriesByIds'>,
  held: ReadonlyMap<string, HeldText>,
): Promise<Map<string, HeldText>> {
  const ids = [...held.values()].flatMap((row) => row.supersededBy || []);
  const successors = new Set((await to.entriesByIds(ids, ALL_TENANTS)).map((row) => row.id));
  return new Map(
    [...held].filter(([, row]) => !isSuperseded(row) || successors.has(row.supersededBy ?? '')),
  );
}

/** The page's rows that share. The global store, the union of every tenant, is asked only for
 * the rows that may hold a page row's text. */
async function pageCandidates(
  to: StoreWith<'captures'>,
  page: readonly MemoryEntry[],
  rules: AutoShareRules,
): Promise<MemoryEntry[]> {
  const scored = page.filter((entry) => clearsShareRules(entry, rules));
  if (scored.length === 0) return [];
  const everyScope = true;
  const texts = scored.map(identityText);
  const held = await heldOrReplaced(
    to,
    await heldGlobalTexts(to.captures, texts, ALL_TENANTS, { everyScope }),
  );
  return scored.filter((entry) => isNewAndClean(entry, held, rules.stats));
}

/** Writes one page of candidates in one transaction; returns the copies written and how many a
 * tombstone refused. */
async function sharePage(
  local: StoreHome,
  to: SharingStore,
  page: readonly MemoryEntry[],
  now: Date,
) {
  const copies = page.map((entry) => toGlobalEntry(local, entry, now));
  const written = new Set(await to.lessonWrites.writeSkippingRejected(copies, CLI_ACTOR));
  const shared = copies.filter((copy) => written.has(copy.id));
  return { shared, refused: copies.length - shared.length };
}

interface ShareCandidatesOptions {
  readonly local: StoreHome;
  readonly to: SharingStore;
  readonly candidates: readonly MemoryEntry[];
  readonly stats: AutoShareStats | undefined;
  readonly now: Date;
}

// A row the GLOBAL store's rejection tombstones refuse is audited and skipped, so it cannot abort
// the autoShare sleep phase. The caller embeds once via embedAll() afterwards.
async function shareCandidates({
  local,
  to,
  candidates,
  stats,
  now,
}: ShareCandidatesOptions): Promise<MemoryEntry[]> {
  const shared: MemoryEntry[] = [];
  let rejectedSkipped = 0;
  for (const page of chunked(candidates, READ_PAGE_ROWS)) {
    const written = await sharePage(local, to, page, now);
    shared.push(...written.shared);
    rejectedSkipped += written.refused;
  }

  if (rejectedSkipped > 0) {
    if (stats) stats.rejectedSkipped = (stats.rejectedSkipped ?? 0) + rejectedSkipped;
    log.warn(
      `autoShare: skipped ${rejectedSkipped} candidate(s) refused by the global store's rejection tombstone`,
    );
  }
  return shared;
}

/** Auto-share local memories with high transfer scores, not already global and without a
 * NEVER_AUTO_SHARE_TAGS tag; `options.tenantId` scopes the LOCAL read. `options.stats` is an
 * opt-in out-param: `secretSkipped` counts shares the secret veto prevented, `rejectedSkipped`
 * rejection refusals (0 under `dryRun`). */
export async function autoShare(
  from: {
    readonly store: Pick<StoreGroups, 'sharing' | 'folderFiles'> &
      Pick<RequiredStore, 'entriesWhere'>;
  },
  global: ConfiguredFolder<SharingStore & StoreWith<'captures'>>,
  options: {
    minScore?: number;
    dryRun?: boolean;
    /** ALL_TENANTS for sleep, which shares every tenant's rows. */
    tenantId: TenantId;
    stats?: AutoShareStats;
    embed: EmbedRun;
    /** Keeps the batch embed of the shared rows until the root settles it. */
    detached: DetachedWork;
  },
): Promise<MemoryEntry[]> {
  const { minScore = AUTO_SHARE_MIN_SCORE, dryRun = false, stats } = options;
  const to = global.store;
  const local = await from.store.folderFiles.home();
  const rules = { project: local.project, minScore, stats };
  await to.folderFiles.ensure();
  // Every page is judged before any is written, so a copy written early cannot hide a later row's
  // twin.
  const candidates: MemoryEntry[] = [];
  for await (const page of autoSharePages(from.store, minScore, options.tenantId)) {
    candidates.push(...(await pageCandidates(to, page, rules)));
  }

  if (dryRun) return candidates;

  const shared = await shareCandidates({
    local,
    to,
    candidates,
    stats,
    now: options.embed.clock(),
  });

  if (shared.length > 0) {
    options.detached.detach(
      embedAll(folderEmbedTarget(global, options.embed)).catch((err) =>
        logEmbedAllFailure('autoShare', err),
      ),
    );
  }

  return shared;
}
