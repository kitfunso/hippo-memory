import { BadRequestError } from '../errors/api-errors.js';

declare const memoryIdBrand: unique symbol;
export type MemoryId = string & { readonly [memoryIdBrand]: true };

export class MemoryIdError extends Error {}

export function parseMemoryId(raw: string): MemoryId {
  if (raw.trim() === '') throw new MemoryIdError(`empty memory id: '${raw}'`);
  // SAFETY: the one place a plain string becomes a MemoryId, after the empty check above.
  return raw as MemoryId;
}

export function memoryIdOrNull(raw: string | null): MemoryId | null {
  if (raw === null) return null;
  try {
    return parseMemoryId(raw);
  } catch (err) {
    if (err instanceof MemoryIdError) return null;
    throw err;
  }
}

export function parseOptionalMemoryId(raw: string | null): MemoryId | null {
  return raw === null ? null : parseMemoryId(raw);
}

export function parseMemoryIdInput(raw: string): MemoryId {
  try {
    return parseMemoryId(raw);
  } catch (err) {
    if (err instanceof MemoryIdError) throw new BadRequestError(err.message);
    throw err;
  }
}
