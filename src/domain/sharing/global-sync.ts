// Copying the global store's memories down into a local store.

import { BadRequestError } from '../../base/errors/api-errors.js';
import { AGENT_MEMORY_SOURCE_PREFIX } from '../../base/memory/agent-memory-tools.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { CLI_ACTOR } from '../../base/scope/actor.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import { identityText, joinAccents } from '../../base/util/same-text.js';
import {
  classifyOriginProject,
  inGlobalStore,
  type ProjectIdentity,
} from '../../base/scope/project-identity.js';
import { isQuarantineScope, isSuperseded } from '../../base/memory/liveness.js';
import { detectSecret } from '../../base/util/secret-detect.js';
import { embedAll, folderEmbedTarget, type EmbedRun } from '../search/embed-memories.js';
import type { DetachedWork } from '../search/detached-work.js';
import type { ConfiguredFolder } from '../../base/config/configured-folder.js';
import { log } from '../../base/util/log.js';
import { MAX_AUDIT_LIMIT } from '../../base/util/limits.js';
import { plural } from '../../base/util/format.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { framedText } from '../trust/instruction-detect.js';
import type { EntryTextKey, Sharing, StoreWith } from '../../base/ports/store.js';
import type { AuditEvent, EntryCursor } from '../../base/ports/store/types.js';
import { READ_PAGE_ROWS, readAll } from '../../base/util/pages.js';
import { logEmbedAllFailure } from './search-both.js';
import { textKeyPages, type SharingStore } from './text-keys.js';

/**
 * Copy all global memories into the local store, skipping entries that already exist locally by
 * ID or text (promote and share copy under a new ID). Stores built on the caller's session open
 * each store once. Returns the count of newly copied entries. */
export async function syncGlobalToLocal(
  into: ConfiguredFolder<PullingStore>,
  global: { readonly store: SharingStore },
  opts: { tenantId: string; includeCrossProject?: boolean; intoShared?: boolean } & SyncEmbed,
): Promise<number> {
  const home = await into.store.folderFiles.home();
  if (home.shared) {
    throw new BadRequestError(
      `Refusing to sync into ${home.folder}: a shared store takes no copies of a personal global store, ` +
        `whose rows would reach every member.`,
    );
  }
  if (!(await global.store.folderFiles.home()).exists) return 0;

  await retireReplaced(into.store, global.store);
  await setAsideRemoved(into.store, global.store, opts.tenantId);
  const { includeCrossProject, intoShared } = opts;
  const rules = { project: home.project, includeCrossProject, intoShared };
  return copyMissingRows(into, global.store, rules, opts);
}

/** A store that sets copies aside; one without the group keeps them live. */
type PullingStore = SharingStore & StoreWith<never, 'agentImport'>;

/** The root's ports that score the copies, and the keeper of the embed that follows them. */
interface SyncEmbed {
  readonly embed: EmbedRun;
  readonly detached: DetachedWork;
}

const textKey = (e: { tenantId: string; content: string; leadIn?: string | null }): string =>
  `${e.tenantId}\n${joinAccents(identityText(e))}`;

/** Global rows of every tenant that the local store holds by neither id nor tenant and text,
 * oldest first; each page asks the local store about its own ids and texts only. */
async function missingRows(local: Sharing, from: Sharing): Promise<EntryTextKey[]> {
  const missing: EntryTextKey[] = [];
  for await (const page of textKeyPages(from, ALL_TENANTS)) {
    const taken = new Set(await local.takenIds(page.map((k) => k.id)));
    // Only the global store's user pass sets an imported note's row aside, so a copy would outlive
    // the note.
    const open = page.filter(
      (k) => !taken.has(k.id) && !k.source.startsWith(AGENT_MEMORY_SOURCE_PREFIX),
    );
    if (open.length === 0) continue;
    const held = await local.textKeysHolding({ tenantId: ALL_TENANTS }, open.map(identityText));
    const heldKeys = new Set(held.map(textKey));
    missing.push(...open.filter((k) => !heldKeys.has(textKey(k))));
  }
  return missing;
}

