import { createHash } from 'node:crypto';
import type { MemoryEntry } from '../memory/entry.js';

export const SESSION_DIGEST_TAG = 'session-digest';

/** Facts extracted from a digest and DAG summaries over one inherit its tag, but they are not
 * the digest itself. */
export function isSessionDigestRow(
  entry: Pick<MemoryEntry, 'source' | 'tags' | 'extractedFrom'>,
): boolean {
  return (
    entry.source === SESSION_DIGEST_TAG &&
    entry.tags.includes(SESSION_DIGEST_TAG) &&
    !entry.extractedFrom
  );
}

/** Same session, same row: a second worker for one session updates the digest instead of adding
 * one. */
export function sessionDigestId(tenantId: string, key: string): string {
  return `mem_${createHash('sha256').update(`${SESSION_DIGEST_TAG}\n${tenantId}\n${key}`).digest('hex').slice(0, 12)}`;
}

/** Opens the last line of a digest, which names the files a session changed. */
export const CHANGED_FILES = 'Changed: ';

/** The row's text; a digest without its line of changed files, which nobody said. */
export function withoutChangedFiles(
  row: Pick<MemoryEntry, 'content'> & Partial<Pick<MemoryEntry, 'source' | 'tags'>>,
): string {
  const isDigest = row.source === SESSION_DIGEST_TAG && row.tags?.includes(SESSION_DIGEST_TAG);
  const last = row.content.lastIndexOf('\n') + 1;
  return isDigest && row.content.startsWith(CHANGED_FILES, last)
    ? row.content.slice(0, last)
    : row.content;
}
