// A log line is one line for any reader: no value a caller logs can start a second one, in either format.
import { describe, expect, it } from 'vitest';
import { formatFields, formatLogJson, formatLogLine, plainLine, sanitizeLogMessage } from '../../src/base/util/log.js';
import { arr, both, forAll, map, pick } from '../_helpers/property.js';

// Every character that Unicode, JavaScript or a terminal takes for the end of a line.
const LINE_ENDS = ['\n', '\r', '\r\n', '\v', '\f', '\x1c', '\x1d', '\x1e', '\u0085', '\u2028', '\u2029'];
const text = map(arr(pick(['cedar', ' ', '"', '=', '\\', '[hippo] error: forged', ...LINE_ENDS]), 0, 8), (p) =>
  p.join(''),
);

describe('one log entry is one line', () => {
  it('in the plain and the JSON form, in a field and in a printed name, for any text', async () => {
    await forAll(3, 400, both(text, text), ([message, value]) => {
      const printed = {
        plain: formatLogLine('warn', message, { name: value }),
        json: formatLogJson('warn', message, { name: value }),
        fields: formatFields({ name: value }),
        name: plainLine(value),
        hookLine: sanitizeLogMessage(value),
      };
      for (const [form, line] of Object.entries(printed)) {
        expect(
          LINE_ENDS.filter((end) => line.includes(end)),
          form,
        ).toEqual([]);
      }
      expect(JSON.parse(printed.json)).toMatchObject({ level: 'warn' });
    });
  });

  it('keeps the words on both sides of a line end apart, and JSON gives the mark back', () => {
    for (const end of ['\n', '\u2028', '\u2029']) {
      expect(plainLine(`Alder${end}Birch`)).toBe('Alder Birch');
      expect(JSON.parse(formatLogJson('warn', `Alder${end}Birch`)).msg).toBe(`Alder${end}Birch`);
    }
  });
});
