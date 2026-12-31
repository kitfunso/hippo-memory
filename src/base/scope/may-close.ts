// Which older note a sleep may close on a small model's word, read from the two rows alone.

import { USER_RULE_TAG, RULE_TAG, type MemoryEntry } from '../memory/entry.js';
import { isKeptForGood } from '../memory/keep-rules.js';
import { duplicateKey, identityText, isPersonalScope } from '../util/same-text.js';
import { isLiveMemory } from './live-memory.js';
import { LOCAL_MESSAGE_OWNER } from './recall-scope.js';

// No writer and the local writer of a typed message are the same person at one machine.
const writerOf = ({ owner }: MemoryEntry): string | null =>
  owner === LOCAL_MESSAGE_OWNER ? null : (owner ?? null);

const startedLater = (a: MemoryEntry, b: MemoryEntry): boolean =>
  Date.parse(a.created) > Date.parse(b.created) ||
  Date.parse(a.validFrom) > Date.parse(b.validFrom);

// A note a person pinned, ruled or brought in is theirs to change.
const isHeld = (note: MemoryEntry): boolean =>
  note.pinned ||
  note.tags.includes(USER_RULE_TAG) ||
  note.tags.includes(RULE_TAG) ||
  note.source.startsWith('import:') ||
  isKeptForGood(note);

const oneHome = (a: MemoryEntry, b: MemoryEntry): boolean =>
  a.tenantId === b.tenantId &&
  (a.scope ?? null) === (b.scope ?? null) &&
  (a.originProject ?? null) === (b.originProject ?? null) &&
  writerOf(a) === writerOf(b);

/** Whether `next` may close `old`: both live, of one home and writer, `old` held by nobody and no
 * later than `next`, their words not the same, and neither leaning on a lead-in. */
export function mayClose(old: MemoryEntry, next: MemoryEntry): boolean {
  return (
    !isHeld(old) &&
    isLiveMemory(old) &&
    old.kind !== 'raw' &&
    isLiveMemory(next) &&
    !startedLater(old, next) &&
    !isPersonalScope(old.scope) &&
    oneHome(old, next) &&
    !old.leadIn &&
    !next.leadIn &&
    duplicateKey(identityText(old)) !== duplicateKey(identityText(next))
  );
}
