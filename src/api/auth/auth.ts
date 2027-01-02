import { BadRequestError, ForbiddenError, NotFoundError } from '../../base/errors/api-errors.js';
import { assertGrantableScope } from '../../base/scope/recall-scope.js';
import { canWrite, VIEWER_REFUSAL } from '../../base/scope/role.js';
import {
  DEFAULT_KEY_TTL_DAYS,
  keyMaker,
  keyOwner,
  madeBy,
  mintApiKey,
} from '../../base/scope/api-key.js';
import type { KeysetPosition } from '../../base/util/keyset.js';
import type { KeyMint, SelfKeyMint, RequiredStore } from '../../base/ports/store.js';
import type { ApiKeyOwner, ApiKeyRecord } from '../../base/ports/store/types.js';
import { DAY_MS } from '../../base/util/time.js';
import { ALL_TENANTS } from '../../base/util/tenant.js';
import { requireHostAdmin, type Actor, type Context, type EntryContext } from '../types.js';
import type {
  ApiKeyListItem,
  ApiKeyListRow,
  ListApiKeysOptions,
  NewApiKey,
} from '../../base/ports/store/keys.js';
import { MAX_TTL_DAYS } from '../../base/util/limits.js';

const API_KEY_SUBJECT = 'api_key:';

/** The key id an API-key actor's subject names, or null for any other actor. */
function keyIdOfSubject(subject: string): string | null {
  return subject.startsWith(API_KEY_SUBJECT) ? subject.slice(API_KEY_SUBJECT.length) : null;
}

export interface AuthCreateOptions {
  label?: string;
  /** Defaults to `'member'`, which admin-gated routes such as `POST /v1/sleep` refuse; an admin
   * key has to be asked for by name. */
  role?: 'admin' | 'member';
  /** Days until the key expires: above 0 and at most MAX_TTL_DAYS. Defaults to
   * DEFAULT_KEY_TTL_DAYS. */
  ttlDays?: number;
  /** True mints a key that never expires, which has to be asked for by name; refused together
   * with `ttlDays`, and to a caller who came in through a sign-in. */
  noExpiry?: boolean;
}

export interface AuthCreateResult {
  keyId: string;
  plaintext: string;
  tenantId: string;
  /** The role bound to the new key (admin | member). */
  role: 'admin' | 'member';
  /** ISO time the key stops working; null for a key that never expires. */
  expiresAt: string | null;
}

/** Mints a key always bound to `ctx.tenantId`; opts cannot override the tenant, or tenant A
 * could mint a key for tenant B. Admin only (ForbiddenError otherwise), and a key never outranks
 * its minter: a resolver admin is tenant-only, so it mints members. */
export async function authCreate(ctx: Context, opts: AuthCreateOptions): Promise<AuthCreateResult> {
  // The key and its auth_create row commit together on every store, so a failed audit write leaves
  // no key.
  const keyWrites = ctx.store.keyWrites;
  const { plaintext, mint } = adminKeyMint(ctx, opts);
  await keyWrites.changeApiKey('create', mint);
  return createResult(mint, plaintext);
}

/** What a mint stores, and the plaintext only its caller sees. */
interface KeyMintPlan<M extends KeyMint> {
  readonly plaintext: string;
  readonly mint: M;
}

type KeyFields = Pick<NewApiKey, 'label' | 'role' | 'ownerSubject' | 'expiresAt'>;

interface MintedKeyRow<F extends KeyFields> {
  readonly plaintext: string;
  readonly key: NewApiKey & F;
}

/** A key row in the caller's tenant, made here so only its hash ever reaches a store. */
function newKey<F extends KeyFields>(ctx: Context, fields: F): MintedKeyRow<F> {
  const { keyId, plaintext, keyHash } = mintApiKey();
  return {
    plaintext,
    key: {
      ...fields,
      keyId,
      keyHash,
      tenantId: ctx.tenantId,
      createdAt: ctx.infra.clock().toISOString(),
    },
  };
}

export { DEFAULT_KEY_TTL_DAYS };

export { MAX_TTL_DAYS };

