import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { copilotHooksTable } from '../../src/surface/hooks-install/rules/copilot.js';
import { type JsonValue, isJsonObject, isJsonString } from '../../src/base/util/json.js';

interface Schema {
  type?: string;
  const?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  items?: Schema;
}

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PLUGIN = path.join(ROOT, 'extensions', 'claude-code-plugin');
const readJson = (...parts: string[]) => JSON.parse(fs.readFileSync(path.join(...parts), 'utf8'));
const SCHEMA: Schema = readJson(ROOT, 'tests', 'fixtures', 'agent-plugins', 'plugin.schema.json');

function stringProblems(schema: Schema, value: JsonValue | undefined, at: string): string[] {
  if (!isJsonString(value)) return [`${at}: must be a string`];
  const out: string[] = [];
  if (schema.minLength !== undefined && value.length < schema.minLength) out.push(`${at}: too short`);
  if (schema.maxLength !== undefined && value.length > schema.maxLength) out.push(`${at}: too long`);
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    out.push(`${at}: does not match ${schema.pattern}`);
  }
  return out;
}

function objectProblems(schema: Schema, value: JsonValue | undefined, at: string): string[] {
  if (!isJsonObject(value)) return [`${at}: must be an object`];
  const out = (schema.required ?? []).filter((key) => !(key in value)).map((key) => `${at}: missing ${key}`);
  const extra = schema.additionalProperties;
  for (const [key, child] of Object.entries(value)) {
    const rule = schema.properties?.[key];
    if (rule !== undefined) out.push(...problems(rule, child, `${at}.${key}`));
    else if (extra === false) out.push(`${at}: unexpected key ${key}`);
    else if (extra !== undefined && extra !== true) out.push(...problems(extra, child, `${at}.${key}`));
  }
  return out;
}

function problems(schema: Schema, value: JsonValue | undefined, at = '$'): string[] {
  if (schema.const !== undefined) return value === schema.const ? [] : [`${at}: must be ${schema.const}`];
  if (schema.type === 'string') return stringProblems(schema, value, at);
  if (schema.type === 'object') return objectProblems(schema, value, at);
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return [`${at}: must be an array`];
    const items = schema.items;
    return items === undefined ? [] : value.flatMap((item, i) => problems(items, item, `${at}[${i}]`));
  }
  return [];
}

describe('Agent Plugins manifest', () => {
  it('passes the Agent Plugins 1.0 plugin schema', () => {
    expect(problems(SCHEMA, readJson(PLUGIN, 'plugin.json'))).toEqual([]);
  });

  it('rejects a wrong $schema, an unsafe name, an extra key and a wrong author key', () => {
    const good = readJson(PLUGIN, 'plugin.json');
    expect(problems(SCHEMA, { ...good, $schema: 'https://example.com/other.json' })).toHaveLength(1);
    expect(problems(SCHEMA, { ...good, name: 'Hippo..Memory' })).toHaveLength(1);
    expect(problems(SCHEMA, { ...good, mcpServers: {} })).toHaveLength(1);
    expect(problems(SCHEMA, { ...good, author: { name: 'x', phone: '1' } })).toHaveLength(1);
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
