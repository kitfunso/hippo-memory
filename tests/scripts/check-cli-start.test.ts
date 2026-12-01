import { describe, expect, it } from 'vitest';
import { measureStartPath } from '../../scripts/checks/check-cli-start.mjs';

const modules = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => `file:///dist/${prefix}${i}.js`);

const CORE = modules('core', 5);
const ROWS = { remember: 2, recall: 3, hook: 0 };

function probes() {
  return {
    remember: [...CORE, ...modules('remember', 2)],
    recall: [...CORE, ...modules('recall', 3)],
    hook: [...CORE],
  };
}

function failingRows(loads: Record<string, string[]>, coreCeiling = CORE.length, rows: Record<string, number> = ROWS) {
  const { coreOver, verbs } = measureStartPath(loads, coreCeiling, rows);
  return [...(coreOver ? ['core'] : []), ...verbs.filter((row) => row.over).map((row) => row.verb)];
}

describe('measureStartPath', () => {
  it('counts the modules every verb loads once, and each verb only beyond them', () => {
    const { core, coreOver, verbs } = measureStartPath(probes(), CORE.length, ROWS);
    expect(core).toEqual(CORE);
    expect(coreOver).toBe(false);
    expect(verbs.map((row) => [row.verb, row.count])).toEqual([
      ['remember', 2],
      ['recall', 3],
      ['hook', 0],
    ]);
    expect(failingRows(probes())).toEqual([]);
  });

  it('fails only the core row for a module added to every verb, and passes once that row is raised by one', () => {
    const loads = Object.fromEntries(
      Object.entries(probes()).map(([verb, loaded]) => [verb, [...loaded, 'file:///dist/new-shared.js']]),
    );
    expect(failingRows(loads)).toEqual(['core']);
    expect(measureStartPath(loads, CORE.length, ROWS).core).toContain('file:///dist/new-shared.js');
    expect(failingRows(loads, CORE.length + 1)).toEqual([]);
  });

  it('fails only that verb row for a module added to one verb, lists it, and passes once the row is raised by one', () => {
    const loads = { ...probes(), recall: [...probes().recall, 'file:///dist/new-recall.js'] };
    expect(failingRows(loads)).toEqual(['recall']);
    const recall = measureStartPath(loads, CORE.length, ROWS).verbs.find((row) => row.verb === 'recall');
    expect(recall?.extra).toContain('file:///dist/new-recall.js');
    expect(failingRows(loads, CORE.length, { ...ROWS, recall: ROWS.recall + 1 })).toEqual([]);
  });

  it('fails nothing when one verb stops loading a shared module and the core shrinks', () => {
    const loads = { ...probes(), hook: CORE.slice(1) };
    const { core, verbs } = measureStartPath(loads, CORE.length, ROWS);
    expect(core).toEqual(CORE.slice(1));
    expect(verbs.map((row) => row.count)).toEqual([2, 3, -1]);
    expect(failingRows(loads)).toEqual([]);
  });

  it('fails a verb that adds its own module in the same run that the core shrinks', () => {
    const loads = {
      ...probes(),
      hook: CORE.slice(1),
      remember: [...probes().remember, 'file:///dist/new-remember.js'],
    };
    expect(failingRows(loads)).toEqual(['remember']);
  });
});
