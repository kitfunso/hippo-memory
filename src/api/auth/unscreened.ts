// The Slack and GitHub texts that no arrival screen marked, listed for an admin; nothing is changed.
import { ForbiddenError } from '../../base/errors/api-errors.js';
import type { MemoryEntry } from '../../base/memory/entry.js';
import { shownText } from '../../base/memory/lead-in.js';
import { isQuarantineScope, isSuperseded } from '../../base/memory/liveness.js';
import type { EntryCursor } from '../../base/ports/store/types.js';
import {
  isConnectorRow,
  isRestrictedScope,
  UNTRUSTED_ORIGIN_TAG,
} from '../../base/scope/recall-scope.js';
import { truncateWithEllipsis } from '../../base/util/ellipsize.js';
import { inFrame } from '../../domain/trust/instruction-detect.js';
import { sharedStoreOf, type ContextWith } from '../types.js';
import { recordPages } from './quarantine.js';

const PAGE_ROWS = 500;
const PREVIEW_CHARS = 200;
const SOURCES = ['slack', 'github'] as const;

/** One listed text; no field holds a control, format or line-break character. */
export interface UnscreenedText {
  readonly id: string;
  readonly source: (typeof SOURCES)[number];
  /** The Slack or GitHub account, null when the row names none. */
  readonly author: string | null;
  readonly created: string;
  readonly scope: string | null;
  readonly artifactRef: string;
  /** A newer row replaced it, so recall no longer gives it. */
  readonly replaced: boolean;
  /** Null for private text on a shared store: a read is recorded there, and this list writes nothing. */
  readonly preview: string | null;
}

const plain = (text: string): string => text.replace(/\s+/gu, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '');

/** Pages of a tenant's connector rows that no arrival screen marked, newest first for each source. */
export async function* unscreenedPages(
  ctx: ContextWith<'quarantine'>,
): AsyncGenerator<readonly UnscreenedText[]> {
  if (ctx.actor.role !== 'admin') {
    throw new ForbiddenError('Only an admin key can list the texts that no screen marked');
  }
  const reviewed = new Set<string>();
  for await (const { rows } of recordPages(ctx, 'all')) {
    for (const row of rows) reviewed.add(row.memoryId);
  }
  const listed = (row: MemoryEntry): boolean =>
    isConnectorRow(row) &&
    !row.tags.includes(UNTRUSTED_ORIGIN_TAG) &&
    !isQuarantineScope(row.scope) &&
    !reviewed.has(row.id);
  for (const source of SOURCES) {
    const prefix = `${source}://`;
    const filter = { tenantId: ctx.tenantId, kinds: ['raw'], artifactRefPrefix: prefix } as const;
    let after: EntryCursor | undefined;
    do {
      ctx.signal?.throwIfAborted();
      const page = await ctx.store.entriesWhere(filter, { limit: PAGE_ROWS, after, newest: true });
      yield page.entries.filter(listed).map((row) => unscreenedText(ctx, source, row));
      after = page.next ?? undefined;
    } while (after);
  }
}

function unscreenedText(
  ctx: ContextWith<'quarantine'>,
  source: UnscreenedText['source'],
  row: MemoryEntry,
): UnscreenedText {
  const recorded = sharedStoreOf(ctx) && isRestrictedScope(row.scope);
  const start = truncateWithEllipsis(plain(shownText(row)), PREVIEW_CHARS);
  return {
    id: row.id,
    source,
    author: row.owner ? plain(row.owner) : null,
    created: plain(row.created),
    scope: row.scope ? plain(row.scope) : null,
    artifactRef: plain(row.artifactRef ?? ''),
    replaced: isSuperseded(row),
    preview: recorded ? null : inFrame('connector', start),
  };
}