/** A 400, not a RangeError, since the caller of the mint chose these. */
function mintExpiry(ctx: Context, { ttlDays, noExpiry }: AuthCreateOptions): string | null {
  if (noExpiry && ttlDays !== undefined) {
    throw new BadRequestError('send ttlDays or noExpiry, not both');
  }
  // The sign-in can end at any time, and a key it made must not outlive it for good.
  if (noExpiry && ctx.actor.viaAuthResolver) {
    throw new BadRequestError('a key made through a sign-in needs an end date: send ttlDays');
  }
  if (noExpiry) return null;
  const days = ttlDays ?? DEFAULT_KEY_TTL_DAYS;
  if (!Number.isFinite(days) || days <= 0 || days > MAX_TTL_DAYS) {
    throw new BadRequestError(`ttlDays must be above 0 and at most ${MAX_TTL_DAYS}`);
  }
  return new Date(ctx.infra.clock().getTime() + days * DAY_MS).toISOString();
}

export function assertKeyMinter(ctx: Context, opts: AuthCreateOptions): void {
  if (ctx.actor.role !== 'admin') {
    throw new ForbiddenError('Only an admin key can create API keys');
  }
  if (ctx.actor.viaAuthResolver && opts.role === 'admin') {
    throw new ForbiddenError('A key minted through the auth resolver can only be a member key');
  }
}

export function adminKeyMint(ctx: Context, opts: AuthCreateOptions): KeyMintPlan<KeyMint> {
  assertKeyMinter(ctx, opts);
  const role = opts.role ?? 'member';
  const label = opts.label ?? null;
  const expiresAt = mintExpiry(ctx, opts);
  // The key may go to somebody else, so the maker is kept apart from the person a key acts as.
  const { plaintext, key: unmade } = newKey(ctx, { label, role, ownerSubject: null, expiresAt });
  const key = ctx.actor.viaAuthResolver
    ? { ...unmade, ownerSubject: madeBy(unmade.keyId, ctx.actor.subject) }
    : unmade;
  // The plaintext is NEVER logged; the audit row carries what the key can do and for how long,
  // keyId is non-secret.
  return {
    plaintext,
    mint: { key, actor: ctx.actor.subject, metadata: { label, role, expiresAt } },
  };
}

export function createResult({ key }: KeyMint, plaintext: string): AuthCreateResult {
  return {
    keyId: key.keyId,
    plaintext,
    tenantId: key.tenantId,
    role: key.role,
    expiresAt: key.expiresAt,
  };
}

export interface AuthCreateSelfOptions {
  label?: string;
  /** Days until the new key expires. */
  ttlDays: number;
  /** Live self-minted keys one subject may hold; minting past it revokes the oldest. */
  perSubject: number;
}

export interface AuthCreateSelfResult extends AuthCreateResult {
  /** ISO time the key stops working. */
  expiresAt: string;
}

/** A RangeError, not a 4xx, since the operator's config sets these; the ttl ceiling keeps
 * toISOString in range and a departed user's key short-lived. */
function assertSelfMintOpts({ ttlDays, perSubject }: AuthCreateSelfOptions): void {
  if (!Number.isFinite(ttlDays) || ttlDays <= 0 || ttlDays > MAX_TTL_DAYS) {
    throw new RangeError(
      `authCreateSelf: ttlDays must be above 0 and at most ${MAX_TTL_DAYS}, got ${String(ttlDays)}`,
    );
  }
  if (!Number.isInteger(perSubject) || perSubject < 1) {
    throw new RangeError(
      `authCreateSelf: perSubject must be a whole number of at least 1, got ${String(perSubject)}`,
    );
  }
}

/** Mint a member key for the editor or admin an auth resolver vouched for (a viewer is refused); the binary
 * floor, the cap's revokes, the mint and its audit rows commit or fail together. */
export async function authCreateSelf(
  ctx: Context,
  opts: AuthCreateSelfOptions,
): Promise<AuthCreateSelfResult> {
  const keyWrites = ctx.store.keyWrites;
  const { plaintext, mint } = selfKeyMint(ctx, opts);
  await keyWrites.changeApiKey('create_self', mint);
  return selfResult(mint, plaintext);
}

