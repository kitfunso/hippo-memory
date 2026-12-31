import {
  COMPACTION_MEMORY_TAG,
  COMPACTION_SOURCE_PREFIX,
  DAG_LEVEL,
  type MemoryEntry,
} from './entry.js';
import { blankCodeSpans, strongMarkers } from './markdown-delimiters.js';
import { heldTexts } from '../util/same-text.js';
import { MEMORY_QUALITY_STOPWORDS } from '../util/stopwords.js';
import { CJK_SCRIPTS } from '../util/tokenize.js';

export type AutomaticMemoryDefect =
  | 'too-short'
  | 'release-activity'
  | 'sentence-fragment'
  | 'possible-fragment'
  | 'subjectless-outcome'
  | 'raw-output'
  | 'too-vague'
  | 'no-specificity';

/** Bump when a certain defect is added or the judged rows widen, so each store is cleaned once more. */
export const QUALITY_GATE_VERSION = 3;

/** Keeps a person's stamp on a row whose 'verified' a later mark overwrote. */
export const WAS_VERIFIED_TAG = 'was-verified';

/** Text shorter than this holds no fact worth keeping. */
export const MIN_MEMORY_CHARS = 10;
/** Text shorter than this must name a path, number, name or code to be kept. */
const SPECIFIC_DETAIL_CHARS = 40;
/** A line that opens on to, for or and and stays shorter than this is a cut-off clause. */
const FRAGMENT_MAX_CHARS = 50;
/** Fewer substantive words than this leave a memory too vague to act on. */
export const MIN_SUBSTANTIVE_WORDS = 2;

/** `reason` names a defect even when `accepted`: a possible fragment is stored and listed for
 * review. */
export interface AutomaticMemoryAssessment {
  readonly accepted: boolean;
  readonly reason: AutomaticMemoryDefect | null;
}

// Without ー, which alone says nothing, and the Han script's radicals, which are not letters.
const CJK_LETTER = new RegExp(String.raw`(?=\p{L})[${CJK_SCRIPTS}]`, 'gu');
const CHAT_ACRONYMS = /^(?:TODO|FYI|LGTM|IIRC|IMO|IMHO|FWIW|TBD|BTW|ASAP|AFAIK|WIP|NB|PS)$/;

/** Counts spaced words plus CJK letters without lowering mixed-script counts. */
export function substantiveWordCount(text: string): number {
  const cjkLetterCount = (text.match(CJK_LETTER) ?? []).length;
  const spacedCount = text
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 2 && !MEMORY_QUALITY_STOPWORDS.has(w)).length;
  return spacedCount + Math.floor(cjkLetterCount / 2);
}

/** Preserves the auditor's existing destructive release-noise classification. */
export function isReleaseCommitNoise(text: string): boolean {
  return (
    /^(?:bump|release|prep|tag)\s+(?:to\s+)?v?\d+\.\d+/i.test(text) ||
    /^v?\d+\.\d+\.\d+\s*$/i.test(text) ||
    /^chore(?:\([^)]+\))?:\s*(?:release|bump|version|tag|prep)\b/i.test(text) ||
    /^(?:Merge branch|Merge pull request)\b/i.test(text) ||
    /^WIP\b/i.test(text)
  );
}

const NOT_FILLER_WORD = String.raw`(?!(?:the|that|this|it|them|those|these|one|other|something)\b)\S+`;
const PREFER_TARGET = new RegExp(
  String.raw`^(?:prefer|use|avoid|never use|don't use)\s+` + NOT_FILLER_WORD,
  'i',
);
const ALWAYS_NEVER_TARGET = new RegExp(
  String.raw`\b(?:never|always|must)\s+` + NOT_FILLER_WORD,
  'i',
);

