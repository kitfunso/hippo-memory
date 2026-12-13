import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { threadId } from 'node:worker_threads';

const NAME_BYTES_MAX = 255;
const HASH_CHARS = 8;

let calls = 0;

function tailWithin(name: string, bytes: number): string {
  let tail = name;
  while (Buffer.byteLength(tail) > bytes) tail = tail.slice(1);
  return tail;
}

/** `target` with `suffix` added to its file name. A name too long to carry the suffix keeps its tail, so an
 * extension and the name's end stay, behind a hash of the whole path. The folder part of `target` is kept
 * exactly as given, so a `..` after a symlink still means what the caller meant. */
export function nameWithSuffix(target: string, suffix: string): string {
  const base = path.basename(target);
  const head = target.slice(0, target.length - base.length);
  const room = NAME_BYTES_MAX - Buffer.byteLength(suffix);
  if (Buffer.byteLength(base) <= room) return `${target}${suffix}`;
  const kept = room - HASH_CHARS;
  if (kept < 0) {
    throw new RangeError(
      `a ${Buffer.byteLength(suffix)}-byte suffix leaves no room in a ${NAME_BYTES_MAX}-byte ` +
        `file name for the hash that keeps a long name apart`,
    );
  }
  const hash = createHash('sha256').update(target).digest('hex').slice(0, HASH_CHARS);
  return `${head}${hash}${tailWithin(base, kept)}${suffix}`;
}

/** A temp file name beside `target` that no other call in any process or thread shares. */
export function tempNameFor(target: string): string {
  calls += 1;
  return nameWithSuffix(target, `.${process.pid}.${threadId}.${calls}.tmp`);
}
