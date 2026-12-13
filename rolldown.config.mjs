import path from 'node:path';
import { defineConfig } from 'rolldown';
import { BUNDLE_INPUTS, HOOK_PATH } from './scripts/lib/bundle-inputs.mjs';

const CHAIN_ONLY = /[/\\]db[/\\]migrations[/\\](v\d[^/\\]*|index)\.js$/;

let hookEntries = [];
let hookModules;
function staticClosure(ctx) {
  const seen = new Set();
  const stack = [...hookEntries];
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(ctx.getModuleInfo(id)?.importedIds ?? []));
  }
  return seen;
}

const onHookPath = (id, ctx) => (hookModules ??= staticClosure(ctx)).has(id);

const hookPath = {
  name: 'hook-path',
  async buildStart() {
    hookModules = undefined;
    hookEntries = await Promise.all(
      HOOK_PATH.map(async (file) => {
        const resolved = await this.resolve(path.resolve(file));
        if (!resolved) throw new Error(`rolldown.config.mjs: the hook path file ${file} does not resolve`);
        return resolved.id;
      }),
    );
  },
};

export default defineConfig({
  input: BUNDLE_INPUTS,
  platform: 'node',
  external: (id) => /^[a-z@]/i.test(id) && !/^[a-z]:/i.test(id),
  plugins: [hookPath],
  output: {
    dir: 'dist/bundle',
    format: 'esm',
    chunkFileNames: '[name].js',
    codeSplitting: {
      groups: [
        { name: (id, ctx) => (!CHAIN_ONLY.test(id) && onHookPath(id, ctx) ? 'core' : null), priority: 2 },
        { name: (id) => (CHAIN_ONLY.test(id) ? null : 'rest'), priority: 1 },
      ],
    },
    strictExecutionOrder: true,
  },
});
