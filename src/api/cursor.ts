// Opaque list cursors for the /v1 routes and the dashboard: base64url JSON of the last returned
// row's sort key and id.
import { BadRequestError } from '../base/errors/api-errors.js';
import type { KeysetPosition } from '../base/util/keyset.js';
import { type JsonValue, isJsonString, isJsonNumber } from '../base/util/json.js';

type CursorPart = 'string' | 'integer';

const MAX_CURSOR_CHARS = 1024;
const CURSOR_RE = /^[A-Za-z0-9_-]+$/;

export function encodeCursor(pos: KeysetPosition): string {
  return Buffer.from(JSON.stringify([pos.key, pos.id])).toString('base64url');
}

function decodeJson(raw: string): JsonValue | undefined {
  try {
    const parsed: JsonValue = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    return parsed;
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
}

function isPart(value: JsonValue | undefined, part: CursorPart): value is string | number {
  if (part === 'string') return isJsonString(value) && value.length > 0;
  return isJsonNumber(value) && Number.isInteger(value);
}

export function toPosition(
  parsed: JsonValue | undefined,
  keyPart: CursorPart,
  idPart: CursorPart,
): KeysetPosition | undefined {
  if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
  const [key, id] = parsed;
  return isPart(key, keyPart) && isPart(id, idPart) ? { key, id } : undefined;
}

/**
 * The position a `?cursor=` names, or undefined when the param is absent; anything this server did
 * not mint is a 400.
 */
export function parseCursor(
  raw: string | null,
  keyPart: CursorPart,
  idPart: CursorPart,
): KeysetPosition | undefined {
  if (raw === null) return undefined;
  const parsed =
    raw.length <= MAX_CURSOR_CHARS && CURSOR_RE.test(raw) ? decodeJson(raw) : undefined;
  const pos = toPosition(parsed, keyPart, idPart);
  if (!pos) {
    throw new BadRequestError(
      'cursor is malformed; pass next_cursor from the previous page unchanged',
    );
  }
  return pos;
}
