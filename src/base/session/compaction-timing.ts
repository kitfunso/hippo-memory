// Waits and windows shared by the compaction record's SQL (src/store) and the hooks and CLI that
// schedule it.
import { DAY_MS, MINUTE_MS } from '../util/time.js';

/** Claude Code settings not yet raised give PostCompact 10 s, so a locked store is given up on early. */
export const COMPACTION_DB_WAIT_MS = 2000;

/** Long enough that a live hook has finished with its own record. */
export const REPLAY_AFTER_MS = 10 * MINUTE_MS;

/** Claude Code deletes transcripts after 30 days, so an older gap can never be filled. */
export const TRANSCRIPT_FILL_WINDOW_MS = 30 * DAY_MS;
