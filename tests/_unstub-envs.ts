import { afterEach, beforeEach, vi } from 'vitest';

const restore = (): void => {
  vi.unstubAllEnvs();
};

afterEach(restore);

beforeEach(({ onTestFinished }) => {
  onTestFinished(restore);
});
