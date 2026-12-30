import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { COPILOT_CLI_MCP, VSCODE_MCP, copilotHooksTable } from '../../src/surface/hooks-install/rules/copilot.js';
import { planCodexHooks } from '../../src/surface/hooks-install/rules/codex-hooks.js';
import {
  HOOK_TIMEOUT_SECONDS,
  PROMPT_HOOK_TIMEOUT_SECONDS,
} from '../../src/surface/hooks-install/rules/install-plan.js';
import { type Schema, schemaProblems } from '../_helpers/json-schema.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PLUGIN = path.join(ROOT, 'extensions', 'claude-code-plugin');
const readJson = (...parts: string[]) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
const SCHEMA: Schema = readJson(ROOT, 'tests', 'fixtures', 'agent-plugins', 'plugin.schema.json');

describe('Agent Plugins manifest', () => {
  it('passes the Agent Plugins 1.0 plugin schema', () => {
    expect(schemaProblems(SCHEMA, readJson(PLUGIN, 'plugin.json'))).toEqual([]);
  });

  it('rejects a wrong $schema, an unsafe name, an extra key and a wrong author key', () => {
    const good = readJson(PLUGIN, 'plugin.json');
    expect(schemaProblems(SCHEMA, { ...good, $schema: 'https://example.com/other.json' })).toHaveLength(1);
    expect(schemaProblems(SCHEMA, { ...good, name: 'Hippo..Memory' })).toHaveLength(1);
    expect(schemaProblems(SCHEMA, { ...good, mcpServers: {} })).toHaveLength(1);
    expect(schemaProblems(SCHEMA, { ...good, author: { name: 'x', phone: '1' } })).toHaveLength(1);
  });

  it('names and describes the plugin as the Claude Code manifest does', () => {
    const agent = readJson(PLUGIN, 'plugin.json');
    const claude = readJson(PLUGIN, '.claude-plugin', 'plugin.json');
    expect({ name: agent.name, version: agent.version, description: agent.description }).toEqual({
      name: claude.name,
      version: claude.version,
      description: claude.description,
    });
  });

  it('starts the same MCP launcher script as the Claude Code plugin does', () => {
    expect(readJson(PLUGIN, 'mcp.json')).toEqual({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: { 'hippo-memory': { type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/scripts/mcp.mjs'] } },
    });
    expect(fs.existsSync(path.join(PLUGIN, 'scripts', 'mcp.mjs'))).toBe(true);
  });
});

describe('Copilot hooks in the agent plugin', () => {
  it('are the hooks file that `hippo hook install copilot` writes', () => {
    expect(readJson(PLUGIN, 'com.github.copilot', 'hooks', 'hooks.json')).toEqual(copilotHooksTable());
  });
});

describe('hook time limits outside the installers', () => {
  const firstJson = (page: string, after: string) =>
    JSON.parse(
      /```json\n([\s\S]*?)```/.exec(fs.readFileSync(path.join(ROOT, 'integrations', page), 'utf8').split(after)[1])![1],
    );

  it('are in the Claude Code plugin file as hippo writes them', () => {
    const events = Object.entries<{ hooks: { timeout: number }[] }[]>(readJson(PLUGIN, 'hooks', 'hooks.json').hooks);
    for (const [event, groups] of events) {
      const limit = event === 'UserPromptSubmit' ? PROMPT_HOOK_TIMEOUT_SECONDS : HOOK_TIMEOUT_SECONDS;
      for (const hook of groups.flatMap((g) => g.hooks)) expect(hook.timeout, event).toBe(limit);
    }
  });

  it('are in the hooks files that the Codex and Copilot pages show', () => {
    expect(firstJson('codex.md', 'add these five groups')).toEqual(planCodexHooks('hooks.json', {}).write);
    expect(firstJson('copilot.md', '## The hooks\n')).toEqual(copilotHooksTable());
  });
});

describe('the organisation part of integrations/copilot.md', () => {
  const page = fs.readFileSync(path.join(ROOT, 'integrations', 'copilot.md'), 'utf8');
  const part = page.split('### For a whole organisation\n')[1].split('### When the user hooks file')[0];
  const allowedServers = () =>
    [...part.matchAll(/```json\n([\s\S]*?)```/g)].flatMap(([, json]) => JSON.parse(json).allowedMcpServers ?? []);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  afterEach(() => Object.defineProperty(process, 'platform', platform));

  it('parses, and allows the address of the example server with one matcher for each entry', () => {
    const allowed = allowedServers();
    const { remotes } = readJson(ROOT, 'integrations', 'company-server.json');
    expect(allowed).toContainEqual({ serverUrl: remotes[0].url });
    for (const entry of allowed) expect(Object.keys(entry)).toEqual([expect.stringMatching(/^server(Url|Command)$/)]);
  });

  it.each(['linux', 'win32'])('allows the local server that hippo writes on %s', (value) => {
    Object.defineProperty(process, 'platform', { ...platform, value });
    for (const { server } of [COPILOT_CLI_MCP, VSCODE_MCP]) {
      const { command, args } = server();
      expect(allowedServers()).toContainEqual({ serverCommand: [command, args].flat() });
    }
  });

  it('does not tell an admin to allow a server by its name, which a user chooses', () => {
    expect(part).not.toContain('{ "serverName"');
  });

  it('names its source and says that nobody tried it', () => {
    expect(part).toContain('Nobody has tried this part with an organisation account.');
    expect(part).toContain('GitHub\'s page "Enterprise managed settings"');
  });
});
