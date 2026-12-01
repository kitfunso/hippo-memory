import { describe, expect, it } from 'vitest';
import {
  measureStartPath,
  parseBaseline,
  recordBaseline,
  reportStartPath,
  serializeBaseline,
} from '../../scripts/checks/check-cli-start.mjs';

type Loads = { flags: Record<string, string[]>; verbs: Record<string, string[]> };

const modules = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `dist/${prefix}${i}.js`);

const CORE = modules('core', 5);
const API = modules('api', 4);
const NEW = 'dist/new-module.js';
const RECALL_ONLY = 'dist/recall0.js';

function loads(): Loads {
  return {
    flags: { '--version': modules('version', 1), '--help': modules('help', 2) },
    verbs: {
      remember: [...CORE, ...API, ...modules('remember', 2)],
      recall: [...CORE, ...API, ...modules('recall', 3)],
      status: [...CORE, ...API, ...modules('status', 1)],
      hook: [...CORE, ...modules('hook', 1)],
    },
  };
}

function withModule(base: Loads, name: string, verbs: string[]): Loads {
  const grown = Object.fromEntries(
    Object.entries(base.verbs).map(([verb, loaded]) => [verb, verbs.includes(verb) ? [...loaded, name] : loaded]),
  );
  return { flags: base.flags, verbs: grown };
}

function failingRows(current: Loads, baseline: ReturnType<typeof recordBaseline>) {
  const measure = measureStartPath(current, baseline);
  return [
    ...measure.flags.filter((row) => row.over).map((row) => row.flag),
    ...measure.verbs.filter((row) => row.over).map((row) => row.verb),
  ];
}

function rowsThatFailOnePlus(base: Loads, baseline: ReturnType<typeof recordBaseline>) {
  const all = [...Object.keys(base.flags), ...Object.keys(base.verbs)];
  return all.map((row) => {
    const grown = {
      flags: Object.fromEntries(
        Object.entries(base.flags).map(([flag, loaded]) => [flag, flag === row ? [...loaded, NEW] : loaded]),
      ),
      verbs: withModule(base, NEW, [row]).verbs,
    };
    return [row, failingRows(grown, baseline)];
  });
}

