// Reads a text or JSON file from disk; src/base/util/json.ts holds the value type and its guards.
import * as fs from 'node:fs';
import { ignoringCodes, PATH_UNREADABLE } from '../base/util/expected-errors.js';
import { parseJson, tryParseJson, type JsonValue } from '../base/util/json.js';

/** The file's text with a leading byte order mark dropped. Windows PowerShell 5.1 writes one, and
 * `>` there writes UTF-16, which shows in the mark; every other file is read as UTF-8. */
export function readTextFile(file: string): string {
  const bytes = fs.readFileSync(file);
  const isUtf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  return new TextDecoder(isUtf16 ? 'utf-16le' : 'utf-8').decode(bytes);
}

/** The file's JSON, with one leading byte order mark dropped. */
export function readJsonFile(file: string): JsonValue {
  return parseJson(readTextFile(file));
}

/** The file's JSON, or undefined when the path holds nothing readable or the text is not JSON. */
export function tryReadJsonFile(file: string): JsonValue | undefined {
  return ignoringCodes(PATH_UNREADABLE, () => tryParseJson(readTextFile(file)));
}
