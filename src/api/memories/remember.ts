// Write path: remember stores one memory after secret vetting and the one write screen (write-screen.ts).

import type {
  ConnectorEvent,
  ConnectorWrite,
  ConnectorWriteOutcome,
} from '../../base/ports/store.js';
import {
  createMemory,
  type ConfidenceLevel,
  type Layer,
  type MemoryEntry,
  type MemoryKind,
  type TraceOutcome,
  withoutCaptureTags,
} from '../../base/memory/entry.js';
import { computeSalience, type SalienceResult } from '../../base/memory/salience.js';
import { MAX_LEAD_IN_CHARS } from '../../base/util/limits.js';
import { identityText } from '../../base/util/same-text.js';
import { vetSecrets } from '../../base/util/secret-detect.js';
import { assertCallerProject } from '../../base/scope/project-identity.js';
import { BadRequestError, ForbiddenError } from '../../base/errors/api-errors.js';
import {
  assertClientScope,
  PERSONAL_OWNER_MAX,
  canReadScope,
  isRestrictedScope,
  personalScopeOf,
  ScopeForbiddenError,
} from '../../base/scope/recall-scope.js';
import { isQuarantineScope } from '../../domain/trust/quarantine.js';
import { sharedStoreOf, type Context, type ContextWith } from '../types.js';
import { indexWritten } from '../detached.js';
import { autoSleepAfterWrite } from '../sleep/auto-sleep.js';
import {
  assertNoSourceMarks,
  markedTags,
  reviewerOf,
  screenWrite,
  type ReviewGroup,
} from './write-screen.js';
import { admitProjectWrite } from '../project-write-gate.js';
import { notePrivateRead } from '../private-reads.js';

/** Row fields the caller's own process decides, as the CLI does from its flags and its salience
 * gate. */
export interface RememberLocal {
  layer?: Layer;
  pinned?: boolean;
  confidence?: ConfidenceLevel;
  source?: string;
  schemaFit?: number;
  traceOutcome?: TraceOutcome;
  sourceSessionId?: string | null;
  /** An importer's row, which may carry the `source:` tag that names where it came from. */
  importer?: true;
  /** The caller embeds the row itself, so it can report how that went. */
  embeds?: true;
  /** A salience gate's start-weak verdict: the row starts at `strength`, and its half-life is
   * multiplied by `halfLifeFactor`, never below one day. */
  weaken?: { readonly strength: number; readonly halfLifeFactor: number };
}

export interface RememberOptions {
  content: string;
  kind?: MemoryKind;
  scope?: string;
  owner?: string;
  /** On a shared store, any address but slack:// and github://, which only the connectors set. */
  artifactRef?: string;
  /** The conversation text that led into `content`. It is trimmed, redacted and cut to its last
   * MAX_LEAD_IN_CHARS characters, and the instruction check reads it with the content. */
  leadIn?: string;
  /** On a shared store, any tag but `source:*`, which only the connectors and importers set. */
  tags?: string[];
  /** The caller's project: its name becomes the row's origin. Without it the store's fallback
   * applies (NULL on a shared store). */
  project?: { readonly name: string; readonly aliases?: readonly string[] };
  /** Store it in the caller's own personal scope, readable by its owner alone in every project;
   * needs an owner on the actor and no `scope`. */
  personal?: boolean;
  /** Never set from a request body: a route or tool that copied it would let a client pin a row
   * or pick its layer and source. */
  local?: RememberLocal;
}

export interface ConnectorRememberOptions extends RememberOptions {
  event?: ConnectorEvent;
  write?: (write: ConnectorWrite) => Promise<ConnectorWriteOutcome>;
  hold?: { readonly reason: string };
  /** When the source says the text was written and last changed (ISO 8601); without them, the import's time. */
  sourceDates?: { readonly written?: string; readonly changed?: string };
}

/** A write that asks for the salience gate: one it judges not worth keeping answers
 * `RememberSkipped` and stores nothing, and a weak one starts weakened. A pinned write skips the
 * gate. Without the field, nothing is gated. */
export interface GatedRememberOptions extends RememberOptions {
  salienceGate: boolean;
}

export interface RememberResult {
  id: string;
  kind: MemoryKind;
  tenantId: string;
  /** The row as written, so a caller can show it without reading it back. */
  halfLifeDays: number;
  tags: string[];
  /** Set only when the row, not held for review, sits in a restricted scope. */
  scope?: string;
  /** Set when the write was held for review: connector content flagged or held by its connector's rule, or a
   * member's shared write flagged on a store that reviews. */
  quarantined?: { reason: string };
  /** Set only when the content held secret material, which was redacted before storing. */
  warnings?: string[];
  /** Set only when the write's event was logged before: nothing was stored, so `id` names no
   * row; `memoryId` is the id the first write logged. */
  duplicate?: { memoryId: string | null };
  /** Set only when the salience gate started the row weakened. */
  startedWeak?: { reason: string; strength: number };
}