describe('recordBaseline and measureStartPath', () => {
  it('passes at the recorded baseline, and a module added to any one row fails exactly that row', () => {
    const baseline = recordBaseline(loads());
    expect(baseline.core).toEqual(CORE);
    expect(baseline.verbs).toEqual({ hook: 1, recall: 7, remember: 6, status: 5 });
    expect(baseline.flags).toEqual({ '--help': modules('help', 2), '--version': modules('version', 1) });
    expect(failingRows(loads(), baseline)).toEqual([]);
    for (const [row, failing] of rowsThatFailOnePlus(loads(), baseline)) expect(failing).toEqual([row]);
  });

  it('fails the verb that imports a module group the others already load, names it, and --write leaves no free room', () => {
    const baseline = recordBaseline(loads());
    const grown = loads();
    grown.verbs.hook = [...grown.verbs.hook, ...API];
    expect(failingRows(grown, baseline)).toEqual(['hook']);
    const { lines } = reportStartPath(measureStartPath(grown, baseline));
    const hookAt = lines.findIndex((line) => line.includes('FAIL hippo hook loads 5 dist modules'));
    expect(hookAt).toBeGreaterThan(-1);
    expect(lines.slice(hookAt + 1, hookAt + 1 + 5)).toEqual([...modules('hook', 1), ...API].map((name) => `  ${name}`));

    const written = recordBaseline(grown);
    expect(failingRows(grown, written)).toEqual([]);
    expect(written.verbs.remember).toBe(2);
    const recallGrew = withModule(grown, NEW, ['recall']);
    expect(failingRows(recallGrew, written)).toEqual(['recall']);
    for (const [row, failing] of rowsThatFailOnePlus(grown, written)) expect(failing).toEqual([row]);
  });

  it('fails every verb row for a module added to every verb, with one grouped line naming it', () => {
    const baseline = recordBaseline(loads());
    const grown = withModule(loads(), NEW, ['remember', 'recall', 'status', 'hook']);
    expect(failingRows(grown, baseline)).toEqual(['remember', 'recall', 'status', 'hook']);
    const { lines, failed } = reportStartPath(measureStartPath(grown, baseline));
    expect(failed).toBe(true);
    expect(lines.filter((line) => line.includes(NEW))).toEqual([`  ${NEW}: new in all 4 verbs`]);
    expect(lines.filter((line) => line.startsWith('  dist/'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes('dist modules are new to the start path'))).toHaveLength(1);
    expect(lines.some((line) => line.includes('--write'))).toBe(true);
    expect(lines.some((line) => line.includes('lazy'))).toBe(true);
    expect(failingRows(grown, recordBaseline(grown))).toEqual([]);
  });

  it('fails the verbs that load a module added to all but one verb, with one line listing them', () => {
    const baseline = recordBaseline(loads());
    const grown = withModule(loads(), NEW, ['remember', 'recall', 'status']);
    expect(failingRows(grown, baseline)).toEqual(['remember', 'recall', 'status']);
    const { lines } = reportStartPath(measureStartPath(grown, baseline));
    expect(lines.filter((line) => line.includes(NEW))).toEqual([`  ${NEW}: new in remember, recall, status`]);
    expect(failingRows(grown, recordBaseline(grown))).toEqual([]);
  });

  it('fails only that verb for a module added to one verb', () => {
    const baseline = recordBaseline(loads());
    const grown = withModule(loads(), NEW, ['recall']);
    expect(failingRows(grown, baseline)).toEqual(['recall']);
    const { lines } = reportStartPath(measureStartPath(grown, baseline));
    expect(lines.filter((line) => line.includes(NEW))).toEqual([`  ${NEW}: new in recall`]);
    expect(lines.filter((line) => line.startsWith('  dist/'))).toEqual([`  ${NEW}: new in recall`]);
  });

  it('passes when a verb drops a shared module, and after --write every row is exact with no free room', () => {
    const baseline = recordBaseline(loads());
    const dropped = loads();
    dropped.verbs.hook = CORE.slice(1);
    expect(failingRows(dropped, baseline)).toEqual([]);
    const written = recordBaseline(dropped);
    expect(written.core).toEqual(CORE.slice(1));
    expect(written.verbs.remember).toBe(baseline.verbs.remember + 1);
    expect(failingRows(dropped, written)).toEqual([]);
    for (const [row, failing] of rowsThatFailOnePlus(dropped, written)) expect(failing).toEqual([row]);
  });

  it('never fails for modules a verb stopped loading', () => {
    const baseline = recordBaseline(loads());
    const trimmed = loads();
    trimmed.verbs.remember = trimmed.verbs.remember.slice(2);
    trimmed.verbs.recall = trimmed.verbs.recall.slice(0, -2);
    expect(failingRows(trimmed, baseline)).toEqual([]);
  });

  it('throws, naming the row, when a verb or a flag has no baseline row or a row has no verb', () => {
    const baseline = recordBaseline(loads());
    const { hook, ...withoutHook } = baseline.verbs;
    expect(() => measureStartPath(loads(), { ...baseline, verbs: withoutHook })).toThrow(/one row per verb.*"hook"/);
    expect(() => measureStartPath(loads(), { ...baseline, verbs: { ...baseline.verbs, dedup: hook } })).toThrow(
      /one row per verb.*"dedup"/,
    );
    expect(() => measureStartPath(loads(), { ...baseline, flags: { '--help': modules('help', 2) } })).toThrow(
      /one row per flag.*"--version"/,
    );
  });
});

describe('free room left by a drop', () => {
  const reportOf = (current: Loads, baseline: ReturnType<typeof recordBaseline>) =>
    reportStartPath(measureStartPath(current, baseline));

  it('fails a never-seen module that lands in the room a dropped module left, in the same change or a later one', () => {
    const baseline = recordBaseline(loads());
    const swapped = loads();
    swapped.verbs.recall = [...swapped.verbs.recall.filter((name) => name !== RECALL_ONLY), NEW];
    expect(failingRows(swapped, baseline)).toEqual([]);
    const { lines, failed } = reportOf(swapped, baseline);
    expect(failed).toBe(true);
    expect(lines.filter((line) => line.startsWith('  dist/'))).toEqual([`  ${NEW}: new in recall`]);
    expect(lines.some((line) => line.includes('--write'))).toBe(true);

    const dropped = loads();
    dropped.verbs.recall = dropped.verbs.recall.filter((name) => name !== RECALL_ONLY);
    expect(reportOf(dropped, baseline).failed).toBe(false);
    const later = withModule(dropped, NEW, ['recall']);
    expect(reportOf(later, baseline).failed).toBe(true);
    expect(reportOf(later, recordBaseline(later)).failed).toBe(false);
  });

  it('says that a drop left room, does not fail, and says nothing once --write has run', () => {
    const baseline = recordBaseline(loads());
    const dropped = loads();
    dropped.verbs.recall = dropped.verbs.recall.filter((name) => name !== RECALL_ONLY);
    const { lines, failed } = reportOf(dropped, baseline);
    expect(failed).toBe(false);
    const notes = lines.filter((line) => line.includes('load fewer modules than the baseline records'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('node scripts/checks/check-cli-start.mjs --write');
    const written = reportOf(dropped, recordBaseline(dropped));
    expect(written.lines).toHaveLength(6);
    expect(written.lines.every((line) => line.startsWith('check-cli-start: ok '))).toBe(true);
  });

  it('reports a drop but does not suggest --write as a lock-in while another row fails', () => {
    const baseline = recordBaseline(loads());
    const mixed = loads();
    mixed.verbs.remember = mixed.verbs.remember.filter((name) => name !== 'dist/remember0.js');
    mixed.verbs.recall = [...mixed.verbs.recall, NEW];
    const { lines, failed } = reportOf(mixed, baseline);
    expect(failed).toBe(true);
    const notes = lines.filter((line) => line.includes('load fewer modules than the baseline records'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).not.toContain('--write');
    expect(notes[0]).toContain('1 rows');
    expect(lines.filter((line) => line.includes('--write'))).toHaveLength(1);
  });

  it('names recorded core modules that no verb loads, without failing', () => {
    const baseline = recordBaseline(loads());
    const gone = loads();
    gone.verbs = Object.fromEntries(
      Object.entries(gone.verbs).map(([verb, loaded]) => [verb, loaded.filter((name) => name !== CORE[0])]),
    );
    expect(measureStartPath(gone, baseline).unloadedCore).toEqual([CORE[0]]);
    const { lines, failed } = reportOf(gone, baseline);
    expect(failed).toBe(false);
    expect(lines).toContain(`  ${CORE[0]}`);
    expect(measureStartPath(loads(), baseline).unloadedCore).toEqual([]);
    expect(reportOf(gone, recordBaseline(gone)).lines).toHaveLength(6);
  });
});

describe('flag rows', () => {
  it('fail the report, which sets the exit code, when --help or --version gains a module', () => {
    const baseline = recordBaseline(loads());
    for (const flag of ['--help', '--version']) {
      const grown = loads();
      grown.flags[flag] = [...grown.flags[flag], NEW];
      const { lines, failed } = reportStartPath(measureStartPath(grown, baseline));
      expect(failed).toBe(true);
      expect(lines.filter((line) => line.startsWith('check-cli-start: FAIL'))).toHaveLength(1);
    }
  });

  it('fail on a never-seen module that takes the place of a module the flag dropped', () => {
    const baseline = recordBaseline(loads());
    for (const flag of ['--help', '--version']) {
      const swapped = loads();
      swapped.flags[flag] = [...swapped.flags[flag].slice(1), NEW];
      expect(swapped.flags[flag]).toHaveLength(baseline.flags[flag].length);
      const { lines, failed } = reportStartPath(measureStartPath(swapped, baseline));
      expect(failed).toBe(true);
      expect(lines.filter((line) => line.startsWith('  dist/'))).toEqual([`  ${NEW}: new in ${flag}`]);
      expect(lines.filter((line) => line.startsWith('check-cli-start: FAIL'))).toHaveLength(1);
      const written = recordBaseline(swapped);
      expect(reportStartPath(measureStartPath(swapped, written)).failed).toBe(false);
    }
  });

  it('fail on a module other rows already load that takes the place of one the flag dropped', () => {
    const baseline = recordBaseline(loads());
    const swapped = loads();
    swapped.flags['--version'] = [...swapped.flags['--version'].slice(1), API[0]];
    const { lines, failed } = reportStartPath(measureStartPath(swapped, baseline));
    expect(failed).toBe(true);
    expect(lines).toContain(`  ${API[0]}`);
  });

  it('make a module they loaded known, so a verb that starts to load it is not called new', () => {
    const baseline = recordBaseline(loads());
    const grown = withModule(loads(), 'dist/help0.js', ['status']);
    expect(failingRows(grown, baseline)).toEqual(['status']);
    expect(measureStartPath(grown, baseline).fresh).toEqual([]);
  });

  it('do not fail when a flag only drops a module', () => {
    const baseline = recordBaseline(loads());
    const dropped = loads();
    dropped.flags['--help'] = dropped.flags['--help'].slice(1);
    const { lines, failed } = reportStartPath(measureStartPath(dropped, baseline));
    expect(failed).toBe(false);
    expect(lines.some((line) => line.includes('load fewer modules than the baseline records'))).toBe(true);
  });
});

describe('the baseline file', () => {
  it('is the same bytes for the same measurement in any order, sorted, and reads back whole', () => {
    const base = loads();
    const shuffled: Loads = {
      flags: Object.fromEntries(
        Object.entries(base.flags)
          .reverse()
          .map(([flag, loaded]) => [flag, [...loaded].reverse()]),
      ),
      verbs: Object.fromEntries(
        Object.entries(base.verbs)
          .reverse()
          .map(([verb, loaded]) => [verb, [...loaded].reverse()]),
      ),
    };
    const text = serializeBaseline(recordBaseline(base));
    expect(serializeBaseline(recordBaseline(shuffled))).toBe(text);
    expect(serializeBaseline(recordBaseline(base))).toBe(text);
    expect(text.endsWith('}\n')).toBe(true);
    const parsed = parseBaseline(text);
    expect(parsed).toEqual(recordBaseline(base));
    expect(parsed.core).toEqual([...parsed.core].sort());
    expect(parsed.beyondCore).toEqual([...parsed.beyondCore].sort());
    expect(Object.keys(parsed.verbs)).toEqual(Object.keys(parsed.verbs).sort());
    expect(Object.keys(parsed.flags)).toEqual(Object.keys(parsed.flags).sort());
    for (const names of Object.values(parsed.flags)) expect(names).toEqual([...names].sort());
  });

  it('rejects text that is not a baseline and says how to write one', () => {
    const body = (flags: string, verbs: string) =>
      `{"core": [], "beyondCore": [], "flags": ${flags}, "verbs": ${verbs}}`;
    const notBaselines = [
      '[]',
      '{}',
      'null',
      '{"core": [], "beyondCore": [], "flags": {}}',
      body('[]', '{}'),
      body('{}', '[]'),
      body('{"--help": 2}', '{}'),
      body('{}', '{"recall": "7"}'),
    ];
    for (const text of notBaselines) expect(() => parseBaseline(text)).toThrow(/--write/);
    expect(parseBaseline(body('{}', '{}')).verbs).toEqual({});
  });
});

describe('reportStartPath', () => {
  it('prints one ok line per row and does not fail at the baseline', () => {
    const { lines, failed } = reportStartPath(measureStartPath(loads(), recordBaseline(loads())));
    expect(failed).toBe(false);
    expect(lines).toHaveLength(6);
    expect(lines.every((line) => line.startsWith('check-cli-start: ok '))).toBe(true);
  });

  it('states the measured count on each failing row and lists the same number of modules under it', () => {
    const baseline = recordBaseline(loads());
    const grown = loads();
    grown.verbs.hook = [...grown.verbs.hook, ...API];
    const { lines } = reportStartPath(measureStartPath(grown, baseline));
    const hookAt = lines.findIndex((line) => /FAIL hippo hook loads (\d+) dist modules/.test(line));
    const count = Number(/loads (\d+) dist modules/.exec(lines[hookAt])?.[1]);
    const names = lines
      .slice(hookAt + 1)
      .filter((line, i, rest) => rest.slice(0, i + 1).every((l) => l.startsWith('  ')));
    expect(count).toBe(5);
    expect(names).toHaveLength(count);
  });
});
