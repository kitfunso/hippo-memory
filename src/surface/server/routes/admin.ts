// Admin routes: API keys, quarantine and the audit log.
import {
  DEFAULT_LIST_LIMIT,
  MAX_AUDIT_LIMIT,
  MAX_CONTENT_LEN,
  MAX_ID_LEN,
} from '../../../base/util/limits.js';
import {
  auditPage,
  authCreate,
  authGrant,
  authListRows,
  authRevoke,
  authUngrant,
  quarantineApprove,
  quarantineEdit,
  quarantineList,
  quarantineMerge,
  quarantineReject,
} from '../../../api/index.js';
import { HttpError } from '../../../base/errors/http-errors.js';
import { readBody, sendJson } from '../../http/http-util.js';
import { assertCrossTenantAdmin, recheckContextWithAuth } from '../auth.js';
import { parseCursor } from '../../../api/cursor.js';
import { pageOf, setNextCursorHeader } from '../cursor.js';
import type { AuthedRouteRequest, GroupRequest, RouteParams } from '../types.js';
import {
  getString,
  isSetMember,
  parseJsonBody,
  parseJsonObjectText,
  parseLimitParam,
  requiredString,
  validateIdSegment,
} from '../validation.js';
import { isJsonBoolean, isJsonNumber } from '../../../base/util/json.js';
import { AUDIT_OPS } from '../../../base/records/audit-ops.js';
import type { AuditOp } from '../../../base/records/audit-ops.js';

const VALID_AUDIT_OPS: ReadonlySet<AuditOp> = new Set<AuditOp>(AUDIT_OPS);

// A key mint or grant is a few short fields, so even an authenticated caller gets a small cap and a short
// wait. ServeOptions.mintBodyDeadlineMs overrides the wait for tests only, so a 408 test need not
// sit through it.
const KEY_BODY_MAX_BYTES = 4 * 1024;
const KEY_BODY_DEADLINE_MS = 10_000;

// GET /v1/auth/keys had no limit, so its default page is the cap: a deployment below 1000 keys sees
// no change.
const MAX_AUTH_KEYS_PAGE = 1000;

// POST /v1/auth/keys: mints a key; plaintext is in the response body (the CLI client, not this
// layer, carries the "store this somewhere safe" warning).
export async function handleCreateAuthKey({ req, res, opts }: AuthedRouteRequest): Promise<void> {
  // The dispatch gate authenticated before the body, so an unknown caller costs no read; this
  // recheck runs the resolver right before the mint.
  const raw = await readBody(req, {
    maxBytes: KEY_BODY_MAX_BYTES,
    deadlineMs: opts.mintBodyDeadlineMs ?? KEY_BODY_DEADLINE_MS,
  });
  const ctx = await recheckContextWithAuth(req, opts);
  const body = parseJsonObjectText(raw);
  const labelRaw = getString(body, 'label', MAX_ID_LEN);
  // Optional body.role mirrors the --role CLI flag and is validated strictly: anything but 'admin'|'member' is a 400;
  // authCreate refuses a member caller with a 403.
  const roleRaw = body['role'];
  let role: 'admin' | 'member' | undefined;
  if (roleRaw !== undefined) {
    if (roleRaw !== 'admin' && roleRaw !== 'member') {
      throw new HttpError(400, "role must be 'admin' or 'member'");
    }
    role = roleRaw;
  }
  // A null is a 400 too: a client that serialises an unset field as null must not get a key that
  // never expires.
  const ttlDays = body['ttlDays'];
  if (ttlDays !== undefined && !isJsonNumber(ttlDays)) {
    throw new HttpError(400, 'ttlDays must be a number');
  }
  const noExpiry = body['noExpiry'];
  if (noExpiry !== undefined && !isJsonBoolean(noExpiry)) {
    throw new HttpError(400, 'noExpiry must be true or false');
  }
  // Security: any body `tenantId` is IGNORED; the key is bound to the caller's authenticated
  // tenant, or tenant A could mint a key for tenant B (see authCreate).
  const result = await authCreate(ctx, {
    label: labelRaw,
    role,
    ttlDays,
    noExpiry,
  });
  // The reply carries the key plaintext, so no cache or proxy may keep it.
  res.setHeader('Cache-Control', 'no-store');
  sendJson(res, 200, result);
  return;
}