/** The salience gate dropped the write: nothing was stored or counted. */
export interface RememberSkipped {
  skipped: { reason: string; score: number };
}

/** The scope a write lands in: the caller's own personal scope when asked for, else the
 * client's, which may not be a personal or quarantine one and must be one the same actor could
 * read (a private scope needs its grant). */
function rememberScope(ctx: Context, opts: RememberOptions, untrusted: boolean): string | null {
  if (!opts.personal) {
    assertClientScope(opts.scope);
    const scope = opts.scope ?? null;
    // Only the quarantine step below stamps a quarantine scope, so no client request may name one.
    if (isQuarantineScope(scope) || (scope !== null && !canReadScope(ctx.actor, scope))) {
      throw new ScopeForbiddenError(scope!);
    }
    return scope;
  }
  if (untrusted) {
    throw new Error('personal memories come from their owner, never from a connector');
  }
  if (opts.scope !== undefined) throw new BadRequestError('send personal or scope, not both');
  const own = personalScopeOf(ctx.actor);
  if (own === null) {
    throw new BadRequestError(
      `personal memories need a key its owner minted, or a sign-in; owner ids over ${PERSONAL_OWNER_MAX} characters or with control characters cannot hold them`,
    );
  }
  return own;
}

/** A row's owner is the person behind the caller's key; only an admin may write one for someone
 * else. */
function assertOwnerIsCallers(ctx: Context, owner: string | undefined): void {
  if (owner === undefined || owner === ctx.actor.owner) return;
  if (ctx.actor.role === 'admin' || ctx.actor.hostAdmin) return;
  throw new ForbiddenError("owner must be the caller's own unless the caller is an admin");
}

/** The vetted row a remember writes and, for a held write, the review record that commits with it. */
interface PreparedRemember {
  readonly entry: MemoryEntry;
  readonly quarantine: ConnectorWrite['quarantine'];
  readonly warnings: readonly string[];
}

interface NormalizedLeadIn {
  readonly leadIn: string | null;
  readonly warnings: readonly string[];
}

/** Pure and idempotent: the gate and prepareRemember each call it and get one lead-in. It redacts
 * before it cuts, so a cut never leaves the tail of a secret. */
function normalizeLeadIn(raw: string | null | undefined): NormalizedLeadIn {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '') return { leadIn: null, warnings: [] };
  const vetted = vetSecrets(trimmed);
  const warnings = vetted.warnings.map((w) => `lead-in: ${w}`);
  if (vetted.content.length <= MAX_LEAD_IN_CHARS) return { leadIn: vetted.content, warnings };
  warnings.push(`lead-in: cut to its last ${MAX_LEAD_IN_CHARS} characters`);
  return { leadIn: lastChars(vetted.content, MAX_LEAD_IN_CHARS), warnings };
}

function lastChars(text: string, count: number): string {
  const tail = text.slice(-count);
  // A cut inside an emoji leaves a lone surrogate, which a stored string does not keep.
  return (/^[\uDC00-\uDFFF]/.test(tail) ? tail.slice(1) : tail).trim();
}

// The row names its writer, who can change it later and whose held note another person approves. A connector's
// key did not write what it carries.
function rowOwner(ctx: Context, opts: RememberOptions, untrusted: boolean): string | null {
  return opts.owner ?? (untrusted ? null : (ctx.actor.owner ?? null));
}

