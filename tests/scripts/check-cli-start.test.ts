import { describe, expect, it } from 'vitest';
import { measureStartPath, reportStartPath } from '../../scripts/checks/check-cli-start.mjs';

const modules = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `dist/${prefix}${i}.js`);

const CORE = modules('core', 5);
const ROWS = { remember: 2, recall: 3, hook: 0 };

function probes() {
  return {
    remember: [...CORE, ...modules('remember', 2)],
    recall: [...CORE, ...modules('recall', 3)],
    hook: [...CORE],
  };
}

function inEveryVerb(loads: Record<string, string[]>, name: string) {
  return Object.fromEntries(Object.entries(loads).map(([verb, loaded]) => [verb, [...loaded, name]]));
}

function failures(loads: Record<string, string[]>, recorded: string[] = CORE, rows: Record<string, number> = ROWS) {
  const { added, verbs } = measureStartPath(loads, recorded, rows);
  const failing = verbs.filter((row) => row.over);
  return { core: added, verbs: Object.fromEntries(failing.map((row) => [row.verb, row.extra])) };
}

describe('measureStartPath', () => {
  it('passes at the recorded core and the verb ceilings, and counts each verb beyond the core', () => {
    const { core, added, verbs } = measureStartPath(probes(), CORE, ROWS);
    expect(core).toEqual(CORE);
    expect(added).toEqual([]);
    expect(verbs.map((row) => [row.verb, row.extra.length])).toEqual([
      ['remember', 2],
      ['recall', 3],
      ['hook', 0],
    ]);
    expect(failures(probes())).toEqual({ core: [], verbs: {} });
  });

  it('fails only the core row, naming the module, for a module added to every verb', () => {
    const loads = inEveryVerb(probes(), 'dist/new-shared.js');
    expect(failures(loads)).toEqual({ core: ['dist/new-shared.js'], verbs: {} });
    expect(failures(loads, [...CORE, 'dist/new-shared.js'])).toEqual({ core: [], verbs: {} });
  });

  it('fails only that verb row, naming the module, for a module added to one verb', () => {
    const loads = { ...probes(), recall: [...probes().recall, 'dist/new-recall.js'] };
    expect(failures(loads)).toEqual({ core: [], verbs: { recall: [...modules('recall', 3), 'dist/new-recall.js'] } });
    expect(failures(loads, CORE, { ...ROWS, recall: ROWS.recall + 1 })).toEqual({ core: [], verbs: {} });
  });

  it('fails the core row and one verb row together when the core grows and a verb adds its own module', () => {
    const loads = inEveryVerb(probes(), 'dist/new-shared.js');
    loads.remember.push('dist/new-remember.js');
    expect(failures(loads)).toEqual({
      core: ['dist/new-shared.js'],
      verbs: { remember: [...modules('remember', 2), 'dist/new-remember.js'] },
    });
  });

  it('names only the new module when a verb drops a shared module and another is then added to every verb', () => {
    const shifted = { ...probes(), hook: CORE.slice(1) };
    expect(failures(shifted)).toEqual({ core: [], verbs: {} });
    expect(failures(inEveryVerb(shifted, 'dist/new-shared.js'))).toEqual({
      core: ['dist/new-shared.js'],
      verbs: {},
    });
  });

  it('names the module and no verb row when an existing module reaches the last verb that lacked it', () => {
    const before = {
      remember: [...probes().remember, 'dist/spread.js'],
      recall: [...probes().recall, 'dist/spread.js'],
      hook: [...CORE],
    };
    const rows = { remember: 3, recall: 4, hook: 0 };
    expect(failures(before, CORE, rows)).toEqual({ core: [], verbs: {} });
    expect(failures({ ...before, hook: [...CORE, 'dist/spread.js'] }, CORE, rows)).toEqual({
      core: ['dist/spread.js'],
      verbs: {},
    });
  });

  it('never fails for a module that a verb stopped loading', () => {
    const loads = { remember: probes().remember.slice(1), recall: probes().recall.slice(0, -1), hook: CORE.slice(2) };
    expect(failures(loads)).toEqual({ core: [], verbs: {} });
  });

  it('throws, naming the verb, when a verb has no ceiling row or a row has no verb', () => {
    const { remember, recall } = ROWS;
    expect(() => measureStartPath(probes(), CORE, { remember, recall })).toThrow(/one row per verb.*"hook"/);
    expect(() => measureStartPath(probes(), CORE, { ...ROWS, dedup: 1 })).toThrow(/one row per verb.*"dedup"/);
  });
});

describe('reportStartPath', () => {
  const listedUnder = (lines: string[], headline: RegExp) => {
    const at = lines.findIndex((line) => headline.test(line));
    const names: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (!line.startsWith('  ')) break;
      names.push(line);
    }
    return { count: Number(headline.exec(lines[at])?.[1]), names };
  };

  it('states the number of modules it lists, even after another verb shrank the core', () => {
    const loads = { ...probes(), hook: CORE.slice(1), remember: [...probes().remember, 'dist/new-remember.js'] };
    const { lines, failed } = reportStartPath(measureStartPath(loads, CORE, ROWS));
    const { count, names } = listedUnder(lines, /FAIL hippo remember loads (\d+) dist modules beyond the shared core/);
    expect(failed).toBe(true);
    expect(count).toBe(3);
    expect(names).toEqual([...modules('remember', 2), 'dist/new-remember.js'].map((name) => `  ${name}`));
  });

  it('states the number of shared modules it lists and says how to record them', () => {
    const loads = inEveryVerb(inEveryVerb(probes(), 'dist/shared-a.js'), 'dist/shared-b.js');
    const { lines } = reportStartPath(measureStartPath(loads, CORE, ROWS));
    const { count, names } = listedUnder(lines, /FAIL (\d+) dist modules load in every verb but are not recorded/);
    expect(count).toBe(2);
    expect(names).toEqual(['  dist/shared-a.js', '  dist/shared-b.js']);
    expect(lines.join('\n')).toContain('--write');
  });

  it('prints one ok line per row and does not fail at the recorded core', () => {
    const { lines, failed } = reportStartPath(measureStartPath(probes(), CORE, ROWS));
    expect(failed).toBe(false);
    expect(lines).toHaveLength(4);
    expect(lines.every((line) => line.startsWith('check-cli-start: ok '))).toBe(true);
  });
});
