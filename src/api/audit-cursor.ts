import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { BadRequestError } from '../base/errors/api-errors.js';
import type { KeysetPosition } from '../base/util/keyset.js';
import { isJsonNumber, isJsonString, tryParseJson } from '../base/util/json.js';

const CIPHER = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_CURSOR_CHARS = 1024;
const TAG_MISMATCH = 'Unsupported state or unable to authenticate data';
const START_AGAIN = 'cursor is not valid; start again from the first page';

const KEY = randomBytes(32);

export function sealCursor(pos: KeysetPosition, key: Buffer = KEY): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(CIPHER, key, nonce);
  const body = Buffer.concat([
    cipher.update(JSON.stringify([pos.key, pos.id]), 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64url');
}

function sealedBytes(raw: string): Buffer | undefined {
  if (raw.length > MAX_CURSOR_CHARS) return undefined;
  const bytes = Buffer.from(raw, 'base64url');
  const sealedSize = bytes.length > NONCE_BYTES + TAG_BYTES;
  return sealedSize && bytes.toString('base64url') === raw ? bytes : undefined;
}

function plainText(bytes: Buffer): string | undefined {
  const decipher = createDecipheriv(CIPHER, KEY, bytes.subarray(0, NONCE_BYTES));
  decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(bytes.subarray(NONCE_BYTES, bytes.length - TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch (err) {
    if (err instanceof Error && err.message === TAG_MISMATCH) return undefined;
    throw err;
  }
}

function positionOf(text: string | undefined): KeysetPosition | undefined {
  const parsed = text === undefined ? undefined : tryParseJson(text);
  if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
  const [key, id] = parsed;
  if (!isJsonString(key) || key.length === 0) return undefined;
  if (!isJsonNumber(id) || !Number.isInteger(id) || id <= 0) return undefined;
  return { key, id };
}

export function openCursor(raw: string | null): KeysetPosition | undefined {
  if (raw === null) return undefined;
  const bytes = sealedBytes(raw);
  const pos = positionOf(bytes === undefined ? undefined : plainText(bytes));
  if (pos === undefined) throw new BadRequestError(START_AGAIN);
  return pos;
}
