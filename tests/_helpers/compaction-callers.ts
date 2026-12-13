import type { ContextWith, EntryContext } from '../../src/api/types.js';
import type { OptionalGroup } from '../../src/base/ports/store.js';

/** A caller's Context on hippo.db, whose store sets every group the callers write through. */
export type CallerContext = EntryContext<ContextWith<OptionalGroup>>;
