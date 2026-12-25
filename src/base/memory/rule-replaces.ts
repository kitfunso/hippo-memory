// Not in same-text because it reads the user-rule tag, and base/util may not import base/memory.
import { escapeRegex } from '../util/escape.js';
import { USER_RULE_TAG, type MemoryEntry } from './entry.js';
import { isSuperseded } from './liveness.js';

type HeldCopy = Partial<
  Pick<MemoryEntry, 'source' | 'pinned' | 'tags' | 'originProject' | 'supersededBy'>
> & { confidence?: string };

/** Whether a stated rule replaces this held copy: a live, observed capture row of `ruleProject`
 * (the rule's project names), unpinned or pinned without the user-rule tag. Any other copy stops
 * the rule unless `retiredBefore` frees it, so a replay revives nothing and no project loses its row. */
export function ruleReplaces(row: HeldCopy, ruleProject: readonly string[]): boolean {
  return (
    (row.pinned !== true || (row.tags !== undefined && !row.tags.includes(USER_RULE_TAG))) &&
    row.source === 'capture' &&
    Boolean(row.originProject) &&
    ruleProject.includes(row.originProject ?? '') &&
    !isSuperseded(row) &&
    row.confidence === 'observed'
  );
}

/** Whether the person said the text after this copy was replaced, so it stops no rule; a replayed
 * or forked transcript holds the older line. */
export function retiredBefore(
  { supersededAt }: { readonly supersededAt?: string | null },
  saidAt: string | undefined,
): boolean {
  return Date.parse(saidAt ?? '') > Date.parse(supersededAt ?? '');
}

export type RetireCandidate = Pick<
  MemoryEntry,
  'content' | 'pinned' | 'tags' | 'source' | 'originProject' | 'supersededBy' | 'scope'
> & { id: string; confidence: string };

// "Is no longer flaky" or "the problem" says a fault is gone; only a lost role reverses a rule.
const FAULT =
  /(?:\s+\w+){0,2}\s+(?:problem|issue|bug|cause|bottleneck|blocker|culprit|failure|error)s?\b/
    .source;
const NO_LONGER = new RegExp(
  String.raw`\`([^\`\n]+)\`\s+is no longer\s+` +
    String.raw`(?:(?:the|our)\b(?!${FAULT})|used|needed|required|supported|allowed|valid|in use)\b`,
  'gi',
);

export function retiredSpans(content: string): string[] {
  return [...new Set([...content.matchAll(NO_LONGER)].map((m) => m[1]))];
}

export function isLiveUserRule(
  row: Pick<MemoryEntry, 'pinned' | 'tags' | 'source' | 'supersededBy' | 'scope'> & {
    confidence: string;
  },
): boolean {
  return (
    row.pinned === true &&
    row.source === 'capture' &&
    row.confidence === 'observed' &&
    row.tags.includes(USER_RULE_TAG) &&
    !isSuperseded(row) &&
    row.scope === null
  );
}

const NEGATION =
  String.raw`\b(?:not|never|avoid|stop|instead of|rather than|don['’]t|do not)` +
  String.raw`(?:\s+(?:use|using|run|running|call|calling))?\s+(?:the\s+)?(?:bare\s+)?`;
// "Never push straight to `main`" forbids it too; "never merge without `npm test`" and "never skip" need it.
const FORBIDS =
  String.raw`\b(?:never|avoid|don['’]t|do not)\b(?!\s+(?:skip|forget|omit|miss)\b)` +
  String.raw`(?:(?!\b(?:without|before|until|unless|except|than|but|then|always)\b)[^.;,\`\n]){0,80}`;

/** A row that already says `span` is wrong agrees with the new rule, so it stays. */
function rejectsSpan(content: string, span: string): boolean {
  const negated = new RegExp(`(?:${NEGATION}|${FORBIDS})\`${escapeRegex(span)}\``, 'i');
  return retiredSpans(content).includes(span) || negated.test(content);
}

export function ruleRetires(
  row: RetireCandidate,
  project: readonly string[],
  span: string,
): boolean {
  return (
    isLiveUserRule(row) &&
    project.includes(row.originProject ?? '') &&
    row.content.includes('`' + span + '`') &&
    !rejectsSpan(row.content, span)
  );
}
