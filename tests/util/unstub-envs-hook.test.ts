import { afterAll, describe, expect, it, vi } from 'vitest';

const UNSET = 'HIPPO_UNSTUB_HOOK_PROBE';
const CONFIGURED = 'HIPPO_SKIP_SCHEDULE';
const names = [UNSET, CONFIGURED];
const originals = Object.fromEntries(names.map((name) => [name, process.env[name]]));

describe('the shared unstub hook', () => {
  afterAll(() => {
    expect(Object.fromEntries(names.map((name) => [name, process.env[name]]))).toEqual(originals);
  });

  it('stubs an unset name and a configured one, and the hook restores both after the test', () => {
    expect(originals[CONFIGURED]).toBeDefined();
    for (const name of names) {
      const stubbed = `${originals[name] ?? ''}-stubbed`;
      vi.stubEnv(name, stubbed);
      expect(process.env[name]).toBe(stubbed);
    }
  });
});
