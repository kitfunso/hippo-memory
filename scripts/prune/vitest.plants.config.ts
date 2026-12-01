import { defineConfig } from 'vitest/config';
import prune from './vitest.stryker.config.ts';

export default defineConfig({
  ...prune,
  test: { ...prune.test, setupFiles: ['scripts/prune/sql-plant-setup.mjs'] },
});
