import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jobGraph } from '../../scripts/ci/job-graph.mjs';

const WORKFLOWS = '.github/workflows';
const MODE = 'needs.a.outputs.mode';
const CERTAIN = ['a', 'x'];
const SKIPPED = ['a'];
const CONDITIONAL = ['a', 'x?'];

describe('the if of a job that needs a job, as the job graph reads it', () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'job-graph-conditions-'));
    mkdirSync(join(root, WORKFLOWS), { recursive: true });
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const write = (condition: string) =>
    writeFileSync(
      join(root, WORKFLOWS, 'bad.yml'),
      [
        'on: pull_request',
        'jobs:',
        '  a:',
        '    runs-on: u',
        '  x:',
        '    needs: a',
        `    if: ${JSON.stringify(condition)}`,
        '    runs-on: u',
        '',
      ].join('\n'),
    );
  const listed = (condition: string): string[] => {
    write(condition);
    return jobGraph(root).pull_request['bad.yml'];
  };

  it.each([
    [`${MODE} && false`, SKIPPED],
    [`${MODE} && ''`, SKIPPED],
    [`${MODE} || true`, CERTAIN],
    [`${MODE} || 'on'`, CERTAIN],
    [`!(${MODE} || true)`, SKIPPED],
    [`!(${MODE} && false)`, CERTAIN],
    [`true || ${MODE}`, CERTAIN],
    [`false && ${MODE}`, SKIPPED],
    [`(${MODE} || true) || fromJSON(needs.a.outputs.other)`, CERTAIN],
    [`${MODE} || false`, CONDITIONAL],
    [`${MODE} && true`, CONDITIONAL],
    [`false || ${MODE}`, CONDITIONAL],
  ])('decides the job by the truthiness the file fixes, with a value only the run knows: %s', (condition, expected) => {
    expect(listed(condition)).toEqual(expected);
  });

  it.each([
    'fromJSON(needs.a.outputs.run)',
    `(fromJSON(${MODE}) || 'off') == 'off'`,
    `(${MODE} && '') == ''`,
    `(${MODE} || true) == true`,
    `(${MODE} || 'on') != 'off'`,
    `fromJSON(${MODE} || 'true')`,
    `${MODE} == null`,
  ])('keeps the job conditional when a comparison or a function reads a value only the run knows: %s', (condition) => {
    expect(listed(condition)).toEqual(CONDITIONAL);
  });

  it.each([
    [`!(${MODE} || true) == null`, CERTAIN],
    [`!(${MODE} || true) != null`, SKIPPED],
    ['null == false', CERTAIN],
    ["'' == 0", CERTAIN],
    ['null == 0', CERTAIN],
    ['true == 1', CERTAIN],
    ["'1' == 1", CERTAIN],
    ["'0x10' == 16", CERTAIN],
    ["'1e1' == 10", CERTAIN],
    ["'ABC' == 'abc'", CERTAIN],
    ["'1.0' == '1'", SKIPPED],
    ["'true' == true", SKIPPED],
    ["'abc' == 0", SKIPPED],
    ["'abc' != 0", CERTAIN],
    ["fromJSON('[]') == 'x'", SKIPPED],
    ["fromJSON('[]') != 'x'", CERTAIN],
    ["fromJSON('[]') == fromJSON('[]')", SKIPPED],
    ["' 1' == 1", CONDITIONAL],
    ["'Infinity' == 1", CONDITIONAL],
  ])('compares known values as GitHub Actions does, converting mixed types to numbers: %s', (condition, expected) => {
    expect(listed(condition)).toEqual(expected);
  });

  it.each([
    [`fromJSON(${MODE}) || true`, CONDITIONAL],
    [`fromJSON(${MODE}) && false`, CONDITIONAL],
    [`!(fromJSON(${MODE}) || true)`, CONDITIONAL],
    [`(fromJSON(${MODE}) && false) || true`, CONDITIONAL],
    [`(${MODE} || true) && fromJSON(needs.a.outputs.other)`, CONDITIONAL],
    [`${MODE} || fromJSON(needs.a.outputs.other)`, CONDITIONAL],
    [`true || fromJSON(${MODE})`, CERTAIN],
    [`false && fromJSON(${MODE})`, SKIPPED],
  ])(
    'keeps the job conditional when a call that can fail is evaluated, and not when it is skipped: %s',
    (condition, expected) => {
      expect(listed(condition)).toEqual(expected);
    },
  );

  it.each(["fromJSON('true', 'false')", 'fromJSON()'])('stops on a wrong argument count: %s', (call) => {
    write(call);
    expect(() => jobGraph(root)).toThrow(/bad\.yml job x: fromJSON takes one argument/);
  });
});
