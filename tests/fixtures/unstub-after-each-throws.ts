import { afterEach, expect, it, vi } from 'vitest';

const NAME = 'HIPPO_UNSTUB_THROW_PROBE';
const original = process.env[NAME];
let ran = 0;

afterEach(() => {
  ran += 1;
  if (ran === 1) throw new Error('afterEach fails after the first test');
});

it('stubs a name and its own afterEach throws', () => {
  vi.stubEnv(NAME, `${original ?? ''}-stubbed`);
});

it('finds the name restored in the next test', () => {
  expect(process.env[NAME]).toBe(original);
});
