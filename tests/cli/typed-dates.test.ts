// What a person types after --as-of, --from, --to and --since: a day no calendar has is refused, and a plain day
// runs from its first to its last millisecond in the person's own zone.
import { expect, it, onTestFinished, vi } from 'vitest';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { makeEnv } from '../_helpers/cli-env.js';
import { removeDir } from '../_helpers/remove-dir.js';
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

it.each(['2026-02-28', ' 2026-02-28 ', '2026/2/28', '2026-2-28', '02/28/2026', 'Feb 28 2026', '28 February 2026'])(
  'the day %j covers its last millisecond',
  (day) => {
    vi.stubEnv('TZ', 'Pacific/Auckland');
    expect(parseAsOfFlag({ 'as-of': day })).toBe('2026-02-28T10:59:59.999Z');
  },
);

it('a year of two digits is no day', () => {
  vi.stubEnv('TZ', 'Asia/Tokyo');
  const taken = ['1/5/30', '12/31/29', 'Jan 5 30', '5 Jan 30', '2/28/30 10:00', '1/5/30 UTC'].map((text) =>
    dateFlagMs(text),
  );
  const refused = ['2/30/30', '96-02-30', '2/30/26', 'Feb 30 30', '30 Feb 30', '2/30', 'Feb 30'].map((text) =>
    dateFlagMs(text),
  );
  expect(taken.map((ms) => new Date(ms).getFullYear())).toEqual([2030, 2029, 2030, 2030, 2030, 2030]);
  expect(refused.every(Number.isNaN)).toBe(true);
});

it.each(['2026-02-28Z', 'Feb 28 2026 GMT', '2026-02-27 GMT-2400', '2026-02-28T00:00Z'])(
  '%j names a moment, not a day of the reader',
  (text) => {
    vi.stubEnv('TZ', 'America/New_York');
    expect(parseAsOfFlag({ 'as-of': text })).toBe('2026-02-28T00:00:00.000Z');
  },
);

it.each(['2026', '2026-01', '2026-1', '2026/01', 'Jan 2026'])(
  '%j names no day, so it means the first moment of it',
  (text) => {
    vi.stubEnv('TZ', 'America/New_York');
    expect(parseAsOfFlag({ 'as-of': text })).toBe('2026-01-01T05:00:00.000Z');
  },
);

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

it.each([
  ['recall --as-of', (date: string) => ['recall', 'gate', '--as-of', date]],
  ['explain --as-of', (date: string) => ['explain', 'gate', '--as-of', date]],
  ['policy asof', (date: string) => ['policy', 'asof', date]],
  ['policy new --from', (date: string) => ['policy', 'new', 'gate', '--text', 'opens at eight', '--from', date]],
  [
    'policy new --to',
    (date: string) => ['policy', 'new', 'gate', '--text', 'opened', '--from', '2019-01-01', '--to', date],
  ],
  ['predict --target', (date: string) => ['predict', 'Alder ships', '--class', 'release', '--target', date]],
  ['audit list --since', (date: string) => ['audit', 'list', '--since', date]],
  ['github backfill --since', (date: string) => ['github', 'backfill', '--repo', 'alder/birch', '--since', date]],
  ['slack backfill --since', (date: string) => ['slack', 'backfill', '--channel', 'C1', '--since', date]],
])('hippo %s takes a day in words, a plain day and a full ISO time, and refuses 30 February', async (_verb, args) => {
  const { cwd, globalRoot } = makeEnv('typed-dates');
  onTestFinished(() => removeDir(cwd));
  // The two imports read their date before their first request, and this one goes nowhere.
  vi.stubGlobal('fetch', () => Promise.reject(new Error('no network in this test')));
  onTestFinished(() => void vi.unstubAllGlobals());
  const env = {
    ...process.env,
    HIPPO_HOME: globalRoot,
    HOME: cwd,
    USERPROFILE: cwd,
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
    GITHUB_TOKEN: 'made-up',
    SLACK_BOT_TOKEN: 'made-up',
  };
  const taken = async (date: string): Promise<boolean> => {
    const { status, stderr } = await runCliAs(args(date), { cwd, env });
    const refused = /is not a valid ISO date|Invalid --since/.test(stderr);
    if (refused) expect(status, date).toBe(1);
    return !refused;
  };
  for (const date of ['Jan 1 2020', '2020-01-01', '2020-01-01T09:30:00Z', '2020-01-01T09:30:00.000+02:00']) {
    expect(await taken(date), date).toBe(true);
  }
  for (const date of ['2020-02-30', 'Feb 30 2020', '2020-02-30T09:30:00Z']) expect(await taken(date), date).toBe(false);
});