/** `screen.untrusted` marks connector content; `screen.holds` says the store writes a review record. */
function prepareRemember(
  ctx: Context,
  opts: ConnectorRememberOptions,
  screen: { readonly untrusted: boolean; readonly holds: boolean },
): PreparedRemember {
  if (opts.project) assertCallerProject(opts.project);
  assertOwnerIsCallers(ctx, opts.owner);
  const requestedScope = rememberScope(ctx, opts, screen.untrusted);
  const vetted = vetSecrets(opts.content);
  const lead = normalizeLeadIn(opts.leadIn);
  const tags = opts.tags && withoutCaptureTags(opts.tags);
  const verdict = screenWrite(ctx.actor, {
    // Recall shows the lead-in to an agent, so the check reads it with the content.
    text: { content: vetted.content, leadIn: lead.leadIn },
    tags,
    scope: requestedScope,
    untrusted: screen.untrusted,
    rule: opts.hold,
    holds: screen.holds,
  });
  const rowTags = markedTags(tags, verdict.marks);
  const local = opts.local ?? {};
  const created = createMemory(
    vetted.content,
    {
      layer: local.layer,
      pinned: local.pinned,
      confidence: local.confidence,
      source: local.source,
      schemaFit: local.schemaFit,
      traceOutcome: local.traceOutcome,
      sourceSessionId: local.sourceSessionId,
      kind: opts.kind ?? 'distilled',
      scope: verdict.scope,
      owner: rowOwner(ctx, opts, screen.untrusted),
      artifactRef: opts.artifactRef ?? null,
      leadIn: lead.leadIn,
      tags: rowTags,
      tenantId: ctx.tenantId,
      baseHalfLifeDays: ctx.config.defaultHalfLifeDays,
    },
    ctx.infra.clock(),
  );
  return {
    entry: withOrigin(local.weaken ? weakened(created, local.weaken) : created, opts),
    quarantine: verdict.quarantine,
    warnings: [...vetted.warnings, ...lead.warnings],
  };
}

/** Aliases only widen what a reader matches; a row has one origin. A personal row's '' follows its
 * owner into every project. */
function withOrigin(entry: MemoryEntry, opts: RememberOptions): MemoryEntry {
  const origin = opts.personal ? '' : opts.project?.name;
  return origin !== undefined ? { ...entry, originProject: origin } : entry;
}

function weakened(entry: MemoryEntry, weaken: NonNullable<RememberLocal['weaken']>): MemoryEntry {
  return {
    ...entry,
    strength: weaken.strength,
    halfLifeDays: Math.max(1, entry.halfLifeDays * weaken.halfLifeFactor),
  };
}

function rememberResult(
  ctx: Context,
  prepared: PreparedRemember,
  written?: ConnectorWriteOutcome,
): RememberResult {
  const { entry, quarantine, warnings } = prepared;
  const result: RememberResult = {
    id: entry.id,
    kind: entry.kind,
    tenantId: ctx.tenantId,
    halfLifeDays: entry.halfLifeDays,
    tags: [...entry.tags],
  };
  if (quarantine) result.quarantined = { reason: quarantine.reason };
  else if (entry.scope && isRestrictedScope(entry.scope)) result.scope = entry.scope;
  if (warnings.length > 0) result.warnings = [...warnings];
  if (written?.outcome === 'duplicate') result.duplicate = { memoryId: written.memoryId };
  return result;
}

// The newest rows the gate compares against, whatever `recentWindow` says: a window below 1 once
// meant the whole tenant, and a window past this reads more than a duplicate check needs.
const MAX_SALIENCE_ROWS = 500;
const WEAK_HALF_LIFE_FACTOR = 0.5;

/** The gate's verdict on one write, or null where it does not judge: the store has it off, or
 * the write is pinned. */
async function salienceVerdict(
  ctx: Context,
  opts: RememberOptions,
): Promise<SalienceResult | null> {
  const { salience } = ctx.config;
  if (!salience.enabled || opts.local?.pinned) return null;
  // computeSalience compares against the last `recentWindow` rows only.
  const window = Math.trunc(salience.recentWindow);
  const rows =
    Number.isSafeInteger(window) && window >= 1
      ? Math.min(window, MAX_SALIENCE_ROWS)
      : MAX_SALIENCE_ROWS;
  const newest = await ctx.store.entriesWhere(
    { tenantId: ctx.tenantId },
    { limit: rows, newest: true },
  );
  // A held or rejected row is not a memory anyone can recall, so it is no duplicate of this write.
  const live = newest.entries.filter((e) => !isQuarantineScope(e.scope ?? null));
  // The gate keys on the lead-in the row stores, so "Yes." under a new lead-in is not a copy.
  const leadIn = normalizeLeadIn(opts.leadIn).leadIn;
  const text = identityText({ content: opts.content, leadIn });
  return computeSalience(text, [...(opts.tags ?? [])], live.reverse(), {
    recentWindow: salience.recentWindow,
    overlapThreshold: salience.overlapThreshold,
    minContentLength: salience.minContentLength,
    maxRepeatErrors: salience.maxRepeatErrors,
  });
}

/** Store one memory, then start the root's auto-sleep if enough new memories have landed
 * (`ctx.callers`). With `salienceGate` the write may be dropped instead (see
 * GatedRememberOptions). */
