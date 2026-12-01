import { threadId } from 'node:worker_threads';

let calls = 0;

/** A temp file name beside `target` that no other call in any process or thread shares. */
export function tempNameFor(target: string): string {
  calls += 1;
  return `${target}.${process.pid}.${threadId}.${calls}.tmp`;
}
