import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../../src/cli.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { cliStdioHost } from '../../src/surface/cli/api-context.js';
import { handleMcpRequest } from '../../src/surface/mcp/server.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

const savedCwd = process.cwd();
let home = '';

afterEach(() => {
  process.chdir(savedCwd);
  rmSync(home, { recursive: true, force: true });
});

describe('hippo drill CLI', () => {
  it('rejects fractional depth', async () => {
    home = makeStore('cli-drill').base;
    vi.stubEnv('HIPPO_HOME', join(home, '.hippo-global'));
    process.chdir(home);

    const res = await runInProcess(() => runCli(['node', 'hippo', 'drill', 'missing', '--depth', '1.5']));
    expect(res.status).toBe(2);
    expect(res.stderr).toContain('--depth must be an integer between 1 and 10');
  });
});

const NOTE = 'the Northwind ledger closes on Friday';

/**
 * Northwind and Contoso folders, each with the same session and summary of Northwind in its `.hippo`.
 * A command reads that store as the global one, or with `own` as the folder's own.
 */
function twoClients(own = false) {
  home = fs.realpathSync(makeRoot('cli-drill-two', { init: false }));
  const user = join(home, 'home');
  const globalRoot = join(user, '.hippo');
  initTestStore(globalRoot);
  const seed = (store: string, id: string, fields: Partial<MemoryEntry>): void =>
    writeEntry(store, { ...createMemory(`${NOTE} (${id})`), id, originProject: 'northwind', ...fields });
  const fill = (store: string): void => {
    seed(store, 'sum_north', { dagLevel: 2 });
    seed(store, 'mem_child', { dagLevel: 1, dagParentId: 'sum_north' });
    seed(store, 'mem_raw', { kind: 'raw', sourceSessionId: 'sess-north' });
  };
  fill(globalRoot);
  const [northwind, contoso] = ['northwind', 'contoso'].map((name) => {
    const dir = join(home, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(join(dir, '.hippo-project.json'), JSON.stringify({ id: name }));
    initTestStore(join(dir, '.hippo'));
    fill(join(dir, '.hippo'));
    return dir;
  });
  // The CLI reads the store of its folder, so that store is the global one when HIPPO_HOME names it.
  const cli = (cwd: string, ...args: string[]) => {
    const HIPPO_HOME = own ? globalRoot : join(cwd, '.hippo');
    return runCliAs(args, { cwd, env: { PATH: process.env.PATH, HOME: user, USERPROFILE: user, HIPPO_HOME } });
  };
  return { user, globalRoot, northwind, contoso, cli };
}

const ASSEMBLE_HINT = 'If this session belongs to another project: --cross-project';
const DRILL_HINT = 'If it belongs to another project: --cross-project';

describe('hippo assemble and drill keep to one project', () => {
  it('shows a session and a summary to their own project, and to another only with --cross-project', async () => {
    const { northwind, contoso, cli } = twoClients();
    for (const args of [
      ['drill', 'sum_north'],
      ['assemble', '--session', 'sess-north'],
    ]) {
      expect((await cli(northwind, ...args)).stdout).toContain(NOTE);
      expect((await cli(contoso, ...args, '--cross-project')).stdout).toContain(NOTE);
      const refused = await cli(contoso, ...args);
      expect(refused.stdout + refused.stderr).not.toContain(NOTE);
      expect((await cli(contoso, ...args, '--json')).stdout).not.toContain(NOTE);
    }
  });

  it('answers an id of another project as it answers no id at all', async () => {
    const { contoso, cli } = twoClients();
    const both = async (args: (id: string) => string[], real: string): Promise<string> => {
      const read = async (id: string): Promise<string> => {
        const r = await cli(contoso, ...args(id));
        return `${r.status} ${r.stdout}${r.stderr}`.replaceAll(id, '<id>');
      };
      // One at a time: each run swaps the process's working folder.
      const held = await read(real);
      // The same length, since the heading counts the tokens of the id.
      const gone = await read(`${real.slice(0, -1)}x`);
      expect(held).toBe(gone);
      return held!;
    };
    const drill = await both((id) => ['drill', id], 'sum_north');
    expect(drill).toContain(`No drillable summary at id=<id>. ${DRILL_HINT}`);
    const assembled = await both((id) => ['assemble', '--session', id], 'sess-north');
    expect(assembled.split('\n').slice(0, 2)).toEqual([
      expect.stringMatching(/^0 Session <id> .* 0 items/),
      ASSEMBLE_HINT,
    ]);
    const asked = await cli(contoso, 'drill', 'nothing-here', '--cross-project');
    expect(asked.stderr).toContain('No drillable summary at id=nothing-here.');
    expect(asked.stderr).not.toContain('another project');
    const every = await cli(contoso, 'assemble', '--session', 'nothing-here', '--cross-project');
    expect(every.stdout).not.toContain('another project');
  });

  it('gives no hint when a budget leaves out every row, or in the store of the project itself', async () => {
    const { northwind, cli } = twoClients();
    const tight = await cli(northwind, 'assemble', '--session', 'sess-north', '--budget', '1', '--fresh-tail', '0');
    expect(tight.stdout).toContain('0 items');
    expect(tight.stdout).not.toContain(ASSEMBLE_HINT);
    const local = twoClients(true);
    const none = await local.cli(local.northwind, 'assemble', '--session', 'nothing-here');
    expect(none.stdout).toContain('0 items');
    expect(none.stdout).not.toContain(ASSEMBLE_HINT);
  });

  it('gives no hint in a folder of no project', async () => {
    const { user, cli } = twoClients();
    const home = await cli(user, 'assemble', '--session', 'nothing-here');
    expect(home.stdout).toContain('0 items');
    expect(home.stdout).not.toContain(ASSEMBLE_HINT);
  });

  it('shows every project its rows when the store sets contextProjectIsolation false', async () => {
    const { contoso, cli } = twoClients();
    fs.writeFileSync(join(contoso, '.hippo', 'config.json'), JSON.stringify({ contextProjectIsolation: false }));
    expect((await cli(contoso, 'assemble', '--session', 'sess-north')).stdout).toContain(NOTE);
    expect((await cli(contoso, 'drill', 'sum_north')).stdout).toContain(NOTE);
    const none = await cli(contoso, 'assemble', '--session', 'nothing-here');
    expect(none.stdout).not.toContain(ASSEMBLE_HINT);
  });

  it('the MCP tools follow the same rule over the global store', async () => {
    const { user, globalRoot, contoso } = twoClients();
    vi.stubEnv('HOME', user);
    vi.stubEnv('USERPROFILE', user);
    vi.stubEnv('HIPPO_HOME', globalRoot);
    process.chdir(contoso);
    const host = cliStdioHost();
    const tool = async (name: string, args: Record<string, string | boolean>): Promise<string> => {
      const res = await host.runFrame(new AbortController().signal, (contextFor) =>
        handleMcpRequest(
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
          contextFor(globalRoot, 'default'),
        ),
      );
      return JSON.stringify(res?.result);
    };
    const drill = await tool('hippo_drill', { summary_id: 'sum_north' });
    expect(drill).toContain(
      'No drillable summary at id=sum_north. If it belongs to another project: cross_project: true',
    );
    const assembled = await tool('hippo_assemble', { session_id: 'sess-north' });
    expect(assembled).toContain('\\nIf this session belongs to another project: cross_project: true');
    for (const text of [drill, assembled]) expect(text).not.toContain(NOTE);
    expect(await tool('hippo_drill', { summary_id: 'sum_north', cross_project: true })).toContain(NOTE);
    expect(await tool('hippo_assemble', { session_id: 'sess-north', cross_project: true })).toContain(NOTE);
  });
});