export async function remember(
  ctx: Context,
  opts: GatedRememberOptions,
): Promise<RememberResult | RememberSkipped>;
export async function remember(ctx: Context, opts: RememberOptions): Promise<RememberResult>;
export async function remember(
  ctx: Context,
  asked: RememberOptions | GatedRememberOptions,
): Promise<RememberResult | RememberSkipped> {
  assertNoSourceMarks(ctx, asked);
  // Next, so a refused write reads no salience rows and never reaches the screen or a review hold.
  const home = asked.personal ? null : await admitProjectWrite(ctx, asked.project ?? null);
  // The caller's own scope passes its checks before the gate's scope can replace it.
  if (home !== null) rememberScope(ctx, asked, false);
  // An open note lands in the gate's scope; a restricted scope the caller named stays.
  const opts =
    home !== null && !isRestrictedScope(asked.scope ?? null) ? { ...asked, scope: home } : asked;
  const scope = rememberScope(ctx, opts, false);
  // The session holds this text, so what hippo saves from it keeps the scope, also when the gate drops the note.
  if (!opts.personal) await notePrivateRead(ctx, [{ scope }]);
  const verdict =
    'salienceGate' in opts && opts.salienceGate ? await salienceVerdict(ctx, opts) : null;
  if (verdict?.decision === 'skip') {
    // The row that holds the text stands for the note; with none, no item can be compared with it.
    if (opts.personal) await notePrivateRead(ctx, [{ scope, id: verdict.sameAs }]);
    return { skipped: { reason: verdict.reason, score: verdict.score } };
  }
  const startedWeak =
    verdict?.decision === 'start_weak'
      ? { reason: verdict.reason, strength: verdict.score }
      : undefined;
  const local = startedWeak
    ? {
        ...opts.local,
        weaken: { strength: startedWeak.strength, halfLifeFactor: WEAK_HALF_LIFE_FACTOR },
      }
    : opts.local;
  const result = await writeRemembered(ctx, { ...opts, local });
  await autoSleepAfterWrite(ctx);
  return startedWeak ? { ...result, startedWeak } : result;
}

/** entryWrites writes the row and its one remember audit row under the caller's subject; a held row goes
 * through the reviewer, which commits its review record in the same transaction. */
async function writeRemembered(
  ctx: ContextWith<never, ReviewGroup>,
  opts: RememberOptions,
): Promise<RememberResult> {
  const reviewer = reviewerOf(ctx);
  const prepared = prepareRemember(ctx, opts, { untrusted: false, holds: reviewer !== undefined });
  const write = { entry: prepared.entry, actor: ctx.actor.subject };
  if (opts.personal) await notePrivateRead(ctx, [prepared.entry]);
  if (reviewer && prepared.quarantine) {
    await reviewer.writeConnectorEntry({ ...write, quarantine: prepared.quarantine });
  } else {
    await ctx.store.entryWrites.writeEntry(write);
    // An importer embeds its rows in batches when it is done.
    if (!opts.local?.embeds && !opts.local?.importer) await indexWritten(ctx, prepared.entry);
  }
  return rememberResult(ctx, prepared);
}

/** On a shared store a private connector row belongs to no repo, so its scope alone says who finds it. */
function withConnectorOrigin(
  ctx: Context,
  opts: ConnectorRememberOptions,
  entry: MemoryEntry,
): MemoryEntry {
  const everyProject =
    opts.project === undefined && sharedStoreOf(ctx) && isRestrictedScope(opts.scope);
  return everyProject ? { ...entry, originProject: '' } : entry;
}

/** A missing, broken or future date gives way to the import's time. The last retrieval stays there too, so
 * an old text does not arrive already faded. */
function withSourceDates(
  entry: MemoryEntry,
  dates: ConnectorRememberOptions['sourceDates'],
): MemoryEntry {
  const at = (iso: string | undefined) => {
    const ms = Date.parse(iso ?? '');
    return ms < Date.parse(entry.created) ? new Date(ms).toISOString() : entry.created;
  };
  return {
    ...entry,
    created: at(dates?.written ?? dates?.changed),
    validFrom: at(dates?.changed ?? dates?.written),
  };
}

export async function rememberUntrusted(
  ctx: ContextWith<'connectorWrites'>,
  opts: ConnectorRememberOptions,
): Promise<RememberResult> {
  const prepared = prepareRemember(ctx, opts, { untrusted: true, holds: true });
  const write =
    opts.write ?? ((w: ConnectorWrite) => ctx.store.connectorWrites.writeConnectorEntry(w));
  const written = await write({
    entry: withSourceDates(withConnectorOrigin(ctx, opts, prepared.entry), opts.sourceDates),
    actor: ctx.actor.subject,
    event: opts.event,
    quarantine: prepared.quarantine,
  });
  await autoSleepAfterWrite(ctx);
  return rememberResult(ctx, prepared, written);
}
