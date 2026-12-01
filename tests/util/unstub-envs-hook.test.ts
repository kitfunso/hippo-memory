import { describe, expect, it, vi } from 'vitest';

const NAME = 'HIPPO_UNSTUB_HOOK_PROBE';

describe('the shared unstub hook', () => {
  it('stubs a name and sees it', () => {
    vi.stubEnv(NAME, 'set');
    expect(process.env[NAME]).toBe('set');
  });

  it('finds the name unset in the next test', () => {
    expect(process.env[NAME]).toBeUndefined();
  });
});
