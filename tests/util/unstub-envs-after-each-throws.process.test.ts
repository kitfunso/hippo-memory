import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const VITEST = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');

type Report = { testResults: { assertionResults: { title: string; status: string }[] }[] };

it('restores a stubbed name when the afterEach of the file throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hippo-test-unstub-throws-'));
  try {
    const config = join(dir, 'vitest.config.mjs');
    const out = join(dir, 'report.json');
    writeFileSync(
      config,
      `export default ${JSON.stringify({
        root: ROOT,
        test: {
          include: ['tests/fixtures/unstub-after-each-throws.ts'],
          setupFiles: ['tests/_unstub-envs.ts'],
          environment: 'node',
          maxWorkers: 1,
        },
      })};\n`,
    );
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('VITEST')));
    const done = spawnSync(
      process.execPath,
      [VITEST, 'run', '--config', config, '--reporter=json', `--outputFile=${out}`],
      { cwd: ROOT, encoding: 'utf8', env },
    );
    if (done.error) throw done.error;
    // SAFETY: the json reporter writes this shape; the file is the one the run above just wrote.
    const report = JSON.parse(readFileSync(out, 'utf8')) as Report;
    const status = Object.fromEntries(
      report.testResults.flatMap((f) => f.assertionResults).map((a) => [a.title, a.status]),
    );
    expect(status).toEqual({
      'stubs a name and its own afterEach throws': 'failed',
      'finds the name restored in the next test': 'passed',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
