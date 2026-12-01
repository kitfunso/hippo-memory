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

/** A temp file name beside `target` that no other call in any process or thread shares. A target name too long
 * to carry the suffix keeps its tail, so an extension and the name's end stay, behind a hash of the whole path. */
export function tempNameFor(target: string): string {
  calls += 1;
  const suffix = `.${process.pid}.${threadId}.${calls}.tmp`;
  const dir = path.dirname(target);
  const base = path.basename(target);
  const room = NAME_BYTES_MAX - Buffer.byteLength(suffix);
  if (Buffer.byteLength(base) <= room) return path.join(dir, `${base}${suffix}`);
  const hash = createHash('sha256').update(target).digest('hex').slice(0, HASH_CHARS);
  return path.join(dir, `${hash}${tailWithin(base, room - HASH_CHARS)}${suffix}`);
}
