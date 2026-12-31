// Not in same-text because it reads the user-rule tag, and base/util may not import base/memory.
import { escapeRegex } from '../util/escape.js';
import { FILE_ORIGIN_TAG } from '../util/trust-tags.js';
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

/** Whether a held copy can stop a typed rule. With `sharedRules`, a copy of another repository or of
 * none shows nowhere here; a replaced one of none still stops a second read of its old chat. */
export function canStopRule(
  row: HeldCopy,
  ruleProject: readonly string[],
  sharedRules: boolean | undefined,
): boolean {
  if (!sharedRules || row.originProject === '') return true;
  if (!row.originProject) return isSuperseded(row);
  return ruleProject.includes(row.originProject);
}

/** Whether the person said the text after this copy was replaced, so it stops no rule; a replayed
 * or forked transcript holds the older line. */
export function retiredBefore(
  { supersededAt }: { readonly supersededAt?: string | null },
  saidAt: string | undefined,
): boolean {
  return Date.parse(saidAt ?? '') > Date.parse(supersededAt ?? '');
}

/** Older captures used the save time for both dates, so they give no evidence of a later turn. */
export function saidAfter(
  row: Pick<MemoryEntry, 'validFrom' | 'created'>,
  saidAt: string | undefined,
): boolean {
  const said = Date.parse(row.validFrom);
  return said < Date.parse(row.created) && said > Date.parse(saidAt ?? '');
}

/** Whether a held copy came from a file and stands, not replaced and not out of date. It stops no
 * rule: the person's own words win, and sleep then keeps their copy. */
export function isFileCopy(row: HeldCopy): boolean {
  return (
    row.tags?.includes(FILE_ORIGIN_TAG) === true && !isSuperseded(row) && row.confidence !== 'stale'
  );
}

export type RetireCandidate = Pick<
  MemoryEntry,
  'content' | 'pinned' | 'tags' | 'source' | 'originProject' | 'supersededBy' | 'scope'
> & { id: string; confidence: string };

// "Is no longer flaky" or "the problem" says a fault is gone; only a lost role reverses a rule.
const FAULT =
  /(?:\s+\w+){0,2}\s+(?:problem|issue|bug|cause|bottleneck|blocker|culprit|failure|error)s?\b/
    .source;
// "Needed for the lint step" or "the only branch" ends one use of it; the rule may stand for the rest.
const ONE_USE = /\s+(?:before|after|for|in|when|to|until|unless|if)\b/.source;
const ONE_OF_MANY = /\s+(?:(?:only|last|next)\b|first\b(?!\s+choice\b))/.source;
// "But", "except" and "unless" keep a use, so they do not close the statement.
const CLAUSE_END =
  /(?=\s*(?:$|[\n.,;:!)])|\s+(?:because|since|so|and)\b)(?!\W*(?:but|except|unless)\b)/.source;
// "In this repo" is every use here; "for the app build" is one.
const WHOLE =
  /\s+(?:for|in|on)\s+(?:this|the|our)\s+(?:whole\s+)?(?:repo|repository|project|codebase|app)/
    .source;
const SPAN = String.raw`\`([^\`\n]+)\`\s+is no longer\s+`;
const LOST_ROLE = 'used|supported|allowed|valid|in use';
const NO_LONGER = new RegExp(
  String.raw`${SPAN}(?:(?:the|our)\b(?!${FAULT}|${ONE_OF_MANY})` +
    String.raw`|(?:needed|required)\b(?:(?=${WHOLE}${CLAUSE_END})|(?!${ONE_USE}))` +
    String.raw`|(?:${LOST_ROLE})\b)`,
  'gi',
);
// The whole text, with no free words: any other word can name a use that `X` still has.
const USE_THIS = String.raw`(?:use|run)\s+\`[^\`\n]+\`(?:\s+instead)?`;
const ENDED = new RegExp(
  String.raw`^(?:rule:\s*)?(?:from now on,?\s+)?(?:${USE_THIS}\s*[,;.]\s*(?:and\s+)?)?${SPAN}` +
    String.raw`(?:${LOST_ROLE}|needed|required)(?:\s+(?:any ?more|at all))?` +
    String.raw`(?:\s*[,;.]\s*(?:so\s+)?${USE_THIS})?[.!]?$`,
  'i',
);

export function retiredSpans(content: string): string[] {
  return [...new Set([...content.matchAll(NO_LONGER)].map((m) => m[1]))];
}

/** Whether the text says only that `X` is no longer used, and at most what to use now. Only then may
 * the shared copy go, since that deletes the old rule for all projects. */
export function endsEveryUse(content: string): boolean {
  return ENDED.test(content.trim());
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