/** A copy whose global row was replaced since is replaced here too, else both values stay live. */
async function retireReplaced(local: SharingStore, from: SharingStore): Promise<void> {
  for await (const page of textKeyPages(from.sharing, ALL_TENANTS)) {
    const held = await local.sharing.takenIds(page.map((k) => k.id));
    if (held.length === 0) continue;
    const replaced = new Map(
      (await from.entriesByIds(held, ALL_TENANTS))
        .filter((e) => isSuperseded(e))
        .map((e) => [e.id, e.supersededBy]),
    );
    if (replaced.size === 0) continue;
    for (const row of await local.entriesByIds([...replaced.keys()], ALL_TENANTS)) {
      if (isSuperseded(row)) continue;
      const entry = { ...row, supersededBy: replaced.get(row.id) ?? null };
      await local.entryWrites.writeEntry({ entry, actor: CLI_ACTOR });
    }
  }
}

/** The rows an audit row names: its target, or each row a project's removal took. */
function namedIn({ targetId, metadata: { removedIds } }: AuditEvent): readonly string[] {
  if (targetId !== null) return [targetId];
  return Array.isArray(removedIds) ? removedIds.map(String) : [];
}

/** The ids among `ids` that the tenant's `op` audit rows name, of the rows `counts` picks, each with
 * the time of its newest row. */
async function auditedAmong(
  { auditLog }: SharingStore,
  { ids, counts, ...query }: AuditedQuery,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  let after: { key: string; id: number } | undefined;
  do {
    const page = await auditLog.listAuditEvents({ ...query, limit: MAX_AUDIT_LIMIT, after });
    for (const row of page) {
      if (!counts(row)) continue;
      // Newest first, so the first row that names an id is its last.
      for (const id of namedIn(row)) if (ids.has(id) && !found.has(id)) found.set(id, row.ts);
    }
    const last = page.length < MAX_AUDIT_LIMIT ? undefined : page.at(-1);
    after = last && { key: last.ts, id: last.id };
  } while (after !== undefined && found.size < ids.size);
  return found;
}

interface AuditedQuery {
  readonly tenantId: string;
  readonly op: 'forget' | 'project_remove' | 'agent_memory_set_aside';
  readonly ids: ReadonlySet<string>;
  readonly counts: (row: AuditEvent) => boolean;
}

const SHARED_COPIES = 'shared:';
const GIVEN_COPIES = [SHARED_COPIES, 'promoted:'];

/** A pulled copy leaves recall once a person's removal took its global row, as `hippo share`
 * promises. It goes dormant, since a forget in one project must not delete another's row for good. */