// GET /v1/auth/keys?active=true&limit=&cursor=: lists keys visible to ctx.tenantId; `active`
// defaults to true, ?active=false includes revoked and expired rows.
export async function handleListAuthKeys({ res, ctx, query }: AuthedRouteRequest): Promise<void> {
  const activeRaw = query.get('active');
  let active = true;
  if (activeRaw !== null) {
    if (activeRaw === 'true') active = true;
    else if (activeRaw === 'false') active = false;
    else throw new HttpError(400, "active must be 'true' or 'false'");
  }
  const limit = parseLimitParam(query.get('limit'), MAX_AUTH_KEYS_PAGE, MAX_AUTH_KEYS_PAGE);
  const after = parseCursor(query.get('cursor'), 'integer', 'integer');
  const rows = await authListRows(ctx, { active, limit: limit + 1, after }, limit);
  const page = pageOf(rows, limit, (r) => ({ key: r.rowId, id: r.rowId }));
  setNextCursorHeader(res, page.nextCursor);
  sendJson(
    res,
    200,
    page.items.map((r) => r.key),
  );
  return;
}

// DELETE /v1/auth/keys/:keyId revokes: missing or cross-tenant keys are 404 (no leak); a member is
// 403 on any key but its own or, via the resolver, those it minted. Returns 200 with the body
// rather than 204 so the caller sees revokedAt.
export async function handleRevokeAuthKey(
  { res, ctx }: AuthedRouteRequest,
  { keyId }: RouteParams,
): Promise<void> {
  validateIdSegment(keyId, 'key id');
  const result = await authRevoke(ctx, keyId);
  sendJson(res, 200, result);
  return;
}

// POST /v1/auth/keys/:keyId/grants {"scope"}: the scope rides in the body, since it holds ':' and
// so cannot sit in the path. authGrant answers the tenant, role and scope-shape errors.
export async function handleGrantAuthKeyScope(
  { req, res, opts }: AuthedRouteRequest,
  { keyId }: RouteParams,
): Promise<void> {
  const raw = await readBody(req, {
    maxBytes: KEY_BODY_MAX_BYTES,
    deadlineMs: opts.mintBodyDeadlineMs ?? KEY_BODY_DEADLINE_MS,
  });
  const ctx = await recheckContextWithAuth(req, opts);
  validateIdSegment(keyId, 'key id');
  const scope = requiredString(parseJsonObjectText(raw), 'scope', { max: MAX_ID_LEN });
  await authGrant(ctx, keyId, scope);
  sendJson(res, 200, { keyId, scope, granted: true });
  return;
}

// DELETE /v1/auth/keys/:keyId/grants?scope=: removes one grant; the same errors as the grant.
export async function handleUngrantAuthKeyScope(
  { res, ctx, query }: AuthedRouteRequest,
  { keyId }: RouteParams,
): Promise<void> {
  validateIdSegment(keyId, 'key id');
  const scope = requiredString({ scope: query.get('scope') }, 'scope', { max: MAX_ID_LEN });
  await authUngrant(ctx, keyId, scope);
  sendJson(res, 200, { keyId, scope, granted: false });
  return;
}

// GET /v1/quarantine?status=&limit=&cursor=&full=1: quarantine review queue. The row's reviewer gate
// answers first, and quarantineList checks the right too.
export async function handleListQuarantine({
  res,
  ctx,
  query,
}: GroupRequest<'quarantine'>): Promise<void> {
  const statusRaw = query.get('status');
  let status: 'pending' | 'approved' | 'rejected' | 'all' = 'pending';
  if (statusRaw !== null) {
    if (
      statusRaw !== 'pending' &&
      statusRaw !== 'approved' &&
      statusRaw !== 'rejected' &&
      statusRaw !== 'all'
    ) {
      throw new HttpError(400, 'status must be one of: pending | approved | rejected | all');
    }
    status = statusRaw;
  }
  const limit = parseLimitParam(query.get('limit'));
  const after = parseCursor(query.get('cursor'), 'string', 'string');
  const fullText = query.get('full') === '1';
  const page = pageOf(
    await quarantineList(ctx, { status, limit: limit + 1, after, fullText, shown: limit }),
    limit,
    (q) => ({
      key: q.quarantinedAt,
      id: q.id,
    }),
  );
  sendJson(res, 200, { quarantine: page.items, next_cursor: page.nextCursor });
  return;
}

