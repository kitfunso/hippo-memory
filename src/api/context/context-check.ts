// The small-model check of prompt recall: which of the found notes help with the prompt.
import type { MemoryEntry } from '../../base/memory/entry.js';
import { shownText } from '../../base/memory/lead-in.js';
import type { Llm } from '../../base/ports/llm.js';
import { PROMPT_RECALL_MAX_CHARS } from '../../base/rank/prompt-recall.js';
import { wallMs } from '../../base/util/deadline.js';
import { log } from '../../base/util/log.js';
import { redactSecretsWide, SECRET_TAGS } from '../../base/util/secret-detect.js';
import { localDay } from '../../base/util/token-text.js';
import { askModel } from '../../domain/llm/ask-model.js';
import { readMarks } from '../../domain/llm/marks.js';
import { promptNotesByRank, type NoteMarks, type PromptRankInput } from './context-select.js';

const WHAT = 'note check (smallModel.checkRecall)';
const MODEL = 'claude-sonnet-5-6';
const MAX_TOKENS = 4096;
/** A prompt waits this long for its marks at most. */
const LONGEST_MS = 3000;
/** With less time left than this, no question is worth its price. */
const SHORTEST_MS = 1000;
const MAX_NOTES = 20;
const MAX_NOTE_CHARS = 2000;
const MARKS: ReadonlySet<string> = new Set(['FITS', 'NO', 'UNKNOWN']);

// The marks were measured with these words, so change none of them.
const QUESTION =
  'Below are messages that people typed to a coding assistant, each from another team. Under each ' +
  'message are notes that a word search found in the notes of that team. The search often finds ' +
  'notes that do not help. Mark each note.\n' +
  '\n' +
  'FITS - the note holds information that the person needs for this message, and it holds for the ' +
  'situation in the message on that day.\n' +
  'NO - the note is only about the same topic, is about another customer, place, system or case, ' +
  'holds only under a condition that is not met, or is no longer valid on that day. It is normal ' +
  'that all notes under a message are NO.\n' +
  'UNKNOWN - you cannot tell from the text.\n' +
  '\n' +
  '{cases}\n' +
  '\n' +
  'Answer with one line for each note and nothing else, in this form:\n' +
  '<message>.<note>: <mark>\n';

interface Note {
  readonly id: string;
  readonly text: string;
}

// A note or a prompt with a line of its own could write a line of the list.
const oneLine = (text: string): string => text.replace(/[\n\v\f\r\u0085\u2028\u2029]+/g, ' ');

/** The first 20 notes that may go out, each masked alone so that no mask reaches the next one. */
function notesToAsk(ranked: readonly MemoryEntry[]): Note[] {
  const notes: Note[] = [];
  for (const entry of ranked) {
    if (entry.tags.some((tag) => SECRET_TAGS.has(tag.toLowerCase()))) continue;
    const masked = redactSecretsWide(shownText(entry));
    if (masked.length > MAX_NOTE_CHARS) continue;
    notes.push({ id: entry.id, text: oneLine(masked) });
    if (notes.length === MAX_NOTES) break;
  }
  return notes;
}

function questionOf(prompt: string, now: Date, notes: readonly Note[]): string {
  const message = oneLine(redactSecretsWide(prompt).slice(0, PROMPT_RECALL_MAX_CHARS));
  const cases = [
    `MESSAGE 1 (today is ${localDay(now.toISOString())}): ${message}`,
    ...notes.map(({ text }, at) => `1.${at + 1}  ${text}`),
  ].join('\n');
  // A function, so that a `$` in a note stays as written.
  return QUESTION.replace('{cases}', () => cases);
}

/** The allowed mark of each note the reply names, by note id, in the order asked. */
function marksOf(reply: string, notes: readonly Note[]): NoteMarks {
  const keys = notes.map((_, at) => `1.${at + 1}`);
  const read = readMarks(reply, keys);
  const marks = new Map<string, string>();
  notes.forEach(({ id }, at) => {
    const mark = read.get(keys[at]!);
    if (mark !== undefined && MARKS.has(mark)) marks.set(id, mark);
  });
  return marks;
}

/** Asks `llm` to mark the found notes of one prompt, and ends by `askModelBy` (wall clock ms).
 * Empty when there is no note, no time or no answer to read, which leaves the hook as it was. */
export async function noteMarks(
  llm: Llm,
  input: PromptRankInput,
  askModelBy: number,
): Promise<NoteMarks> {
  const notes = notesToAsk(promptNotesByRank(input));
  if (notes.length === 0) return new Map();
  const question = questionOf(input.opts.prompt ?? '', input.plan.now, notes);
  const left = askModelBy - wallMs();
  const reply = await askModel(llm, question, {
    what: WHAT,
    model: MODEL,
    maxTokens: MAX_TOKENS,
    timeoutMs: left < SHORTEST_MS ? 0 : Math.min(left, LONGEST_MS),
    log: (line, options) => log.warn(line, options?.fields),
  });
  if (!reply.ok) return new Map();
  const marks = marksOf(reply.text, notes);
  if (marks.size === 0) log.warn(`${WHAT} skipped: the reply held no mark`);
  return marks;
}