async function setAsideRemoved(
  local: PullingStore,
  from: SharingStore,
  tenantId: string,
): Promise<void> {
  if (local.agentImport === undefined) return;
  const live = { tenantId, sourcePrefix: SHARED_COPIES, live: true } as const;
  const copies = await readAll((after?: EntryCursor) =>
    local.entriesWhere(live, { limit: READ_PAGE_ROWS, after }),
  );
  const held = new Set(await from.sharing.takenIds(copies.map((e) => e.id)));
  const unheld = copies.filter((e) => !held.has(e.id) && !e.pinned && e.kind !== 'raw');
  if (unheld.length === 0) return;
  // A text saved again, or kept by a clean-up, is in the global store under another id.
  const texts = await from.sharing.textKeysHolding(
    { tenantId, live: true },
    unheld.map(identityText),
  );
  const heldKeys = new Set(texts.map(textKey));
  const missing = unheld.filter((e) => !heldKeys.has(textKey(e)));
  if (missing.length === 0) return;
  // An automatic delete names its reason, and a faded row leaves no forget row at all.
  const asked = { tenantId, ids: new Set(missing.map((e) => e.id)) };
  const byPerson = (row: AuditEvent) => row.metadata.reason === undefined;
  const removed = await auditedAmong(from, { ...asked, op: 'project_remove', counts: byPerson });
  for (const [id, at] of await auditedAmong(from, { ...asked, op: 'forget', counts: byPerson })) {
    if (at > (removed.get(id) ?? '')) removed.set(id, at);
  }
  // Set aside since that removal and live again: a person restored it, so it stays.
  const query = { tenantId, op: 'agent_memory_set_aside', ids: new Set(removed.keys()) } as const;
  const kept = await auditedAmong(local, { ...query, counts: () => true });
  const ids = [...removed].flatMap(([id, at]) => ((kept.get(id) ?? '') < at ? [id] : []));
  if (ids.length === 0) return;
  const applied = await local.agentImport.applyContainer({
    tenantId,
    dryRun: false,
    tag: '',
    prefixes: [SHARED_COPIES],
    rows: copies.map(({ id, source }) => ({ id, source, tagged: false })),
    steps: ids.map((id) => ({ kind: 'setAside', id, why: 'shared-copy-gone' })),
  });
  // Rows that changed since the read wait for the next sync.
  if (applied.kind === 'changed') return;
  const gone = new Set(ids.filter((_, i) => applied.outcomes[i] === 'dormant'));
  if (gone.size > 0) warnSetAside(copies.filter((e) => gone.has(e.id)));
}

const SET_ASIDE_SHOWN = 3;
const SET_ASIDE_PREVIEW_CHARS = 60;

/** The global row is gone, so the start of each text is what a person can judge a copy by. */
function warnSetAside(gone: readonly MemoryEntry[]): void {
  const shown = gone.slice(0, SET_ASIDE_SHOWN).map(({ id, content, tags }) => {
    const start = truncateWithEllipsis(content.replace(/\s+/g, ' '), SET_ASIDE_PREVIEW_CHARS);
    return `${id} "${framedText(tags, start)}"`;
  });
  const more = gone.length - shown.length;
  const rest = more > 0 ? `, ... and ${more} more (\`hippo dormant list\` shows them)` : '';
  log.warn(
    `sync: set aside ${plural(gone.length, 'shared copy', 'shared copies')}, removed from the global store: ` +
      `${shown.join(', ')}${rest} (run \`hippo dormant restore <id>\` to keep one)`,
  );
}

interface CopyRules {
  /** The local store's project, which decides what counts as another project's row. */
  readonly project: ProjectIdentity;
  readonly includeCrossProject?: boolean;
  /** Others read the local store, for example through git. */
  readonly intoShared?: boolean;
}

interface Copies {
  readonly copies: MemoryEntry[];
  /** The texts a later row held again, left out behind the first. */
  readonly twins: Set<string>;
  /** How many texts stay in the global store, since nobody shared them. */
  readonly left: number;
}

/** The rows to copy, in order: one per text, never a secret, and another project's only when
 * asked. */
function copiesOf(
  candidates: readonly EntryTextKey[],
  byId: ReadonlyMap<string, MemoryEntry>,
  rules: CopyRules,
  refused: ReadonlySet<string> = new Set(),
): Copies {
  const copies: MemoryEntry[] = [];
  const copied = new Set<string>();
  const twins = new Set<string>();
  const own = new Set<string>();
  for (const key of candidates) {
    const entry = byId.get(key.id);
    // A row the global store dropped or edited between the two reads waits for the next sync.
    if (
      !entry ||
      entry.content !== key.content ||
      (entry.leadIn || null) !== (key.leadIn || null)
    ) {
      continue;
    }
    if (copied.has(textKey(entry))) {
      twins.add(textKey(entry));
      continue;
    }
    if (detectSecret(entry).flagged) continue;
    // A copy would carry no review record, so no person could ever decide it.
    if (isQuarantineScope(entry.scope)) continue;
    if (
      rules.includeCrossProject !== true &&
      classifyOriginProject(entry.originProject, inGlobalStore(rules.project)) === 'cross-project'
    ) {
      continue;
    }
    // A row that nobody shared, such as a note of a private chat, is for this person alone. One with
    // no project still goes into a store that only this person reads.
    const given = GIVEN_COPIES.some((from) => entry.source.startsWith(from));
    if (!given && (entry.originProject || rules.intoShared === true)) {
      if (!isSuperseded(entry)) own.add(textKey(entry));
      continue;
    }
    copies.push(entry);
    // A refused text is no copy, so its twin is tried too and leaves its own refusal row.
    if (!refused.has(textKey(entry))) copied.add(textKey(entry));
  }
  return { copies, twins, left: [...own].filter((key) => !copied.has(key)).length };
}

