/** Quarantine tier (CD5, AT3): pending/approved/rejected record for a memory `remember` flagged
 * as untrusted. */

import type { ConnectorWrites, StoreWith } from '../../base/ports/store.js';

export { isQuarantineScope, quarantineScopeFor } from '../../base/scope/recall-scope.js';

type ReviewStore = StoreWith<never, 'quarantine' | 'connectorWrites'>;

/** The group that writes a held row with its review record; undefined on a store with no queue to release it. */
export function reviewWriterOf(store: ReviewStore): ConnectorWrites | undefined {
  return store.quarantine ? store.connectorWrites : undefined;
}

/** For a held row made from others, which an approval checks against the record it must read. */
export function sourcedReviewWriterOf(store: ReviewStore): ConnectorWrites | undefined {
  return store.quarantine?.readQuarantined ? store.connectorWrites : undefined;
}