function selfKeyMint(ctx: Context, opts: AuthCreateSelfOptions): KeyMintPlan<SelfKeyMint> {
  if (!ctx.actor.viaAuthResolver) {
    throw new ForbiddenError(
      'Only a caller signed in through the auth resolver can mint its own key',
    );
  }
  if (!canWrite(ctx.actor.role)) throw new ForbiddenError(VIEWER_REFUSAL);
  assertSelfMintOpts(opts);
  const { subject } = ctx.actor;
  const label = opts.label ?? null;
  const expiresAt = new Date(ctx.infra.clock().getTime() + opts.ttlDays * DAY_MS).toISOString();
  // Not destructured: a binding pattern makes TypeScript infer F as KeyFields and lose
  // ownerSubject's string type.
  const made = newKey(ctx, { label, role: 'member', ownerSubject: subject, expiresAt });
  // Same op and actor as an admin mint, so a lookup by audit row finds this key too.
  return {
    plaintext: made.plaintext,
    mint: {
      key: made.key,
      actor: subject,
      metadata: { label, role: 'member', self: true, expiresAt },
      perSubject: opts.perSubject,
    },
  };
}

function selfResult({ key }: SelfKeyMint, plaintext: string): AuthCreateSelfResult {
  return {
    keyId: key.keyId,
    plaintext,
    tenantId: key.tenantId,
    role: 'member',
    expiresAt: key.expiresAt,
  };
}

/** A key as a list shows it. */
export interface ListedApiKey extends ApiKeyListItem {
  /** The signed-in person who made the key, for themselves or for somebody else; null for a key made
   * with the CLI, with another key, or over POST before hippo kept the maker. */
  maker: string | null;
}

function listed(key: ApiKeyListItem): ListedApiKey {
  return { ...key, ownerSubject: keyOwner(key.ownerSubject), maker: keyMaker(key.ownerSubject) };
}

type ListedApiKeyRow = ApiKeyListRow & { key: ListedApiKey };

type KeyListOptions = { active: boolean; limit?: number; after?: KeysetPosition };

/** One page of the caller's tenant's keys, newest first, with the row ids a next-page cursor is
 * built from. */
export async function authListRows(ctx: Context, opts: KeyListOptions): Promise<ListedApiKeyRow[]> {
  const rows = await listRows(ctx, ctx.store, opts);
  return rows.map((row) => ({ ...row, key: listed(row.key) }));
}

/** Every tenant's keys in the store, live ones only unless `active` is false; the host's own
 * view, so the host admin only. */
export async function authListAllTenants(ctx: Context, active: boolean): Promise<ListedApiKey[]> {
  requireHostAdmin(ctx, "Listing every tenant's keys");
  const rows = await ctx.store.keyWrites.listApiKeys({ active, tenantId: ALL_TENANTS });
  return rows.map((row) => listed(row.key));
}

async function listRows(
  ctx: Context,
  store: RequiredStore,
  opts: KeyListOptions,
): Promise<ApiKeyListRow[]> {
  const keyWrites = store.keyWrites;
  const keyId = memberKeyIdOf(ctx.actor);
  const record = keyId === null ? undefined : await store.findApiKey(keyId);
  const filter = memberListFilter(ctx.actor, keyOwner(record?.ownerSubject));
  return filter === null
    ? []
    : keyWrites.listApiKeys({ ...opts, tenantId: ctx.tenantId, ...filter });
}

/** The key id of a member API key caller, whose owner decides what it lists; null for any other
 * caller. */
function memberKeyIdOf(actor: Actor): string | null {
  return actor.role === 'admin' || actor.viaAuthResolver ? null : keyIdOfSubject(actor.subject);
}

/** A member sees only the keys its person minted, or just its own key when that has no owner; an
 * admin sees the whole tenant; null means no keys. */
function memberListFilter(
  actor: Actor,
  owner: string | null | undefined,
): Pick<ListApiKeysOptions, 'ownerSubject' | 'keyId'> | null {
  if (actor.role === 'admin') return {};
  if (actor.viaAuthResolver) return { ownerSubject: actor.subject };
  const keyId = memberKeyIdOf(actor);
  if (keyId === null) return null;
  return owner ? { ownerSubject: owner } : { keyId };
}

/** Throws unless `ctx` may revoke `keyId`; a member gets one answer for a missing, foreign or
 * unowned key, so it cannot probe key ids. */
