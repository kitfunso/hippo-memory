// What a person types after --as-of, --from, --to and --since: a day no calendar has is refused, and a plain day
// runs from its first to its last millisecond in the person's own zone.
import { expect, it, vi } from 'vitest';
import { dateFlagMs, parseAsOfFlag, sinceMsFlag } from '../../src/surface/cli/flag-values.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

const two = (n: number): string => String(n).padStart(2, '0');
const dayText = (d: Date): string => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;

/** The days of the Gregorian calendar, with no help from Date. */
function daysIn(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Spellings JavaScript reads as a date, 30 February as 2 March in each.
const SPELLINGS: ReadonlyArray<(year: number, month: number, day: number) => string> = [
  (y, m, d) => `${y}-${two(m)}-${two(d)}`,
  (y, m, d) => ` ${y}-${two(m)}-${two(d)}`,
  (y, m, d) => `${y}-${two(m)}-0${two(d)}`,
  (y, m, d) => `${y}/${m}/${d}`,
  (y, m, d) => `${two(m)}/${two(d)}/${y}`,
  (y, m, d) => `${MONTHS[m - 1]} ${d} ${y}`,
  (y, m, d) => `${d} ${MONTHS[m - 1]} ${y}`,
];
const TIMES = ['', ' 09:30', ' 23:30:31.30', ' 23:30 PST', ' 00:29 +1400', ' 23:31:29Z'];
const ZONES = ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];

const refuses = (read: () => number | string | undefined): boolean => {
  try {
    return Number.isNaN(read());
  } catch {
    return true;
  }
};

it('every date flag refuses a day that no calendar has, and takes every day that one has', async () => {
  const parts = both(both(int(1900, 2026), int(1, 12)), both(int(1, 31), both(pick(SPELLINGS), pick(TIMES))));
  // Each refusal prints its line, and there are hundreds.
  vi.spyOn(console, 'error').mockImplementation(() => {});
  let missing = 0;
  await forAll(30, 3000, both(parts, pick(ZONES)), ([[[year, month], [day, [spell, time]]], zone]) => {
    vi.stubEnv('TZ', zone);
    const text = spell(year, month, day) + time;
    const exists = day <= daysIn(year, month);
    if (!exists) missing++;
    const reads = {
      asOf: () => parseAsOfFlag({ 'as-of': text }),
      auditSince: () => dateFlagMs(text),
      importSince: () => sinceMsFlag({ since: spell(2025, month, day) + time }),
    };
    const in2025 = day <= daysIn(2025, month);
    expect(Object.values(reads).map(refuses)).toEqual([!exists, !exists, !in2025]);
  });
  expect(missing).toBeGreaterThan(20);
});

it.each(['2026-02-28', ' 2026-02-28 ', '2026/2/28', '2026-2-28'])('the day %j covers its last millisecond', (day) => {
  vi.stubEnv('TZ', 'Pacific/Auckland');
  expect(parseAsOfFlag({ 'as-of': day })).toBe('2026-02-28T10:59:59.999Z');
});

it('the end of a typed day is its last millisecond in every time zone, on days when the clocks change too', () => {
  const wrong: string[] = [];
  for (const zone of Intl.supportedValuesOf('timeZone')) {
    vi.stubEnv('TZ', zone);
    for (let i = 0; i < 365; i++) {
      const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
      const end = Date.parse(parseAsOfFlag({ 'as-of': day })!);
      if (dayText(new Date(end)) !== day || dayText(new Date(end + 1)) === day) wrong.push(`${zone} ${day}`);
    }
  }
  expect(wrong).toEqual([]);
});
