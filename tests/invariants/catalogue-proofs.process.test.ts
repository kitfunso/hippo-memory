import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const VITEST = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');

type Row = { id: string; key?: string; proof?: string };
type Collected = { name: string; file: string };

// SAFETY: tests/invariants/catalogue.test.ts holds the catalogue to this shape.
const catalogue = JSON.parse(readFileSync(join(ROOT, 'tests/invariants/catalogue.json'), 'utf8')) as Row[];

function collectedBy(files: readonly string[]): Collected[] {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITEST')));
  const done = spawnSync(process.execPath, [VITEST, 'list', ...files, '--json', '--staticParse=false'], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (done.status !== 0) throw new Error(`vitest list exited ${done.status}: ${done.stderr}`);
  // SAFETY: vitest list --json prints an array of { name, file, ... } for the tests it collects and does not skip.
  return JSON.parse(done.stdout) as Collected[];
}

function proofsMissingFrom(rows: readonly Row[], collected: readonly Collected[]): string[] {
  return rows.flatMap((row) => {
    if (row.proof === undefined) return [];
    const [file = '', ...title] = row.proof.split(' > ');
    const wanted = title.join(' > ');
    const found = collected.some((test) => {
      const path = test.file.replaceAll('\\', '/');
      return path.endsWith(`/${file}`) && test.name === wanted;
    });
    return found ? [] : [`${row.id} (${row.key ?? ''}): ${row.proof} is not a test Vitest collects and runs`];
  });
}

describe('every proof the catalogue names is a test Vitest collects and does not skip', () => {
  it('finds each named test in the list Vitest prints for the proof files', () => {
    const rows = catalogue.filter((row) => row.proof !== undefined);
    const files = [...new Set(rows.map((row) => String(row.proof).split(' > ')[0]!))];
    expect(files.length).toBeGreaterThan(0);
    expect(proofsMissingFrom(rows, collectedBy(files))).toEqual([]);
  });

  it('rejects a proof whose test is not in the collected list', () => {
    const rows = [{ id: 'I-0001', proof: 'tests/a.test.ts > group > case' }];
    const there = [{ name: 'group > case', file: 'C:/repo/tests/a.test.ts' }];
    expect(proofsMissingFrom(rows, there)).toEqual([]);
    expect(proofsMissingFrom(rows, [])).toHaveLength(1);
    expect(proofsMissingFrom(rows, [{ name: 'group > other', file: 'C:/repo/tests/a.test.ts' }])).toHaveLength(1);
    expect(proofsMissingFrom(rows, [{ name: 'outer > group > case', file: 'C:/repo/tests/a.test.ts' }])).toHaveLength(
      1,
    );
    expect(proofsMissingFrom(rows, [{ name: 'case', file: 'C:/repo/tests/a.test.ts' }])).toHaveLength(1);
    expect(proofsMissingFrom(rows, [{ name: 'group > case', file: 'C:/repo/tests/b.test.ts' }])).toHaveLength(1);
  });
});
