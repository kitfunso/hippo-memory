import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { BadRequestError } from '../base/errors/api-errors.js';
import type { KeysetPosition } from '../base/util/keyset.js';
import { toPosition } from './cursor.js';

const CIPHER = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ID_BYTES = 8;
const MAX_CURSOR_CHARS = 1024;
const START_AGAIN = 'cursor is not valid; start again from the first page';

const KEY = randomBytes(32);

export function sealCursor(
  pos: { readonly key: string; readonly id: number },
  key: Buffer = KEY,
): string {
  const id = Buffer.alloc(ID_BYTES);
  id.writeDoubleBE(pos.id);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(CIPHER, key, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([id, Buffer.from(pos.key, 'utf8')])),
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

function plainBytes(bytes: Buffer): Buffer | undefined {
  const decipher = createDecipheriv(CIPHER, KEY, bytes.subarray(0, NONCE_BYTES));
  decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
  const sealed = bytes.subarray(NONCE_BYTES, bytes.length - TAG_BYTES);
  let parts: Buffer[];
  try {
    parts = [decipher.update(sealed), decipher.final()];
  } catch {
    return undefined;
  }
  return Buffer.concat(parts);
}

function positionOf(plain: Buffer | undefined): KeysetPosition | undefined {
  if (plain === undefined || plain.length < ID_BYTES) return undefined;
  return toPosition([plain.toString('utf8', ID_BYTES), plain.readDoubleBE(0)], 'string', 'integer');
}

export function openCursor(raw: string | null): KeysetPosition | undefined {
  if (raw === null) return undefined;
  const bytes = sealedBytes(raw);
  const pos = positionOf(bytes === undefined ? undefined : plainBytes(bytes));
  if (pos === undefined) throw new BadRequestError(START_AGAIN);
  return pos;
}
