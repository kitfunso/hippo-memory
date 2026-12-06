import { MemoryIdError, parseMemoryId, type MemoryId } from '../../../base/memory/memory-id.js';
import type { StoredJsonSite } from '../../../base/util/stored-json.js';

/** The stored id as a MemoryId; a bad one throws MemoryIdError naming the table, column and row. */
export function storedMemoryId(site: StoredJsonSite, raw: string): MemoryId {
  try {
    return parseMemoryId(raw);
  } catch (err) {
    if (!(err instanceof MemoryIdError)) throw err;
    throw new MemoryIdError(`${site.table}.${site.column} of row ${site.id}: ${err.message}`, {
      cause: err,
    });
  }
}

export function storedMemoryIdOrNull(site: StoredJsonSite, raw: string | null): MemoryId | null {
  return raw === null ? null : storedMemoryId(site, raw);
}
