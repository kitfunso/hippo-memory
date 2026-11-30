import type { DatabaseSyncLike } from '../../../db/index.js';

const FIRST_SKIP = 16;
const LONGEST_SKIP = 256;
const KEYS_PER_HANDLE = 256;

interface TopSkip {
  left: number;
  next: number;
}

const skipsByHandle = new WeakMap<DatabaseSyncLike, Map<string, TopSkip>>();

export function ftsTopSkipped(db: DatabaseSyncLike, key: string): boolean {
  const skip = skipsByHandle.get(db)?.get(key);
  if (skip === undefined || skip.left === 0) return false;
  skip.left -= 1;
  return true;
}

export function noteFtsTop(db: DatabaseSyncLike, key: string, unproven: boolean): void {
  let byKey = skipsByHandle.get(db);
  if (byKey === undefined) skipsByHandle.set(db, (byKey = new Map()));
  const skip = byKey.get(key);
  byKey.delete(key);
  if (!unproven) return;
  const length = skip?.next ?? FIRST_SKIP;
  byKey.set(key, { left: length, next: Math.min(length * 2, LONGEST_SKIP) });
  if (byKey.size > KEYS_PER_HANDLE) byKey.delete(byKey.keys().next().value!);
}