function assertMayRevoke(
  ctx: EntryContext,
  keyId: string,
  row: ApiKeyOwner | undefined,
): asserts row is ApiKeyOwner {
  const { actor } = ctx;
  if (
    actor.role !== 'admin' &&
    actor.viaAuthResolver &&
    (row?.tenantId !== ctx.tenantId || row.ownerSubject !== actor.subject)
  ) {
    throw new ForbiddenError('A caller below admin can revoke only the keys it minted');
  }
  // Cross-tenant access denied: same message as missing key, no info leak.
  if (!row || row.tenantId !== ctx.tenantId) {
    throw new NotFoundError(`Unknown key_id: ${keyId}`);
  }
  if (actor.viaAuthResolver && row.role === 'admin') {
    throw new ForbiddenError(
      'A caller signed in through an auth resolver cannot revoke an admin key',
    );
  }
}

export interface AuthRevokeResult {
  ok: true;
  revokedAt: string;
}

/** Revoke a key in the caller's tenant: a member API key may revoke only itself, a resolver member only the keys it
 *  minted.
 *  The revoke and its auth_revoke row commit together on any store, so a failed audit write leaves the key live. */
export async function authRevoke(ctx: Context, keyId: string): Promise<AuthRevokeResult> {
  const store = ctx.store;
  assertMemberKeyRevokesSelf(ctx, keyId);
  const record = await store.findApiKey(keyId);
  assertMayRevoke(ctx, keyId, keyOwnerOf(record));
  const revoke = {
    tenantId: ctx.tenantId,
    keyId,
    actor: ctx.actor.subject,
    at: ctx.infra.clock().toISOString(),
  };
  return { ok: true, revokedAt: await store.keyWrites.changeApiKey('revoke', revoke) };
}

function assertMemberKeyRevokesSelf(ctx: EntryContext, keyId: string): void {
  if (
    ctx.actor.role !== 'admin' &&
    !ctx.actor.viaAuthResolver &&
    keyIdOfSubject(ctx.actor.subject) !== keyId
  ) {
    throw new ForbiddenError('A member key can revoke only itself');
  }
}

function keyOwnerOf(record: ApiKeyRecord | null): ApiKeyOwner | undefined {
  return record
    ? {
        tenantId: record.tenantId,
        revokedAt: record.revokedAt,
        role: record.role,
        ownerSubject: record.ownerSubject ?? null,
      }
    : undefined;
}

/** The tenant that owns `keyId`, or undefined for an unknown key. Host admin only: it reads
 * across tenants, so the local CLI can run revoke and grant in the key's own tenant. */
export async function authKeyTenant(ctx: Context, keyId: string): Promise<string | undefined> {
  if (!ctx.actor.hostAdmin) {
    throw new ForbiddenError('Only the host admin can look up a key across tenants');
  }
  return (await ctx.store.findApiKey(keyId))?.tenantId;
}

/** Shared result shape for authGrant/authUngrant, named per the file's oxlint anti-slop rule. */
export interface AuthGrantResult {
  ok: true;
}

/** Grant `keyId` read access to one restricted `scope`. Admin only. */
export async function authGrant(
  ctx: Context,
  keyId: string,
  scope: string,
): Promise<AuthGrantResult> {
  return changeGrant(ctx, keyId, scope, 'auth_grant');
}

/** Revoke `keyId`'s grant on `scope`. Same authorization and lookup rules as authGrant. */
export async function authUngrant(
  ctx: Context,
  keyId: string,
  scope: string,
): Promise<AuthGrantResult> {
  return changeGrant(ctx, keyId, scope, 'auth_ungrant');
}

async function changeGrant(
  ctx: Context,
  keyId: string,
  scope: string,
  op: 'auth_grant' | 'auth_ungrant',
): Promise<AuthGrantResult> {
  if (ctx.actor.role !== 'admin') {
    throw new ForbiddenError('Only an admin key can change scope grants');
  }
  assertGrantableScope(scope, op === 'auth_grant' ? 'grant' : 'ungrant');
  const change = { tenantId: ctx.tenantId, keyId, scope, op, actor: ctx.actor.subject };
  await ctx.store.keyWrites.changeApiKey('scope', change);

  return { ok: true };
}