/** Short preferences and rules carry a useful relationship even without a path or number. */
function hasNoSpecificity(text: string): boolean {
  const domainAcronyms = (text.match(/\b[A-Z]{2,6}\b/g) ?? []).filter(
    (a) => !CHAT_ACRONYMS.test(a),
  );
  if (/\d|[A-Z][a-z]{2,}|[/\\.]|[`_{}()[\]]/.test(text)) return false;
  if (domainAcronyms.length > 0 && /[a-z]/.test(text)) return false;
  if (PREFER_TARGET.test(text)) return false;
  if (ALWAYS_NEVER_TARGET.test(text)) return false;
  return text.split(/\s+/).length < 8 && /^[\w\s,.'"-]+$/.test(text);
}

const RELATION_WORD = /\b(?:when|if|unless|because|since|after|before|until|while|so|instead)\b/i;
const RULE_WORD = /\b(?:never|always|must|don't|do not|make sure|ensure|prefer|avoid)\b/i;

const VERSION_BUMP = new RegExp(
  String.raw`^(?:bump|increment|increase|update|set)\s+(?:(?:ios|android|app)\s+)?` +
    String.raw`(?:build(?:\s+number)?|version|release)\s+(?:to\s+)?(?:v?\d|#\d)`,
  'i',
);
const DEPLOY_ACTION = new RegExp(
  String.raw`^(?:deploy(?:ed|ing)?|ship(?:ped|ping)?|release(?:d|ing)?)\s+(?:the\s+)?` +
    String.raw`(?:build|release|version|v?\d)\s*(?:v?\d|#\d|\.\d)`,
  'i',
);

function isRoutineReleaseActivity(text: string): boolean {
  if (isReleaseCommitNoise(text)) return true;
  // "Deploy only after the migration has run" is a rule about releases, not a log line.
  if (RELATION_WORD.test(text) || RULE_WORD.test(text)) return false;
  const subject = text.replace(/^(?:chore|ci|build)(?:\([^)]*\))?:\s*/i, '');
  if (VERSION_BUMP.test(subject)) return true;
  return (
    DEPLOY_ACTION.test(subject) ||
    /^(?:deployment|release|build)\s+(?:succeeded|completed|finished)\b/i.test(subject)
  );
}

const TRAILING_MARK = /[.!?,;:\s]/;
// One pass from the end: /[.!?,;:\s]+$/ restarts at every mark of a long run, so it is quadratic on
// stored text.
function bareText(text: string): string {
  let end = text.length;
  while (end > 0 && TRAILING_MARK.test(text[end - 1])) end--;
  return text.slice(0, end);
}
// These endings close whole sentences too ("the branch you push to"), so they are only a possible
// cut.
const POSSIBLE_CUT_ENDING = new RegExp(
  String.raw`\b(?:needs to|depends on|requires|while|with|without|into|for|of|by|to|is|are|was|were|` +
    String.raw`must|should|could|would|might)$`,
  'i',
);

/** A short leading condition with no rule word, comma or "then": "If the build fails". */
function isBareCondition(bare: string): boolean {
  return !/[,;]|\bthen\b/i.test(bare) && !RULE_WORD.test(bare) && bare.split(/\s+/).length <= 6;
}

// A blanked code span reads as a letter that is no roman numeral, so it is never a list marker.
const CODE_AS_LETTER = 'q';
const LIST_MARKER_START = /[\s(,;:]/;
const ROMAN_NUMERAL = /^m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i;
const ROMAN_MARKER_START = /[(,;]/;
const ROMAN_AFTER_WORD = /(?:^|[^A-Za-z])(?:option|step|item)\s+$/i;
const BOLD_CLOSE_NEXT = /[\s.,;:!?)\]"'’”—–]/;
const SENTENCE_MARK = /[.!?;:,]/;
const WORD_CODE_OR_CLOSER = /[\p{L}\p{N}`)\]]/u;
const DASH_OR_SPACE = /[\s—–]/;
const CLOSING_QUOTE = /['"’”]/;
export const QUOTE_MARK = /['"‘’“”]/;

// A "**" that only closes (not after a word), a dual-role one after a sentence mark with no closer,
// or a bare one opening the text shows the text began inside a bold span.
function opensInsideBold(text: string): boolean {
  const [first, ...later] = strongMarkers(blankCodeSpans(text, '`'));
  if (first === undefined) return false;
  const next = text[first.index + 2] ?? ' ';
  if (first.close && !first.open) {
    // After a word, code span or closing bracket, "2** (n + 1)" and "(n + 1)** 2" are too often literal to be certain.
    if (WORD_CODE_OR_CLOSER.test(text[first.index - 1] ?? '')) return false;
    return BOLD_CLOSE_NEXT.test(next);
  }
  // A quoted "**", "(**.env**)" and "foo**bar**" can open too: only "done.**— then" with no closer is a cut.
  if (first.close) {
    const closerFollows = later.some((marker) => marker.close);
    return SENTENCE_MARK.test(text[first.index - 1]) && DASH_OR_SPACE.test(next) && !closerFollows;
  }
  return text.slice(0, first.index).trim() === '' && /^\s/.test(text.slice(first.index + 2));
}

/** "1)", "a)" and "ii)" mark list items; so does a longer valid roman numeral in a label place. */
function isListMarker(text: string, close: number): boolean {
  let start = close;
  while (start > 0 && /[A-Za-z0-9]/.test(text[start - 1])) start--;
  const token = text.slice(start, close);
  const before = text[start - 1] ?? '';
  if (token.length <= 3) return start === 0 || LIST_MARKER_START.test(before);
  if (!ROMAN_NUMERAL.test(token)) return false;
  return (
    start === 0 ||
    ROMAN_MARKER_START.test(before) ||
    ROMAN_AFTER_WORD.test(text.slice(Math.max(0, start - 12), start))
  );
}

// A ")" after a letter, a closing quote or "letter." closes an aside; a quoted ")" does not.
function closesAside(text: string, i: number): boolean {
  const before = text[i - 1] ?? '';
  if (/[A-Za-z]/.test(before)) return !isListMarker(text, i);
  if (CLOSING_QUOTE.test(before)) return !QUOTE_MARK.test(text[i + 1] ?? '');
  return before === '.' && /[A-Za-z]/.test(text[i - 2] ?? '');
}

/** The offset of the ")" that closes an aside the text began inside, or -1: a ")" before any "(" or
 * open "[". Code spans do not count. */
export function asideCloseOffset(text: string): number {
  const blanked = blankCodeSpans(text, CODE_AS_LETTER);
  let brackets = 0;
  for (let i = 0; i < blanked.length; i++) {
    if (blanked[i] === '(') return -1;
    if (blanked[i] === '[') brackets++;
    else if (blanked[i] === ']') brackets = Math.max(0, brackets - 1);
    else if (blanked[i] === ')' && brackets === 0 && closesAside(blanked, i)) return i;
  }
  return -1;
}

/** Whether `text` starts inside a bold span or an aside, as rows the old capture segmenter cut do.
 * Repair reads this; admission does not, since capture drops a sentence the split cut out of an aside. */
export function startsInsideCut(text: string): boolean {
  return opensInsideBold(text) || asideCloseOffset(text) >= 0;
}

function isDanglingAssertion(text: string): boolean {
  const bare = bareText(text);
  // Only a lowercase start is a cut: "To rebuild the index, run ..." opens an instruction.
  if (/^(?:to|and|for)\s/.test(bare) && bare.length < FRAGMENT_MAX_CHARS) return true;
  // Prepositions, modals and "is" can end a whole sentence ("the branch it merges into"), so only
  // cut-off endings count.
  if (
    /\b(?:to be|has been|will be|instead of|rather than|such as|than|because|if|unless|when|until|and|or|but)$/i.test(
      bare,
    ) ||
    /\b(?:the|a|an)$/.test(bare)
  ) {
    return true;
  }
  return /^(?:if|unless|when|while|until)\b/.test(bare) && isBareCondition(bare);
}

/** A capitalised short condition may carry its rule with no comma: "When CI fails we retry
 * once". */
function isPossibleFragment(text: string): boolean {
  const bare = bareText(text);
  return (
    POSSIBLE_CUT_ENDING.test(bare) ||
    (/^(?:If|Unless|When|While|Until)\b/.test(bare) && isBareCondition(bare))
  );
}

const OUTCOME_LEAD = new RegExp(
  String.raw`^(?:succeeds?|succeeded|fails?|failed|passes|passed|completed|done|successful|success|` +
    String.raw`returned|returns|inserted|updated|deleted)\b`,
  'i',
);
const OUTCOME_DETAIL = new RegExp(
  String.raw`\b(?:for|on|in|at|to|from|with|without|by|after|before|under|is|are|was|were|be|been|` +
    String.raw`will|can|must|should|never|always)\b`,
  'i',
);
// "Failed jobs retry three times": the lead word describes a plural that then does something.
// "Updated docs across packages" and "Updated tests and docs" hold no verb of their own.
const OUTCOME_ADJECTIVE = new RegExp(
  String.raw`^(?:failed|completed|updated|deleted|inserted|returned|successful)\s+(?:[a-z-]+\s+)?[a-z-]+s\s+` +
    String.raw`(?!(?:and|or|plus|across|via|per|this|that|the|all|total|last|yesterday|again|\w+ly)\b)[a-z]{3,}\s+\S`,
  'i',
);

/** Each "(...)" up to the first ")" becomes one space, as text.replace(/\([^)]*\)/g, ' ') does,
 * in one pass. */
function blankAsides(text: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const open = text.indexOf('(', from);
    // No ")" after this "(" means none after any later "(" either, so the scan ends here.
    const close = open < 0 ? -1 : text.indexOf(')', open + 1);
    if (close < 0) return out + text.slice(from);
    out += `${text.slice(from, open)} `;
    from = close + 1;
  }
}

function isSubjectlessOutcome(text: string): boolean {
  const lead = OUTCOME_LEAD.exec(text);
  if (lead === null || RELATION_WORD.test(text) || OUTCOME_ADJECTIVE.test(text)) return false;
  // "Returns 404 for unknown ids" and "Deleted rows must stay deleted" say when or what; "returned
  // 3 matching rows" does not.
  return !OUTCOME_DETAIL.test(blankAsides(text.slice(lead[0].length)));
}

// `(?:.*\S)?` ends the quoted command on a non-space, so it and `\s+` never share a run of spaces
// (no ReDoS).
const OUTPUT_LINE = new RegExp(
  String.raw`^(?:\$\s|>\s|(?:stdout|stderr|exit code):|Command\s+['"](?:.*\S)?\s+failed\b|` +
    String.raw`Traceback\b|npm\s+(?:ERR|WARN)\b|error\s+TS\d+\b)`,
  'i',
);
const STACK_FRAME = /^at\s+\S.*:\d+(?::\d+)?\)?$/;
const ERROR_LEAD = /^(?:[\w.$]+Error|[\w.$]+Exception):\s/;
// Log lines say "after" and "while" too, so only a rule word frees a timestamp or level lead: a
// dated freeze saying never merge.
const LOG_LEADS = [
  /^\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-][\d:]+)?\s+(?:\[?\w+\]?\s+)?/,
  /^\[(?:info|warn|error|debug)\]/i,
];
const DATA_LEADS = [/^\{\s*["']?[\w$-]+["']?\s*:/, /^\[\s*(?:[{["]|-?\d[\d.]*\s*[,\]])/];

/** Prose after the last closing bracket: "{ retries: 3 } is the default policy". */
function hasProseAfterData(text: string): boolean {
  const tail = text.slice(Math.max(text.lastIndexOf('}'), text.lastIndexOf(']')) + 1);
  return (tail.match(/\p{L}{2,}/gu) ?? []).length >= 2;
}

function isRawOutput(text: string): boolean {
  if (OUTPUT_LINE.test(text) || STACK_FRAME.test(text)) return true;
  if (ERROR_LEAD.test(text)) return !RELATION_WORD.test(text) && !RULE_WORD.test(text);
  if (LOG_LEADS.some((lead) => lead.test(text))) return !RULE_WORD.test(text);
  return DATA_LEADS.some((lead) => lead.test(text)) && !hasProseAfterData(text);
}

/** Names automatic-capture defects without inventing missing context. */
export function assessAutomaticMemory(content: string): AutomaticMemoryAssessment {
  const text = content.trim();
  let reason: AutomaticMemoryDefect | null = null;
  if (text.length < MIN_MEMORY_CHARS) reason = 'too-short';
  else if (isRoutineReleaseActivity(text)) reason = 'release-activity';
  else if (isRawOutput(text)) reason = 'raw-output';
  else if (isDanglingAssertion(text)) reason = 'sentence-fragment';
  else if (isSubjectlessOutcome(text)) reason = 'subjectless-outcome';
  else if (isPossibleFragment(text)) reason = 'possible-fragment';
  else if (substantiveWordCount(text) < MIN_SUBSTANTIVE_WORDS) reason = 'too-vague';
  else if (isShortAndUnspecific(text)) reason = 'no-specificity';
  return { accepted: reason === null || reason === 'possible-fragment', reason };
}

/** Reasons the heuristics can get wrong: repair only lists them for review and derivation still
 * admits them. */
const UNCERTAIN_REASONS: ReadonlySet<AutomaticMemoryDefect> = new Set([
  'too-short',
  'possible-fragment',
  'too-vague',
  'no-specificity',
]);

export function isCertainReason(reason: AutomaticMemoryDefect | null): boolean {
  return reason !== null && !UNCERTAIN_REASONS.has(reason);
}

/** The bar for sleep's derived memories and for repair: a defect the checks are sure of, else
 * null. */
export function certainDefect(content: string): AutomaticMemoryDefect | null {
  const { reason } = assessAutomaticMemory(content);
  return isCertainReason(reason) ? reason : null;
}

/** The defect repair and the audit find in a stored text: admission's, but a start inside a bold span
 * or an aside outranks an uncertain reason. */
export function storedDefect(text: string): AutomaticMemoryDefect | null {
  const { reason } = assessAutomaticMemory(text);
  return !isCertainReason(reason) && startsInsideCut(text.trim()) ? 'sentence-fragment' : reason;
}

// Watch failures ('autolearn') and tool failures keep a fixed "Command 'x' failed" format by
// design, so they are not judged.
const AUTOMATIC_SOURCES = new Set(['capture', 'git-learn', 'git', 'consolidation']);
// Promote and share rewrite the source but keep the tags, so the writer's tag still marks a copy;
// elsewhere a person may set it.
const AUTOMATIC_TAGS = new Set(['captured', COMPACTION_MEMORY_TAG, 'git-learned']);
const COPY_SOURCE = /^(?:promoted|shared):/;
export const BUNDLE_HEADER =
  /^\[Consolidated(?: from| pattern from) \d+ related memor(?:y|ies)(?:, newest first)?\]\n\n/;

type Provenance = Pick<
  MemoryEntry,
  'source' | 'confidence' | 'content' | 'extractedFrom' | 'dagLevel' | 'tags'
>;

/**
 * A row hippo wrote that no person vouched for. Invalidation or a replacing decision turns observed,
 * inferred or verified into stale, so the tag keeps a person's stamp.
 */
export function isAutomaticEntry(entry: Provenance): boolean {
  if (entry.confidence === 'verified' || entry.tags.includes(WAS_VERIFIED_TAG)) return false;
  return (
    AUTOMATIC_SOURCES.has(entry.source) ||
    entry.source.startsWith(COMPACTION_SOURCE_PREFIX) ||
    (COPY_SOURCE.test(entry.source) && entry.tags.some((tag) => AUTOMATIC_TAGS.has(tag))) ||
    entry.extractedFrom !== null ||
    entry.dagLevel >= DAG_LEVEL.extracted ||
    BUNDLE_HEADER.test(entry.content)
  );
}

/**
 * A bundle's parts are other rows' words, possibly a person's, so a bundle is sure to be junk only
 * when every part is.
 */
function bundleParts(entry: Pick<MemoryEntry, 'content'>): string[] {
  return BUNDLE_HEADER.test(entry.content)
    ? heldTexts({ content: entry.content, source: 'consolidation' })
    : [];
}

function hasCertainDefect(entry: Pick<MemoryEntry, 'content'>): boolean {
  const parts = bundleParts(entry);
  return (parts.length > 0 ? parts : [entry.content]).every((text) => certainDefect(text) !== null);
}

/**
 * The audit's check: a person's row is never judged, and a bundle is flagged only when every part
 * is, as reuse and recent context judge it.
 */
export function automaticDefect(entry: Provenance): AutomaticMemoryDefect | null {
  if (!isAutomaticEntry(entry)) return null;
  const parts = bundleParts(entry);
  const reasons = (parts.length > 0 ? parts : [entry.content.trim()]).map(storedDefect);
  return reasons.every((reason) => reason !== null) ? (reasons[0] ?? null) : null;
}

/**
 * Whether sleep may derive from a row or share it: a person's text and watch failures always,
 * hippo's own text only without a certain defect.
 */
export function isReusable(entry: Provenance): boolean {
  return !isAutomaticEntry(entry) || !hasCertainDefect(entry);
}

/** Short text that names no path, number, proper name or code. */
export function isShortAndUnspecific(text: string): boolean {
  return text.length < SPECIFIC_DETAIL_CHARS && hasNoSpecificity(text);
}

/** The person floor's fragment test, on trimmed text. */
export function isFragment(text: string): boolean {
  return /^(?:to|for|and) /.test(text) && text.length < FRAGMENT_MAX_CHARS;
}

/** Admission check for text no person typed: capture and compaction items. */
export function isContentWorthStoring(content: string): boolean {
  return assessAutomaticMemory(content).accepted;
}

/** Recent-context floor: rows hippo wrote meet the automatic check, a person's rows only the
 * older, looser floor. */
export function isWorthSurfacing(entry: MemoryEntry): boolean {
  if (isAutomaticEntry(entry)) {
    return bundleParts(entry).length > 0
      ? !hasCertainDefect(entry)
      : isContentWorthStoring(entry.content);
  }
  const text = entry.content.trim();
  return (
    text.length >= MIN_MEMORY_CHARS &&
    !isReleaseCommitNoise(text) &&
    !isFragment(text) &&
    substantiveWordCount(text) >= MIN_SUBSTANTIVE_WORDS &&
    !isShortAndUnspecific(text)
  );
}
