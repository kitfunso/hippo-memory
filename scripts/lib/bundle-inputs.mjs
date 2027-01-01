export const BUNDLE_INPUTS = {
  cli: 'dist/cli.js',
  index: 'dist/db/migrations/index.js',
};

// The hook's first step has a chunk of its own, since the rest of the hook path is thirty times its size.
export const HOOK_START = 'dist/surface/cli/prompt-start.js';

export const HOOK_PATH = [
  'dist/cli.js',
  HOOK_START,
  'dist/surface/cli/cli-runtime.js',
  'dist/surface/cli/cli-global.js',
  'dist/host/project-identity.js',
  'dist/surface/open-store.js',
  'dist/surface/cli/context.js',
  'dist/surface/hooks-install/rules/codex-wrapper.js',
  'dist/api/context/context-meaning.js',
];