// POST /v1/quarantine/:id/approve: admin or scope reviewer; ForbiddenError falls through to mapApiError's 403.
export async function handleApproveQuarantine(
  { res, ctx }: GroupRequest<'quarantine'>,
  { id }: RouteParams,
): Promise<void> {
  validateIdSegment(id, 'memory id');
  const done = await quarantineApprove(ctx, id);
  sendJson(res, 200, { approved: id, ...done });
  return;
}

// POST /v1/quarantine/:id/reject: admin or scope reviewer; ForbiddenError falls through to mapApiError's 403.
export async function handleRejectQuarantine(
  { res, ctx }: GroupRequest<'quarantine'>,
  { id }: RouteParams,
): Promise<void> {
  validateIdSegment(id, 'memory id');
  const report = await quarantineReject(ctx, id);
  sendJson(res, 200, { rejected: id, ...report });
  return;
}

// POST /v1/quarantine/:id/edit {content}: admin or scope reviewer; the text runs the write screen again.
export async function handleEditQuarantine(
  { req, res, ctx }: GroupRequest<'quarantine'>,
  { id }: RouteParams,
): Promise<void> {
  validateIdSegment(id, 'memory id');
  const content = getString(await parseJsonBody(req, ctx), 'content', MAX_CONTENT_LEN);
  if (!content) {
    throw new HttpError(400, 'content is required');
  }
  sendJson(res, 200, await quarantineEdit(ctx, id, content));
  return;
}

// POST /v1/quarantine/:id/merge {into, content}: admin only; the text runs the write screen.
export async function handleMergeQuarantine(
  { req, res, ctx }: GroupRequest<'quarantine'>,
  { id }: RouteParams,
): Promise<void> {
  validateIdSegment(id, 'memory id');
  const body = await parseJsonBody(req, ctx);
  const into = getString(body, 'into', MAX_ID_LEN) ?? '';
  validateIdSegment(into, 'into');
  const content = getString(body, 'content', MAX_CONTENT_LEN);
  if (!content) {
    throw new HttpError(400, 'content is required');
  }
  sendJson(res, 200, await quarantineMerge(ctx, id, into, content));
  return;
}

export async function handleListAudit({ res, ctx, query }: AuthedRouteRequest): Promise<void> {
  const op = auditOpParam(query.get('op'));
  const since = auditSinceParam(query.get('since'));
  const limit = auditLimitParam(query.get('limit'));
  const tenantOverride = query.get('tenant');
  if (tenantOverride !== null && tenantOverride !== '') validateIdSegment(tenantOverride, 'tenant');
  const crossTenant =
    tenantOverride !== null && tenantOverride !== '' && tenantOverride !== ctx.tenantId;
  if (crossTenant) assertCrossTenantAdmin(ctx, '/v1/audit?tenant= for another tenant');
  const effectiveCtx = crossTenant ? { ...ctx, tenantId: tenantOverride } : ctx;
  const page = await auditPage(effectiveCtx, { op, since, limit, cursor: query.get('cursor') });
  setNextCursorHeader(res, page.nextCursor);
  sendJson(res, 200, page.items);
  return;
}

function auditOpParam(raw: string | null): AuditOp | undefined {
  if (raw === null) return undefined;
  if (!isSetMember(VALID_AUDIT_OPS, raw)) {
    throw new HttpError(400, `op must be one of: ${[...VALID_AUDIT_OPS].join(' | ')}`);
  }
  return raw;
}

function auditSinceParam(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  if (!Number.isFinite(Date.parse(raw))) {
    throw new HttpError(400, 'since must be an ISO 8601 date');
  }
  return raw;
}

function auditLimitParam(raw: string | null): number {
  if (raw === null) return DEFAULT_LIST_LIMIT;
  const parsed = Number(raw);
  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_AUDIT_LIMIT
  ) {
    throw new HttpError(400, `limit must be an integer between 1 and ${MAX_AUDIT_LIMIT}`);
  }
  return parsed;
}
