import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = 'src';

describe('src text', () => {
  it('has no NUL byte in a source file, so git diffs every file as text', () => {
    const withNul = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => readFileSync(join(SRC, file)).includes(0));
    expect(withNul).toEqual([]);
  });
});
