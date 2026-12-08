import { defineConfig } from 'rolldown';
import { BUNDLE_INPUTS } from './scripts/lib/bundle-inputs.mjs';

const CHAIN_ONLY = /[/\\]db[/\\]migrations[/\\](v\d[^/\\]*|index)\.js$/;

export default defineConfig({
  input: BUNDLE_INPUTS,
  platform: 'node',
  external: (id) => /^[a-z@]/i.test(id) && !/^[a-z]:/i.test(id),
  output: {
    dir: 'dist/bundle',
    format: 'esm',
    chunkFileNames: '[name].js',
    codeSplitting: { groups: [{ name: 'core', test: (id) => !CHAIN_ONLY.test(id) }] },
    strictExecutionOrder: true,
  },
});
