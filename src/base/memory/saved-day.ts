// Which day the words of a memory were saved, and the text that shows it beside a printed memory.
import { CONNECTOR_SOURCE_TAGS } from '../util/trust-tags.js';
import { localDay } from '../util/token-text.js';
import { EXTRACTED_TAG, REFINED_TAG, type MemoryEntry } from './entry.js';
import { BUNDLE_HEADER } from './memory-quality.js';

const SUMMARY_TAGS: readonly string[] = ['dag-summary', 'dag-entity-profile'];
const FROM_NOTES_TAGS: readonly string[] = [EXTRACTED_TAG, REFINED_TAG, 'git-learned'];

type SavedRow = Pick<
  MemoryEntry,
  'id' | 'content' | 'tags' | 'source' | 'confidence' | 'created' | 'validFrom' | 'earliestAt'
>;

const hasTagOf = (row: SavedRow, tags: readonly string[]): boolean =>
  row.tags.some((tag) => tags.includes(tag));

// A plain promote names a folder and keeps `created`; a held copy names a project and gets a new one.
const HELD_COPY = /^promoted:(?!\/|\\|[A-Za-z]:[\\/])/;

/** When the words of a row were saved; null when hippo wrote it from older notes of an unknown day. */
export function savedAt(row: SavedRow): string | null {
  // An older release counted the range of a summary from the sleep that wrote its facts.
  if (hasTagOf(row, SUMMARY_TAGS)) return null;
  if (row.earliestAt) return row.earliestAt;
  // A copy keeps the header and the tags, while promote and share rewrite the source.
  if (BUNDLE_HEADER.test(row.content) || row.tags.includes('auto-promoted')) return null;
  if (row.source === 'project_brief') return null;
  if (row.id.startsWith('g_') && HELD_COPY.test(row.source)) return null;
  // `created` of a connector row is the day of the first text, `validFrom` that of the last edit.
  const edited = Date.parse(row.validFrom) > Date.parse(row.created);
  if (edited && hasTagOf(row, CONNECTOR_SOURCE_TAGS)) return null;
  // A replacement a person typed keeps the source of the old row but is stored as verified.
  if (row.confidence === 'verified') return row.created;
  if (row.source === 'consolidation' || hasTagOf(row, FROM_NOTES_TAGS)) return null;
  // An export row loses the source that would say if sleep wrote it.
  if (row.source.startsWith('import:') && row.confidence === 'inferred') return null;
  return row.created;
}

/** The oldest `savedAt` of the rows `ids` name; null for no ids, or when one is missing or has none. */
export function oldestSavedAt(ids: readonly string[], rows: readonly SavedRow[]): string | null {
  const byId = new Map(rows.map((row) => [row.id, row]));
  let oldest: string | null = null;
  for (const id of ids) {
    const row = byId.get(id);
    const at = row === undefined ? null : savedAt(row);
    if (at === null) return null;
    if (oldest === null || Date.parse(at) < Date.parse(oldest)) oldest = at;
  }
  return oldest;
}

/** The saved time of a joined row that lost `gone`: its own if all of them were younger, else that of `ids`. */
export function savedAtWithout(
  row: SavedRow,
  gone: readonly SavedRow[],
  ids: readonly string[],
  left: readonly SavedRow[],
): string | null {
  const own = row.earliestAt;
  const isYounger = (source: SavedRow): boolean =>
    Date.parse(savedAt(source) ?? '') > Date.parse(own ?? '');
  return own && gone.length > 0 && gone.every(isYounger) ? own : oldestSavedAt(ids, left);
}

const WHOLE_DAY = /^(\d{4})-(\d\d)-(\d\d)$/;

/** The local day the words of a row were saved, as YYYY-MM-DD; null when it is not known. */
export function savedDay(row: SavedRow): string | null {
  const at = savedAt(row);
  const day = at === null ? '' : localDay(at);
  return WHOLE_DAY.test(day) ? day : null;
}

/** `savedOn` on an item of a JSON answer; absent when the day is not known. */
export function savedOnField(row: SavedRow): { savedOn?: string } {
  const day = savedDay(row);
  return day === null ? {} : { savedOn: day };
}

const CLOSING_FENCE = /(?:^|\n)[ \t]*(?:`{3,}|~{3,})$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function dayParts(
  day: string | null | undefined,
): [date: string, month: string, year: string] | null {
  const [, year, month, date] = WHOLE_DAY.exec(day ?? '') ?? [];
  const name = MONTHS[Number(month) - 1];
  return year && date && name ? [String(Number(date)), name, year] : null;
}

/** ` (saved 20 Nov 2026)` for text with room for it; '' when the day is not known. */
export function savedText(row: SavedRow): string {
  const parts = dayParts(savedDay(row));
  return parts === null ? '' : ` (saved ${parts.join(' ')})`;
}

/** `text` with its day behind it, on its last line. */
export function dayBehind(text: string, day: string): string {
  if (day === '') return text;
  const body = text.trimEnd();
  // Words behind a closing code fence would keep the block open over the next memories.
  return CLOSING_FENCE.test(body) ? `${body}\n${day.trimStart()}` : `${body}${day}`;
}

/** ` 20Nov26` for a budgeted line whose bold text has ended; '' when the day is not known. */
export function savedMark(row: SavedRow): string {
  return shortDay(savedDay(row));
}

/** ` (20Nov26)` for a budgeted line where nothing else ends the text, from an item's `savedOn`. */
export function bracketedDay(savedOn: string | null | undefined): string {
  return shortDay(savedOn).replace(/^ (.+)$/, ' ($1)');
}

function shortDay(day: string | null | undefined): string {
  const parts = dayParts(day);
  if (parts === null) return '';
  const [date, month, year] = parts;
  return ` ${date}${month}${year.slice(2)}`;
}
