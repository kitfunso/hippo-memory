import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const SOURCES = ['schema', 'sort', 'type', 'crosslayer', 'trigger', 'transition', 'doc', 'boundary', 'defect'];
const LISTED = ['schema', 'sort', 'type', 'trigger', 'doc'];
const RUNS_ON = ['the code', 'a model'];
const WHY = ['sampled', 'no model', 'not linked'];
const COMMON = ['id', 'key', 'statement', 'source', 'where', 'status'];
const PROVED = ['runsOn', 'bound', 'boundWhy', 'initial', 'observes', 'covers', 'proof'];
const FIELDS = new Map([
  ['proved', { required: PROVED, optional: [] }],
  ['bounded', { required: PROVED, optional: [] }],
  ['open', { required: ['why'], optional: ['proof'] }],
  ['broken', { required: ['proof'], optional: [] }],
]);

type Row = Record<string, string | undefined>;

// SAFETY: the file holds an array of flat objects; the tests below check each field they read.
const catalogue = JSON.parse(readFileSync(join(ROOT, 'tests/invariants/catalogue.json'), 'utf8')) as Row[];

const isText = (value: string | undefined): boolean => String(value) === value && value.trim() !== '';
const label = (row: Row): string => `${row.id} (${row.key ?? row.where})`;

function fieldProblems(row: Row): string[] {
  const status = FIELDS.get(String(row.status));
  if (!status) return [`${label(row)}: status ${row.status} is none of proved, bounded, open, broken`];
  const keyed = LISTED.includes(String(row.source)) ? ['key'] : [];
  const required = [...COMMON.filter((f) => f !== 'key'), ...keyed, ...status.required];
  const allowed = new Set([...required, ...COMMON, ...status.optional]);
  return [
    ...required.filter((f) => !isText(row[f])).map((f) => `${label(row)}: ${f} is missing or blank`),
    ...Object.keys(row)
      .filter((f) => !allowed.has(f))
      .map((f) => `${label(row)}: ${f} does not belong to a ${row.status} row`),
  ];
}

function valueProblems(row: Row): string[] {
  const found: string[] = [];
  if (!SOURCES.includes(String(row.source))) found.push(`${label(row)}: source ${row.source} is not in the plan`);
  if (row.status === 'open' && !WHY.includes(String(row.why))) {
    found.push(`${label(row)}: why ${row.why} is not allowed`);
  }
  const modelled = row.status === 'proved' || row.status === 'bounded';
  if (modelled && !RUNS_ON.includes(String(row.runsOn))) {
    found.push(`${label(row)}: runsOn ${row.runsOn} is not allowed`);
  }
  if (!/^I-\d{4}$/.test(String(row.id))) found.push(`${label(row)}: id is not I-NNNN`);
  return found;
}

function proofProblems(row: Row): string[] {
  if (row.proof === undefined) return [];
  const [file = '', ...title] = row.proof.split(' > ');
  if (!existsSync(join(ROOT, file))) return [`${label(row)}: proof names ${file}, which is not a file`];
  const needsTest = row.status !== 'open';
  if (needsTest && !/^tests\/.+\.test\.[cm]?ts$/.test(file)) return [`${label(row)}: proof ${file} is not a test file`];
  const wanted = title.join(' > ');
  if (wanted !== '' && !readFileSync(join(ROOT, file), 'utf8').includes(wanted)) {
    return [`${label(row)}: ${file} does not hold the test title ${wanted}`];
  }
  return needsTest && wanted === '' ? [`${label(row)}: proof names no test title`] : [];
}

function duplicates(values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const again: string[] = [];
  for (const value of values) {
    if (value === undefined) continue;
    if (seen.has(value)) again.push(value);
    seen.add(value);
  }
  return again;
}

describe('the invariant catalogue', () => {
  it('gives every row the fields its status needs and no others', () => {
    expect(catalogue.flatMap(fieldProblems)).toEqual([]);
  });

  it('uses only the sources, reasons and run kinds the plan names', () => {
    expect(catalogue.flatMap(valueProblems)).toEqual([]);
  });

  it('has a distinct id and a distinct key on every row', () => {
    expect(duplicates(catalogue.map((row) => row.id))).toEqual([]);
    expect(duplicates(catalogue.map((row) => row.key))).toEqual([]);
  });

  it('points every proof at a test file that holds its title', () => {
    expect(catalogue.flatMap(proofProblems)).toEqual([]);
  });

  it('holds no proved or bounded row without a proof, and no broken row without a replayable case', () => {
    const claimed = catalogue.filter((row) => ['proved', 'bounded', 'broken'].includes(String(row.status)));
    expect(claimed.filter((row) => !isText(row.proof)).map(label)).toEqual([]);
  });
});
