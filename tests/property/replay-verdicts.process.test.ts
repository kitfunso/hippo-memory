import { afterEach, describe, expect, it } from 'vitest';
import { ASSERTION, dropFixtures, fixture, replay } from '../_helpers/replay-fixture.js';

const MODE_ONLY = `diff --git a/src/value.txt b/src/value.txt
old mode 100644
new mode 100755
`;

const EXECUTABLE_OWNER_TEST = `import { statSync } from 'node:fs';
import { expect, it } from 'vitest';

it('${ASSERTION}', () => {
  expect(statSync(new URL('../../src/value.txt', import.meta.url)).mode & 0o111).toBe(0);
});
`;

afterEach(dropFixtures);

describe('a replay verdict', () => {
  it.skipIf(process.platform === 'win32')('counts a patch that only changes a file mode as applied', () => {
    const root = fixture({
      patch: MODE_ONLY,
      files: ['src/value.txt'],
      ownerTest: EXECUTABLE_OWNER_TEST,
      failure: 'to be +0',
    });
    const { status, report } = replay(root, '--json');
    const [result] = report.results;
    expect(status).toBe(0);
    expect(result?.verdict).toBe('proved');
    expect(result?.plant?.result).toBe('FAIL');
  });
});
