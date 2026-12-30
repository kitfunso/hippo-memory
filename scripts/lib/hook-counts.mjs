// The number of hook entries that `hippo init` adds, counted by the installer's own plan on empty settings.
import { fileURLToPath } from 'node:url';
import { runnerImport } from 'vite';

const rules = async (name) => {
  const file = fileURLToPath(new URL(`../../src/surface/hooks-install/rules/${name}`, import.meta.url));
  return (await runnerImport(file, { configFile: false, logLevel: 'error' })).module;
};

const entries = (settings) => Object.values(settings.hooks).flat().length;

export async function hookCounts() {
  const { planClaudeCodeHooks } = await rules('claude-hooks.ts');
  const { planCodexHooks } = await rules('codex-hooks.ts');
  const paths = { settingsPath: '', logFile: '', compactLog: '', noteLog: '' };
  return {
    claudeCode: entries(planClaudeCodeHooks({}, paths).write),
    codex: entries(planCodexHooks('', {}).write),
  };
}
