// Not in same-text because it reads the user-rule tag, and base/util may not import base/memory.
import { escapeRegex } from '../util/escape.js';
import { USER_RULE_TAG, type MemoryEntry } from './entry.js';
import { isSuperseded } from './liveness.js';

type HeldCopy = Partial<
  Pick<MemoryEntry, 'source' | 'pinned' | 'tags' | 'originProject' | 'supersededBy'>
> & { confidence?: string };

/** Whether a stated rule replaces this held copy: a live, observed capture row of `ruleProject`
 * (the rule's project names), unpinned or pinned without the user-rule tag. Any other copy stops
 * the rule, so a replayed transcript revives nothing and no project loses its row. */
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

/** A stored row as ruleRetires reads it. */
export type RetireCandidate = Pick<
  MemoryEntry,
  'content' | 'pinned' | 'tags' | 'source' | 'originProject' | 'supersededBy' | 'scope'
> & { id: string; confidence: string };

const NO_LONGER = /`([^`\n]+)`\s+is no longer\b/gi;

/** The code spans a stated rule says are no longer in use. */
export function retiredSpans(content: string): string[] {
  return [...new Set([...content.matchAll(NO_LONGER)].map((m) => m[1]))];
}

/** A row that already says `span` is wrong agrees with the new rule, so it stays. */
function rejectsSpan(content: string, span: string): boolean {
  const bare = new RegExp(
    String.raw`\bnot (?:the )?(?:bare )?` + '`' + escapeRegex(span) + '`',
    'i',
  );
  return retiredSpans(content).includes(span) || bare.test(content);
}

/** A live user rule of `project`, as isUserRule reads one, that uses `span`. */
export function ruleRetires(
  row: RetireCandidate,
  project: readonly string[],
  span: string,
): boolean {
  return (
    row.pinned === true &&
    row.tags.includes(USER_RULE_TAG) &&
    row.source === 'capture' &&
    row.confidence === 'observed' &&
    row.scope === null &&
    project.includes(row.originProject ?? '') &&
    !isSuperseded(row) &&
    row.content.includes('`' + span + '`') &&
    !rejectsSpan(row.content, span)
  );
}
