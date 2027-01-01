import path from 'node:path';
import { defineConfig } from 'rolldown';
import { BUNDLE_INPUTS, HOOK_PATH, HOOK_START } from './scripts/lib/bundle-inputs.mjs';

const CHAIN_ONLY = /[/\\]db[/\\]migrations[/\\](v\d[^/\\]*|index)\.js$/;

// Importing this file can start the MCP stdio loop, so a command that does not import it must not load it.
const STARTS_ON_IMPORT = /[/\\]surface[/\\]mcp[/\\]server\.js$/;

let startEntries = [];
let startModules;
let firstEntries = [];
let firstModules;
let hookEntries = [];
let hookModules;
let starterEntries = [];
let starterModules;
function closure(ctx, entries, next) {
  const seen = new Set();
  const stack = [...entries];
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(ctx.getModuleInfo(id)?.[next] ?? []));
  }
  return seen;
}

const onStartPath = (id, ctx) => (startModules ??= closure(ctx, startEntries, 'importedIds')).has(id);
const onHookStart = (id, ctx) => (firstModules ??= closure(ctx, firstEntries, 'importedIds')).has(id);
const onHookPath = (id, ctx) => (hookModules ??= closure(ctx, hookEntries, 'importedIds')).has(id);
const reachesStarter = (id, ctx) => (starterModules ??= closure(ctx, starterEntries, 'importers')).has(id);

const hookPath = {
  name: 'hook-path',
  async buildStart() {
    startModules = firstModules = hookModules = starterModules = undefined;
    hookEntries = await Promise.all(
      HOOK_PATH.map(async (file) => {
        const resolved = await this.resolve(path.resolve(file));
        if (!resolved) throw new Error(`rolldown.config.mjs: the hook path file ${file} does not resolve`);
        return resolved.id;
      }),
    );
    startEntries = [hookEntries[HOOK_PATH.indexOf(BUNDLE_INPUTS.cli)]];
    firstEntries = [hookEntries[HOOK_PATH.indexOf(HOOK_START)]];
  },
  buildEnd() {
    starterEntries = [...this.getModuleIds()].filter((id) => STARTS_ON_IMPORT.test(id));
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
        { name: (id, ctx) => (onStartPath(id, ctx) ? 'core' : null), priority: 3 },
        { name: (id, ctx) => (onHookStart(id, ctx) ? 'hook-start' : null), priority: 2.5 },
        { name: (id, ctx) => (!CHAIN_ONLY.test(id) && onHookPath(id, ctx) ? 'hook-path' : null), priority: 2 },
        { name: (id, ctx) => (CHAIN_ONLY.test(id) || reachesStarter(id, ctx) ? null : 'rest'), priority: 1 },
        { name: (id, ctx) => (reachesStarter(id, ctx) ? 'server-boot' : null), priority: 0 },
      ],
    },
  },
});
