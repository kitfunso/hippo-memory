import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { copilotHooksTable } from '../../src/surface/hooks-install/rules/copilot.js';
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
