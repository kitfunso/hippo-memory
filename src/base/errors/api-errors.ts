/**
 * Errors whose HTTP status is part of the API contract; the server maps by class, so message text
 * can change freely.
 */

import { DIGEST_DISPLAY_CHARS } from '../util/token-text.js';
import { hasZeroByte } from '../util/zero-byte.js';

export type ApiErrorStatus = 400 | 403 | 404 | 409;

/** Base class: an error the caller caused, carrying the status the HTTP layer answers with. */
export abstract class ApiError extends Error {
  abstract readonly status: ApiErrorStatus;
}

/** The request cannot be applied as given: bad input, or a state this route reports as 400. */
export class BadRequestError extends ApiError {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

/** Refuses a text that would not read back whole, where the caller can still correct it. */
export function assertNoZeroByte(what: string, text: string | null | undefined): void {
  if (!text || !hasZeroByte(text)) return;
  throw new BadRequestError(
    `${what} holds a zero byte (U+0000), and hippo could not read it back whole. Remove it, or save a ` +
      'UTF-16 file as UTF-8, and try again',
  );
}

/** The actor's role or identity does not allow the operation. */
export class ForbiddenError extends ApiError {
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = 'ForbiddenError';
  }
}

/** The named row does not exist for this tenant. */
export class NotFoundError extends ApiError {
  readonly status = 404;
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

/** What a missing memory answers; one out of the caller's reach answers the same, so the caller
 * learns nothing more. */
export function memoryNotFoundText(id: string): string {
  return `memory not found: ${id}`;
}

/** The row exists but its current state forbids the change (already superseded, closed, or
 * decided). */
export class ConflictError extends ApiError {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

/** A write carried an id another tenant holds; the store refuses it rather than move that
 * tenant's row. */
export class CrossTenantIdError extends ConflictError {
  constructor(id: string) {
    super(`Memory ${id} belongs to another tenant`);
  }
}

/**
 * Thrown by the write-path guard (checkRejectionGuard, via upsertEntryRow) when a write would
 * introduce a tombstoned value; carries what the transaction-owner catch blocks (writeEntry,
 * api.supersede) need to write the post-rollback `reject_refusal` audit row via
 * `auditRejectionRefusal`.
 */
export class RejectedValueError extends BadRequestError {
  readonly digest: string;
  readonly tenantId: string;
  readonly entryId: string;
  readonly reason: string | null;
  readonly rejectedAt: string;
  /** True when the tombstone is the identity of a row with a lead-in: refused under that lead-in only. */
  readonly leadInScoped: boolean;

  constructor(opts: {
    digest: string;
    tenantId: string;
    entryId: string;
    reason: string | null;
    rejectedAt: string;
    /** Optional so a store-kit adapter that builds this error keeps compiling; absent means value-wide. */
    leadInScoped?: boolean;
  }) {
    super(refusalMessage(opts));
    this.name = 'RejectedValueError';
    this.digest = opts.digest;
    this.tenantId = opts.tenantId;
    this.entryId = opts.entryId;
    this.reason = opts.reason;
    this.rejectedAt = opts.rejectedAt;
    this.leadInScoped = opts.leadInScoped ?? false;
  }
}

function refusalMessage(opts: {
  digest: string;
  reason: string | null;
  leadInScoped?: boolean;
}): string {
  const detail =
    `(digest ${opts.digest.slice(0, DIGEST_DISPLAY_CHARS)}..., reason: ${opts.reason ?? 'none given'}). ` +
    'To allow it again, run "hippo unreject" on your own store, or ask an admin on a team server.';
  return opts.leadInScoped
    ? `Memory refused: this text under this lead-in matches a rejected memory ${detail}`
    : `Memory value refused: matches a rejected value ${detail}`;
}
