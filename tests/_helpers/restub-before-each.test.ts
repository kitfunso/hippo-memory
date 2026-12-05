import { beforeAll, describe, expect, it, vi } from 'vitest';
import { restubBeforeEach } from './restub-before-each.js';

const SET = 'HIPPO_RESTUB_PROBE_SET';
const BLANK = 'HIPPO_RESTUB_PROBE_BLANK';

describe('restubBeforeEach', () => {
  beforeAll(() => {
    vi.stubEnv(SET, 'once');
    vi.stubEnv(BLANK, '');
  });

  restubBeforeEach(SET, BLANK);

  it.each(['first', 'second', 'third'])(
    'starts %s test on the beforeAll values, then overrides and clears them',
    () => {
      expect(process.env[SET]).toBe('once');
      expect(process.env[BLANK]).toBe('');
      vi.stubEnv(SET, 'other');
      vi.stubEnv(BLANK, 'other');
      expect(process.env[SET]).toBe('other');
      vi.stubEnv(SET, undefined);
      vi.stubEnv(BLANK, undefined);
      expect(process.env[SET]).toBeUndefined();
      expect(process.env[BLANK]).toBeUndefined();
    },
  );
});
