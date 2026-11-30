import { describe, expect, it } from 'vitest';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { WRITE_TOOLS } from '../../src/surface/mcp/tools.js';

const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

type Hint = (typeof HINTS)[number];

interface ListedTool {
  readonly name: string;
  readonly annotations?: Partial<Record<Hint, boolean>>;
}

async function listedTools(): Promise<ListedTool[]> {
  const res = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, undefined);
  // SAFETY: tools/list returns { result: { tools: [{ name, annotations }] } } per the MCP protocol.
  return (res as { result: { tools: ListedTool[] } }).result.tools;
}

describe('MCP tool annotations in tools/list', () => {
  it('every tool carries the four boolean hints', async () => {
    const tools = await listedTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(Object.keys(tool.annotations ?? {}).sort(), tool.name).toEqual([...HINTS].sort());
      for (const hint of HINTS) {
        expect([true, false], `${tool.name} ${hint}`).toContain(tool.annotations?.[hint]);
      }
    }
  });

  it('the read-only tools are the five whose handlers write nothing', async () => {
    const readOnly = (await listedTools()).filter((t) => t.annotations?.readOnlyHint === true);
    expect(readOnly.map((t) => t.name).sort()).toEqual([
      'hippo_assemble',
      'hippo_conflicts',
      'hippo_drill',
      'hippo_peers',
      'hippo_status',
    ]);
  });

  it('a tool the read-only gate refuses is never marked read-only', async () => {
    for (const tool of await listedTools()) {
      if (WRITE_TOOLS.has(tool.name)) expect(tool.annotations?.readOnlyHint, tool.name).toBe(false);
    }
  });

  it('hippo_resolve is the only destructive tool', async () => {
    const destructive = (await listedTools()).filter((t) => t.annotations?.destructiveHint === true);
    expect(destructive.map((t) => t.name)).toEqual(['hippo_resolve']);
  });
});
