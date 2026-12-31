// 1 MB body cap. The CLI never sends payloads near this; anything bigger is almost certainly a
// misconfigured client or a deliberate memory-blowup attempt.
export const MAX_BODY_BYTES = 1024 * 1024;

// Cap for id-shaped request fields (ids, tenant, session, scope, class): far above real values,
// small enough to bound logs and indexes.
export const MAX_ID_LEN = 256;

// Longest session id or tool name a hook payload may put in a log row; the payload is not trusted
// to be short.
export const MAX_HOOK_FIELD_LEN = 128;

// Cap for short free-text request fields (names, text, context, change summaries, reasons), on HTTP
// and MCP alike.
export const MAX_SHORT_FIELD_LEN = 4096;

export const MAX_LEAD_IN_CHARS = 2000;

// A content-like field can be as long as the body that carries it.
export const MAX_CONTENT_LEN = MAX_BODY_BYTES;

// ISO dates and similar short stamps.
export const MAX_DATE_LEN = 64;

// Most entries a string-array field takes (tags, aliases).
export const MAX_ARRAY_ITEMS = 100;

// The basis-point scale: a rate of BASIS_POINTS is every session.
export const BASIS_POINTS = 10_000;

// Fresh raw rows one read returns at most, whatever count the caller asks for; the store port
// promises this cap.
export const MAX_FRESH_RAW = 200;

// Working-memory entries one scope keeps, and a read returns by default; past it the lowest
// importance goes first.
export const WM_MAX_ENTRIES = 20;

// Session events a read returns when its caller names no limit, as `hippo session show` prints by
// default.
export const SESSION_EVENT_LIMIT = 8;

// Page size every list surface (CLI, HTTP, store) falls back to when the caller names none.
export const DEFAULT_LIST_LIMIT = 100;

// Days of git history `hippo learn --git` and hippo_learn scan when the caller names none.
export const DEFAULT_LEARN_DAYS = 7;

// Ceiling for a caller-named list page; hippo.db's `LIMIT ?` and one response's size bound it, and
// every list surface shares it.
export const MAX_LIST_LIMIT = 1000;

export const MAX_AUDIT_LIMIT = 10_000;

// Cap on a reply body read from a peer (LLM API, hippo server, reranker); honest replies are a few
// KB, and 1 MiB leaves room for a verbose envelope.
export const MAX_REPLY_BYTES = 1024 * 1024;

/** The one list-limit rule: absent means the default; a positive integer up to the ceiling passes.
 * Anything else returns undefined, so each surface words its own error. */
export function resolveListLimit(
  requested: number | undefined,
  defaultLimit: number = DEFAULT_LIST_LIMIT,
  maxLimit: number = Infinity,
): number | undefined {
  if (requested === undefined) return defaultLimit;
  return Number.isInteger(requested) && requested > 0 && requested <= maxLimit
    ? requested
    : undefined;
}

export const DEFAULT_CONTEXT_BUDGET = 1500;
export const DEFAULT_FRESH_TAIL_COUNT = 10;
export const DEFAULT_ASSEMBLE_BUDGET = 4000;
export const DEFAULT_DRILL_DOWN_LIMIT = 50;
export const DEFAULT_REPORT_WINDOW_DAYS = 30;
export const AUTO_SHARE_MIN_SCORE = 0.6;
export const MAX_TTL_DAYS = 3650;
export const TAIL_MAX_LINES = 200;
/** Default per-hop fanout cap (bounds blow-up on a future dense graph). */
export const DEFAULT_MAX_NEIGHBORS = 25;
export const JEV_DEFAULT_TOP_K = 40;
export const DEFAULT_RERANK_TOP_K = 50;

// The cuts stand here because every command loads this file: one of their own is a module more at each start.

/** Cut to `maxChars` UTF-16 units, backing off one unit rather than leave half a surrogate pair
 * in a stored field. */
export function truncateCodePointSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

/** The last `maxChars` UTF-16 units, one fewer rather than start on the second half of a pair. */
export function lastCodePointSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tail = text.slice(text.length - maxChars);
  return /^[\uDC00-\uDFFF]/.test(tail) ? tail.slice(1) : tail;
}
