// What `hippo conflicts` adds with `smallModel.sortPairs` on: the pairs a small model sorted after a
// sleep. No note is changed here; a REPLACED pair of two typed rules hides the older one at a chat start.

import * as api from '../../api/index.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { isLiveUserRule } from '../../base/memory/rule-replaces.js';
import { savedText } from '../../base/memory/saved-day.js';
import type { PairLabel } from '../../base/ports/store/consolidation.js';
import { isRestrictedScope } from '../../base/scope/recall-scope.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { plural } from '../../base/util/format.js';
import { tailBehind } from '../../base/util/token-text.js';
import { framedText } from '../../domain/trust/instruction-detect.js';
import type { CliContext } from './api-context.js';

const PREVIEW_CHARS = 120;

type SortedRow = { older: string; newer: string; label: PairLabel };

/** The `sorted` field of `hippo conflicts --json`, with all five labels; nothing with no pair. */
export async function sortedField(ctx: CliContext): Promise<{ sorted: SortedRow[] } | undefined> {
  const sorted: SortedRow[] = [];
  for await (const page of api.sortedPairPages(ctx)) {
    for (const { older, newer, label } of page.pairs) sorted.push({ older, newer, label });
  }
  return sorted.length > 0 ? { sorted } : undefined;
}

// Words stay out for another tenant's note and for a note in a private scope.
function noteLine(role: string, id: string, note: MemoryEntry | undefined, tenant: string): string {
  const head = `    ${role}: ${id}`;
  if (!note || note.tenantId !== tenant || isRestrictedScope(note.scope)) return head;
  const text = truncateWithEllipsis(note.content, PREVIEW_CHARS);
  return `${head}  ${tailBehind(framedText(note.tags, text), savedText(note))}`;
}

/** Prints the REPLACED, CLASH and SAME pairs one by one and counts the others; nothing with no
 * pair. */
export async function printSortedPairs(ctx: CliContext): Promise<void> {
  let total = 0;
  let others = 0;
  for await (const { pairs, notes } of api.sortedPairPages(ctx)) {
    if (total === 0 && pairs.length > 0) {
      console.log('\nSorted by a small model (no note was changed)\n');
    }
    total += pairs.length;
    for (const { older, newer, label } of pairs) {
      if (label === 'BOTH' || label === 'UNKNOWN') {
        others += 1;
        continue;
      }
      console.log(`--- ${label}`);
      console.log(noteLine('older', older, notes.get(older), ctx.tenantId));
      console.log(noteLine('newer', newer, notes.get(newer), ctx.tenantId));
      const typed = [notes.get(older), notes.get(newer)].every(
        (note) => note?.tenantId === ctx.tenantId && isLiveUserRule(note),
      );
      if (label === 'REPLACED' && typed) {
        const back = `\`hippo forget ${newer}\` brings it back.`;
        console.log(`    The older rule is not shown at a chat start. ${back}`);
      }
      console.log('');
    }
  }
  if (total > 0) console.log(`Both hold or unclear: ${plural(others, 'pair')}`);
}
