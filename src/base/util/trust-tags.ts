// The tags that say where a memory's text came from, for every folder of base to read.

/** The tag each connector puts on its rows; a person's note under a public scope lacks it. */
export const CONNECTOR_SOURCE_TAGS: readonly string[] = ['source:slack', 'source:github'];

/** What every untrusted write (connector text, an imported file) carries, so it prints framed
 * whatever the detector said of it. */
export const UNTRUSTED_ORIGIN_TAG = 'untrusted-origin';

/** Beside UNTRUSTED_ORIGIN_TAG on text from an imported file; the colon keeps a heading's tag from
 * spelling it. */
export const FILE_ORIGIN_TAG = 'origin:file';

export const FILE_MARKS: readonly string[] = [UNTRUSTED_ORIGIN_TAG, FILE_ORIGIN_TAG];

/** The tags that search and rank read. The marks of a file note are no words of it, so they must
 * not move it in a result list. */
export function searchTags(tags: readonly string[]): readonly string[] {
  return tags.includes(FILE_ORIGIN_TAG) ? tags.filter((t) => !FILE_MARKS.includes(t)) : tags;
}

/** `searchTags` as SQL over the JSON text in `column`. */
export function searchTagsSql(column: string): string {
  const cut = FILE_MARKS.reduce((sql, tag) => `replace(${sql}, '"${tag}"', '""')`, column);
  return `CASE WHEN instr(${column}, '"${FILE_ORIGIN_TAG}"') > 0 THEN ${cut} ELSE ${column} END`;
}