/** The texts held twice whose first copy a rejection refuses. */
async function refusedTexts(store: SharingStore, { copies, twins }: Copies): Promise<Set<string>> {
  const firsts = copies.filter((e) => twins.has(textKey(e)));
  const refused = await store.rejections.refusedAmong(
    firsts.map((e) => ({
      tenantId: e.tenantId,
      entryId: e.id,
      content: e.content,
      leadIn: e.leadIn,
    })),
  );
  return new Set(firsts.filter((_, i) => refused[i]).map(textKey));
}

/** One transaction: id, tenant and text decide which rows to read whole, and the copies commit
 * together; each copy keeps its own tenant. */
async function copyMissingRows(
  into: ConfiguredFolder<SharingStore>,
  from: SharingStore,
  rules: CopyRules,
  embedding: SyncEmbed,
) {
  const candidates = await missingRows(into.store.sharing, from.sharing);
  if (candidates.length === 0) return 0;
  const byId = new Map<string, MemoryEntry>();
  const wanted = candidates.map((k) => k.id);
  for (const entry of await from.entriesByIds(wanted, ALL_TENANTS)) byId.set(entry.id, entry);

  // Syncing down must not re-import what ambient context excludes: other-project rows are skipped
  // by default and secret rows never copied. origin_project is preserved on the copy (the write
  // stamps it only when missing).
  const first = copiesOf(candidates, byId, rules);
  const { copies, left } =
    first.twins.size === 0
      ? first
      : copiesOf(candidates, byId, rules, await refusedTexts(into.store, first));
  // A locally rejected value must not come back through sync down: skipped per item, printed as one
  // line.
  const written =
    copies.length === 0
      ? []
      : await into.store.lessonWrites.writeSkippingRejected(copies, CLI_ACTOR);
  if (left > 0) warnLeftHome(left);
  finishSyncDown(into, written.length, copies.length - written.length, embedding);
  return written.length;
}

/** Sync copied such notes before, so a person who waits for one reads where it is. */
function warnLeftHome(count: number): void {
  log.warn(
    `sync: left ${plural(count, 'note')} in your home store, because nobody shared ${count === 1 ? 'it' : 'them'}. ` +
      '`hippo recall` still reads both stores. ' +
      'To put a note in this project too, save its words again with `hippo remember`.',
  );
}

function finishSyncDown(
  into: ConfiguredFolder<SharingStore>,
  count: number,
  rejected: number,
  { embed, detached }: SyncEmbed,
): void {
  if (rejected > 0) {
    log.warn(
      `syncGlobalToLocal: skipped ${rejected} rejected value(s) (run \`hippo unreject\` on the local store to allow).`,
    );
  }

  // Batch producer: one embedAll() on the destination rather than an embedMemory() per copied row
  // (same batching invariant as autoShare).
  if (count > 0) {
    detached.detach(
      embedAll(folderEmbedTarget(into, embed)).catch((err) =>
        logEmbedAllFailure('syncGlobalToLocal', err),
      ),
    );
  }
}
