import {
  assertNoZeroByte,
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '../errors/api-errors.js';
import { MAX_ID_LEN } from '../util/limits.js';
import type { MemoryEntry } from '../memory/entry.js';
import type { Role } from './role.js';
import { isQuarantineScope, QUARANTINE_SCOPE_PREFIX } from '../memory/liveness.js';
import { isPersonalScope } from '../util/same-text.js';
import {
  CONNECTOR_SOURCE_TAGS,
  FILE_ORIGIN_TAG,
  UNTRUSTED_ORIGIN_TAG,
} from '../util/trust-tags.js';
import { hadZeroByte, hasZeroByte } from '../util/zero-byte.js';

export { isPersonalScope };

export { CONNECTOR_SOURCE_TAGS, UNTRUSTED_ORIGIN_TAG };

export { isQuarantineScope, QUARANTINE_SCOPE_PREFIX };

/** The scope of a row whose source is closed or not known. No source answers for it, so nothing opens it. */
export const CLOSED_SCOPE = 'unknown:legacy';

/**
 * Literal scopes excluded from recall by default-deny when the caller passes no `scope`; read by
 * the SQL clause in `listSearchRows` and by `passesScopeFilterForRecall`. Invariant: never empty,
 * or quarantine scopes would pass both paths silently (the module-load assertion below pins this).
 */
export const RECALL_DEFAULT_DENY_SCOPES = [CLOSED_SCOPE] as const;

/**
 * @internal Runtime guard against blanking a load-bearing literal array; `as const` arrays widen
 *   via `readonly T[]` at the call site, so the empty case is reachable and testable. */
export function assertNonEmpty<T>(arr: readonly T[], name: string): void {
  if (arr.length === 0) {
    throw new Error(`${name} cannot be empty — would silently allow quarantine scopes`);
  }
}

assertNonEmpty(RECALL_DEFAULT_DENY_SCOPES, 'RECALL_DEFAULT_DENY_SCOPES');

/**
 * Source-agnostic private-scope detector: private means `<lowercase-source>:private:<rest>`
 * (`slack:private:Cabc`; not `slack:public:x`, null, '', 'private:foo'). The single source of truth
 * for api.recall, the MCP server, the CLI and search-both.ts, so connector work cannot drift.
 */
export const PRIVATE_SCOPE_RE = /^[a-z][a-z0-9_-]*:private:/;

function isScopeString(value: string | null | undefined): value is string {
  return typeof value === 'string';
}

/** True when `scope` matches the `<source>:private:*` shape. */
export function isPrivateScope(scope: string | null | undefined): boolean {
  if (!isScopeString(scope)) return false;
  return PRIVATE_SCOPE_RE.test(scope);
}

/** How the Slack and GitHub connectors name the scope of a public channel or repository. */
export const PUBLIC_CONNECTOR_SCOPE_PREFIXES: readonly string[] = [
  'slack:public:',
  'github:public:',
];

export function isPublicConnectorScope(scope: string | null | undefined): boolean {
  return isScopeString(scope) && PUBLIC_CONNECTOR_SCOPE_PREFIXES.some((p) => scope.startsWith(p));
}

const CONNECTOR_REF_PREFIXES: readonly string[] = ['slack://', 'github://'];

/** Asks for kind, ref and tag: a person can type the tag, or name the message a note came from. */
export function isConnectorRow({
  kind,
  artifactRef,
  tags,
}: Pick<MemoryEntry, 'kind' | 'artifactRef' | 'tags'>): boolean {
  return (
    kind === 'raw' &&
    CONNECTOR_REF_PREFIXES.some((prefix) => artifactRef?.startsWith(prefix)) &&
    CONNECTOR_SOURCE_TAGS.some((tag) => tags.includes(tag))
  );
}

/** What a member's flagged row in a shared scope carries: held for review on a store that reviews, else kept;
 * either way it prints framed. */
export const INSTRUCTION_LIKE_TAG = 'instruction-like';

/** Each tag that makes a row print framed. The connector ones frame rows written before
 * UNTRUSTED_ORIGIN_TAG too. */
export const UNTRUSTED_TAGS: readonly string[] = [
  UNTRUSTED_ORIGIN_TAG,
  FILE_ORIGIN_TAG,
  INSTRUCTION_LIKE_TAG,
  ...CONNECTOR_SOURCE_TAGS,
];

interface ProjectRow {
  readonly originProject?: string | null;
  readonly scope?: string | null;
  readonly tags?: readonly string[];
}

/** A public connector row names no project, so this rule alone brings it into a project's recall. */
export function comesByPublicRule(row: ProjectRow): boolean {
  if (row.originProject != null || !isPublicConnectorScope(row.scope)) return false;
  return CONNECTOR_SOURCE_TAGS.some((tag) => row.tags?.includes(tag) === true);
}

export const PERSONAL_SCOPE_PREFIX = 'personal:private:';
// The scope must fit the 256-character scope caps, so the owner gets what the prefix leaves.
export const PERSONAL_OWNER_MAX = MAX_ID_LEN - PERSONAL_SCOPE_PREFIX.length;

/** `onlyYou` on a row no one else is shown. */
export function onlyYouField(scope: string | null | undefined): { onlyYou?: true } {
  return isPersonalScope(scope) ? { onlyYou: true } : {};
}

const REVIEW_PREFIX_RE = new RegExp(`^${QUARANTINE_SCOPE_PREFIX}`, 'i');

/** The scope without the review prefix, so a held personal row still counts as personal. */
const homeOf = (scope: string | null): string | null =>
  scope?.replace(REVIEW_PREFIX_RE, '') ?? null;

/** Scope a quarantined memory is stored under; matches PRIVATE_SCOPE_RE so every default-deny
 * site hides it. */
export function quarantineScopeFor(original: string | null): string {
  return `${QUARANTINE_SCOPE_PREFIX}${original ?? 'unscoped'}`;
}

/** Recall scope filter: 'default-deny' (exclude RECALL_DEFAULT_DENY_SCOPES), 'exact' (scope =
 * value), 'default-deny-or-exact' (both; CLI `--scope`); a store's reads apply it as data. */
export type RecallScopeFilter =
  | { mode: 'default-deny'; ownScope?: string; grants?: readonly string[] }
  | { mode: 'exact'; value: string }
  | { mode: 'default-deny-or-exact'; value: string; ownScope?: string };

export function recallScopeFilter(
  requestedScope: string | undefined,
  mode: 'exact' | 'additive',
  ownScope?: string,
  grants?: readonly string[],
): RecallScopeFilter {
  if (!requestedScope || (mode === 'additive' && isPersonalScope(homeOf(requestedScope)))) {
    return mode === 'exact' && grants !== undefined && grants.length > 0
      ? { mode: 'default-deny', ownScope, grants }
      : { mode: 'default-deny', ownScope };
  }
  return mode === 'additive'
    ? { mode: 'default-deny-or-exact', value: requestedScope, ownScope }
    : { mode: 'exact', value: requestedScope };
}

/** What an agent listens for. It understands any words, and hippo knows only some. */
export const PRIVATE_WISH =
  'the person says, in any words, that something is only for them or that somebody must not know it';

/** The caller's own personal scope, or null when it has no owner that can hold one. */
export function personalScopeOf(actor: { owner?: string } | undefined): string | null {
  const owner = actor?.owner;
  if (!owner || owner.length > PERSONAL_OWNER_MAX || /\p{Cc}/u.test(owner)) return null;
  return `${PERSONAL_SCOPE_PREFIX}${owner}`;
}

/** Refuses a client-sent `personal:` scope, which only the server stamps, from the caller's owner,
 * and one that would not read back whole. */
export function assertClientScope(scope: string | null | undefined): void {
  assertNoZeroByte('scope', scope);
  if (isScopeString(scope) && /^personal:/i.test(scope)) {
    throw new BadRequestError(`scope ${scope} is reserved: the server sets personal scopes itself`);
  }
}

/** The personal half of readerReaches alone: any non-personal scope, or the caller's own
 * personal one, held for review or not. */
export function ownScopeTouches(ownScope: string | null, scope: string | null): boolean {
  const home = homeOf(scope);
  return !isPersonalScope(home) || home === ownScope;
}

/** JS half of the recall default-deny rule (SQL half: `listSearchRows`). A non-empty `requested`
 * needs an exact match; otherwise `<source>:private:*` and `RECALL_DEFAULT_DENY_SCOPES` buckets are
 * denied, while null, public scopes, the caller's `ownScope` and each scope in `grants`
 * (scopeGranted) pass.
 */
export function passesScopeFilterForRecall(
  scope: string | null,
  requested: string | undefined,
  ownScope?: string | null,
  grants?: readonly string[],
): boolean {
  if (requested !== undefined && requested !== '') {
    return scope === requested;
  }
  return (
    !isRestrictedScope(scope) ||
    (ownScope != null && scope === ownScope) ||
    scopeGranted(grants, scope)
  );
}

/**
 * CLI `--scope` variant: an explicit `--scope X` UNLOCKS scope X on top of the default-admitted set
 * rather than narrowing to X (api.recall keeps 'exact'). Includes private/quarantine scopes (owner
 * access); a named personal scope never unlocks: the CLI has no caller identity.
 */
export function passesCliRecallScopeFilter(
  scope: string | null,
  requested: string | undefined,
): boolean {
  if (
    requested !== undefined &&
    requested !== '' &&
    !isPersonalScope(homeOf(requested)) &&
    scope === requested
  ) {
    return true;
  }
  return passesScopeFilterForRecall(scope, undefined);
}

/** Thrown when a caller requests a scope its role may not read; the HTTP layer maps it to 403. */
export class ScopeForbiddenError extends ForbiddenError {
  readonly scope: string;

  constructor(scope: string) {
    // A personal scope has one reader, so no admin key or grant is offered for it.
    super(
      isPersonalScope(homeOf(scope))
        ? `scope ${scope} is personal: only its owner can use it, and no role or grant changes that`
        : `scope ${scope} requires admin role or a grant: use an admin key, or ask an admin for a grant`,
    );
    this.name = 'ScopeForbiddenError';
    this.scope = scope;
  }
}

/**
 * True for scopes default-deny hides (`<source>:private:*` and the quarantine buckets); naming
 * one explicitly unlocks it, so naming one needs authorization. */
export function isRestrictedScope(scope: string | null | undefined): boolean {
  if (!isScopeString(scope)) return false;
  // What a program meant by a scope with such a byte is unknown, and ':private:' can follow it.
  if (hadZeroByte(scope)) return true;
  // SAFETY: RECALL_DEFAULT_DENY_SCOPES is a readonly tuple of string literals; widening the array
  // lets .includes() take any scope. `:private:` anywhere, any case, matches the SQL default-deny
  // in the adapter's search-rows.ts, so JS never admits what SQL hides.
  return (
    isPrivateScope(scope) ||
    /:private:/i.test(scope) ||
    (RECALL_DEFAULT_DENY_SCOPES as readonly string[]).includes(scope)
  );
}

/** A team's private rows may be shared to a wider scope; every other restricted row stays put. */
export function isPromotionSource({ scope }: { readonly scope?: string | null }): boolean {
  return !isRestrictedScope(scope) || (scope ?? '').startsWith('team:private:');
}

/**
 * Throws BadRequestError for a scope no key can be granted or ungranted: a scope over 256
 * characters, a personal scope and a padded one on `'grant'` only (an ungrant takes the text as
 * stored, so an older grant can still be removed), and any scope that is not restricted on both.
 * The check `POST /v1/auth/keys/:id/grants` runs, for an add-on that grants scopes of its own.
 */
export function assertGrantableScope(scope: string, op: 'grant' | 'ungrant'): void {
  if (op === 'grant' && scope.length > MAX_ID_LEN) {
    throw new BadRequestError(`scope exceeds ${MAX_ID_LEN}-character cap`);
  }
  if (op === 'grant' && /^personal:/i.test(homeOf(scope) ?? '')) {
    throw new BadRequestError(
      `${scope} is a personal scope: only its owner reads it, and no grant can change that`,
    );
  }
  if (op === 'grant') assertNoZeroByte('scope', scope);
  if (op === 'grant' && scope !== scope.trim()) {
    throw new BadRequestError('scope must not start or end with a space');
  }
  if (!isRestrictedScope(scope)) {
    throw new BadRequestError(
      `${scope} is not a restricted scope; it is already readable by default`,
    );
  }
}

/** The identity a scope check runs against: a role, any scope grants, and the person who owns
 * the key. */
export interface ScopeActor {
  role: Role;
  scopes?: readonly string[];
  /** Restricted scopes whose held rows a member may decide. Unused for admin actors. */
  reviewScopes?: readonly string[];
  owner?: string;
  /** The holder of server.key, who owns the store files. */
  localKey?: true;
}

/** A caller as a store's write by id receives it: its own personal scope, its role, its
 * restricted-scope grants and the person behind its key, who may change the team rows they own. */
export interface ScopeReader {
  readonly ownScope: string | null;
  readonly role: ReaderRole;
  readonly grants?: readonly string[];
  readonly owner?: string;
  readonly localKey?: true;
}

/** The roles a store port tells apart: a viewer reads what a member reads. */
export type ReaderRole = 'admin' | 'member';

/** The actor a store port takes, with the viewer already folded into member. */
export type StoreActor = ScopeActor & { readonly role: ReaderRole };

function readerRoleOf(actor: ScopeActor): ReaderRole {
  // Every by-id write sits behind an editor-level gate, so only admin reads wider.
  return actor.role === 'admin' ? 'admin' : 'member';
}

export function storeActorOf(actor: ScopeActor): StoreActor {
  return { ...actor, role: readerRoleOf(actor) };
}

export function scopeReaderOf(actor: ScopeActor): ScopeReader {
  const role = readerRoleOf(actor);
  const reader: ScopeReader = { ownScope: personalScopeOf(actor), role };
  const withGrants = actor.scopes === undefined ? reader : { ...reader, grants: actor.scopes };
  const withOwner = actor.owner ? { ...withGrants, owner: actor.owner } : withGrants;
  return actor.localKey ? { ...withOwner, localKey: true } : withOwner;
}

/** A member's read grant on a scope: exact, and never on a personal scope. */
export function scopeGranted(grants: readonly string[] | undefined, scope: string | null): boolean {
  if (scope === null || hasZeroByte(scope) || isPersonalScope(homeOf(scope))) return false;
  return (grants ?? []).includes(scope);
}

/** Personal rows answer to their owner alone: role and grants never open one. Else admin reads
 * all; a member needs an exact grant on a restricted scope. A null scope reads. */
export function readerReaches(reader: ScopeReader, scope: string | null): boolean {
  if (!ownScopeTouches(reader.ownScope, scope)) return false;
  if (isPersonalScope(scope) || reader.role === 'admin' || !isRestrictedScope(scope)) return true;
  return scopeGranted(reader.grants, scope);
}

/** Where a row sits and who it records as its writer: the owner remember stamped, which a member
 * key can only set to its own. */
export interface WrittenRow {
  readonly scope: string | null;
  readonly owner: string | null;
}

/** Owner stamped on typed messages when the CLI saves a chat without an actor. */
export const LOCAL_MESSAGE_OWNER = 'user:local';

/** Within reach, the local key may also change rows saved locally with or without a writer. */
export function readerMayChange(reader: ScopeReader, row: WrittenRow): boolean {
  if (!readerReaches(reader, row.scope)) return false;
  if (isPersonalScope(row.scope) || reader.role === 'admin') return true;
  if (reader.localKey && (row.owner === null || row.owner === LOCAL_MESSAGE_OWNER)) return true;
  return Boolean(reader.owner) && row.owner === reader.owner;
}

/** A row the reader reaches but may not act on is a 403 naming the key that can, since the caller
 * already sees the row; absent and out of reach share one 404 so neither leaks. */
function assertRowRight(
  reader: ScopeReader,
  row: WrittenRow | undefined,
  id: string,
  missing: string,
  verb: 'change' | 'copy',
): asserts row is WrittenRow {
  if (!row || !readerReaches(reader, row.scope)) throw new NotFoundError(missing);
  const openRowCopy = verb === 'copy' && !isRestrictedScope(row.scope);
  if (openRowCopy || readerMayChange(reader, row)) return;
  const fix =
    row.owner === null
      ? `records no writer: ${verb} it with an admin key`
      : `was written by someone else: ${verb} it with the key that wrote it or an admin key`;
  throw new ForbiddenError(`memory ${id} ${fix}`);
}

/** The right to forget, archive, supersede or pin a row; see assertRowRight. */
export function assertWriteRight(
  reader: ScopeReader,
  row: WrittenRow | undefined,
  id: string,
  missing: string,
): asserts row is WrittenRow {
  assertRowRight(reader, row, id, missing, 'change');
}

/** Promote and share keep a restricted row's scope on the global copy, so a read grant is not
 * enough to copy one: only an admin or the member who owns the row. */
export function assertCopyRight(
  reader: ScopeReader,
  row: WrittenRow | undefined,
  id: string,
  missing: string,
): asserts row is WrittenRow {
  assertRowRight(reader, row, id, missing, 'copy');
}

/** A by-id write's target as a reader: with no role it reads as a member key, so it fails closed
 * on restricted rows. */
export function targetReader(
  target: Omit<ScopeReader, 'role'> & { readonly role?: ScopeReader['role'] },
): ScopeReader {
  return { ...target, role: target.role ?? 'member' };
}

/** The read rule recall, the graph and every by-id write share, on a request's actor. */
export function canReadScope(actor: ScopeActor, scope: string | null): boolean {
  return readerReaches(scopeReaderOf(actor), scope);
}

/** Whether the caller has any part of the review queue. */
export function mayReview(actor: ScopeActor): boolean {
  if (actor.role === 'admin') return true;
  return actor.role === 'member' && (actor.reviewScopes ?? []).length > 0;
}

/** Whether the caller decides a held row of this original scope. A member needs the read too, and
 * never decides an open row: its approval shows the text to the whole tenant. */
export function reviewerReaches(actor: ScopeActor, scope: string | null): boolean {
  if (!canReadScope(actor, scope)) return false;
  if (actor.role === 'admin') return true;
  return isRestrictedScope(scope) && scopeGranted(actor.reviewScopes, scope);
}

/** Authorize an explicitly requested scope before any read honours it (member scope grants). */
export function assertScopeRequestAllowed(actor: ScopeActor, requested: string | undefined): void {
  if (requested === undefined || requested === '') return;
  if (canReadScope(actor, requested)) return;
  throw new ScopeForbiddenError(requested);
}

export function recallGrantsOf(actor: ScopeActor): readonly string[] | undefined {
  if (actor.role === 'admin') return undefined;
  const grants = [...new Set(actor.scopes ?? [])].filter(
    (scope) => isRestrictedScope(scope) && !isPersonalScope(homeOf(scope)),
  );
  return grants.length > 0 ? grants : undefined;
}

/** Scope a derived row keeps from one source: the restricted scope itself, else null. */
export function derivationScope(scope: string | null | undefined): string | null {
  return isRestrictedScope(scope) ? (scope ?? null) : null;
}

/** The one derivation scope shared by every source, or `{ ok: false }` when two disagree, so the caller skips the
 *  derived row instead of under-scoping it. */
export function commonDerivationScope(
  scopes: readonly (string | null | undefined)[],
): { ok: true; scope: string | null } | { ok: false } {
  let common: string | null = null;
  let seen = false;
  for (const raw of scopes) {
    const scope = derivationScope(raw);
    if (!seen) {
      common = scope;
      seen = true;
    } else if (scope !== common) {
      return { ok: false };
    }
  }
  return { ok: true, scope: common };
}

/** Map-partition key for consolidate/dag/dedup producers: tenant + derivation scope + origin project, so a derived row
 *  never blends two restricted scopes, a mixed pair, or two projects. */
export function derivationPartitionKey(
  tenantId: string,
  scope: string | null | undefined,
  origin: string | null | undefined,
): string {
  // unstamped, unknown and named never share a bucket
  const project = origin === undefined ? '\u0002' : (origin ?? '\u0001');
  return `${tenantId}\u0000${derivationScope(scope) ?? ''}\u0000${project}`;
}
