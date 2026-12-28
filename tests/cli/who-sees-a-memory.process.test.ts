// Which project reads which note, over every way an agent reads: the prompt hook, `hippo context`, `hippo recall`
// and the two MCP tools.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { postCompactPayload, run, summaryWith } from '../_helpers/compaction-hooks.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { initTestStore } from '../_helpers/store-template.js';

const ALDER = 'the Friday pack means the claims list that Alder sends to its auditor';
const BIRCH = 'the Friday pack means the menu that Birch prints for its kitchen';
const QUESTION = 'what is the Friday pack';
const CLIENTS = ['alder', 'birch', 'cedar'] as const;
const SAYS = { alder: ALDER, birch: BIRCH, cedar: '' };

/** A machine of its own: a home, and the global store in it. */
interface Machine {
  readonly base: string;
  readonly globalRoot: string;
  readonly hippo: (cwd: string, args: readonly string[], input?: string) => Promise<string>;
}

function machine(): Machine {
  const base = makeRoot('who-sees', { init: false });
  const home = path.join(base, 'home');
  const globalRoot = path.join(home, '.hippo');
  fs.mkdirSync(home);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    HIPPO_HOME: globalRoot,
    HIPPO_SKIP_SCHEDULE: '1',
    HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
  };
  const hippo: Machine['hippo'] = async (cwd, args, input) => {
    const r = await hippoRunAsync(args, { cwd, env, input });
    expect(r.status, `hippo ${args.join(' ')}: ${r.stderr}`).toBe(0);
    return r.stdout;
  };
  return { base, globalRoot, hippo };
}

function folder(m: Machine, ...at: string[]): string {
  const dir = path.join(m.base, ...at);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function project(m: Machine, ...at: string[]): string {
  const dir = folder(m, ...at);
  initTestStore(path.join(dir, '.hippo'));
  return dir;
}

function nameProject(dir: string, id: string): void {
  fs.writeFileSync(path.join(dir, '.hippo-project.json'), JSON.stringify({ id }));
}

const promptHook = (cwd: string): string =>
  JSON.stringify({ session_id: 's1', cwd, hook_event_name: 'UserPromptSubmit', prompt: 'Please send the Friday pack' });

function toolCall(name: string, args: { readonly query?: string; readonly cross_project?: boolean }): string {
  const clientInfo = { name: 'test', version: '1' };
  const initialize = { protocolVersion: '2024-11-05', capabilities: {}, clientInfo };
  return [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: initialize },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
  ]
    .map((message) => `${JSON.stringify(message)}\n`)
    .join('');
}

type Read = (m: Machine, cwd: string) => Promise<string>;

const WAYS = {
  'the prompt hook': (m, cwd) =>
    m.hippo(cwd, ['context', '--pinned-only', '--format', 'additional-context'], promptHook(cwd)),
  'hippo context': (m, cwd) => m.hippo(cwd, ['context', '--auto']),
  'hippo recall': (m, cwd) => m.hippo(cwd, ['recall', QUESTION]),
  hippo_recall: (m, cwd) => m.hippo(cwd, ['mcp'], toolCall('hippo_recall', { query: QUESTION })),
  hippo_context: (m, cwd) => m.hippo(cwd, ['mcp'], toolCall('hippo_context', {})),
} satisfies Record<string, Read>;
type Way = keyof typeof WAYS;
// SAFETY: the keys of the table above are the ways.
const EVERY_WAY = Object.keys(WAYS) as Way[];

/** Which client's note each way shows in `cwd`. */
async function shown(m: Machine, cwd: string): Promise<Record<string, string[]>> {
  const answers = EVERY_WAY.map(async (way) => {
    const text = await WAYS[way](m, cwd);
    return [way, CLIENTS.filter((client) => SAYS[client] && text.includes(SAYS[client]))] as const;
  });
  return Object.fromEntries(await Promise.all(answers));
}

const everyWay = (...clients: string[]): Record<string, string[]> =>
  Object.fromEntries(EVERY_WAY.map((way) => [way, clients]));

describe('three clients on one machine at default settings', () => {
  it.each([
    ['three folder names', (client: string) => `${client}-reports`, false],
    ['one folder name', () => 'reports', false],
    ['one folder name and an id each, which sleep shares', () => 'reports', true],
  ])('%s: 30 reads after a sleep show each client its own note and no other', async (_form, name, ids) => {
    const m = machine();
    const dirs = CLIENTS.map((client) => project(m, client, name(client)));
    if (ids) dirs.forEach((dir, i) => nameProject(dir, `${CLIENTS[i]}-reports`));
    await Promise.all(
      CLIENTS.map(async (client, i) => {
        if (SAYS[client]) await m.hippo(dirs[i], ['remember', SAYS[client]]);
        for (let k = 0; k < 3; k++) await m.hippo(dirs[i], ['recall', QUESTION]);
        await m.hippo(dirs[i], ['sleep']);
      }),
    );
    if (fs.existsSync(m.globalRoot)) await m.hippo(m.base, ['sleep', '--global']);
    for (let round = 0; round < 2; round++) {
      const reads = [await shown(m, dirs[0]), await shown(m, dirs[1]), await shown(m, dirs[2])];
      expect(reads).toEqual([everyWay('alder'), everyWay('birch'), everyWay()]);
    }
    const every = await m.hippo(dirs[2], ['recall', QUESTION, '--cross-project']);
    expect([every.includes(ALDER), every.includes(BIRCH)]).toEqual([ids, ids]);
  });

  it('a lesson of no project reaches every project', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    await m.hippo(m.base, ['remember', ALDER, '--global']);
    for (const client of ['birch', 'cedar']) {
      // The hippo_recall tool reads the folder's own store alone.
      const reads = { ...everyWay('alder'), hippo_recall: [] };
      expect(await shown(m, project(m, client, 'reports'))).toEqual(reads);
    }
  });

  it('a note that a person shares from one folder stays with that folder', async () => {
    const m = machine();
    const [alder, birch] = [project(m, 'alder', 'reports'), project(m, 'birch', 'reports')];
    const id = /\[(\S+)\]/.exec(await m.hippo(alder, ['remember', ALDER]))![1];
    await m.hippo(alder, ['share', id, '--force']);
    expect(loadAllEntries(m.globalRoot, 'default').map((e) => e.originProject)).toEqual([
      expect.stringMatching(/^reports~[0-9a-f]{8}$/),
    ]);
    expect(await shown(m, birch)).toEqual(everyWay());
    expect(await m.hippo(birch, ['context', '--auto', '--cross-project'])).toContain(ALDER);
    expect(await m.hippo(birch, ['sync'])).toContain('Synced 0 global memories');
  });
});

function checkout(m: Machine, ...at: string[]): string {
  const dir = folder(m, ...at);
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n\tbare = false\n');
  return dir;
}

describe('a store that 3.40.1 shared notes in under a bare folder name', () => {
  it('keeps every shared note, and shows a folder the notes of its own store', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const dirs = CLIENTS.map((client) => project(m, client, 'reports'));
    const at = '2026-12-01T00:00:00.000Z';
    const copies = [ALDER, BIRCH].map((text, i) => ({
      ...createMemory(text, { source: `shared:reports:${at}` }),
      id: `g_${i}00000000000`,
      originProject: 'reports',
    }));
    // The global store's own sleep merged the two copies into one row.
    const merged = createMemory(`[Consolidated from 2 related memories]\n\n${ALDER}\n${BIRCH}`, {
      source: 'consolidation',
    });
    const rows = [...copies, { ...merged, parents: copies.map((e) => e.id), originProject: 'reports' }];
    for (const row of rows) writeEntry(m.globalRoot, row);
    for (const i of [0, 1]) writeEntry(path.join(dirs[i], '.hippo'), createMemory(SAYS[CLIENTS[i]]));

    const all = [await shown(m, dirs[0]), await shown(m, dirs[1]), await shown(m, dirs[2])];
    expect(all).toEqual([everyWay('alder'), everyWay('birch'), everyWay()]);
    // A checkout with no store reads what it saved there under the bare name, which a repair leaves as it is.
    const bare = checkout(m, 'cedar', 'work', 'reports');
    const note = 'the Monday sheet means the rota that Cedar prints';
    await m.hippo(bare, ['post-compact'], postCompactPayload('s0', bare, summaryWith([`Decision: ${note}`])));
    for (const table of ['memories', 'compactions']) {
      run(m.globalRoot, `UPDATE ${table} SET origin_project = 'reports' WHERE origin_project LIKE 'reports~%'`);
    }
    await m.hippo(m.base, ['projects', 'repair', '--global', '--apply']);
    expect(await m.hippo(bare, ['context', '--auto'])).toContain(note);
    expect(await shown(m, bare)).toEqual(everyWay());
    // That note may be any such folder's own, so a sync brings it and none of the copies.
    expect(await m.hippo(dirs[2], ['sync'])).toContain('Synced 1 global memories');
    expect(loadAllEntries(path.join(dirs[2], '.hippo'), 'default').map((e) => e.content)).toEqual([
      expect.stringContaining(note),
    ]);
    expect(await shown(m, dirs[2])).toEqual(everyWay());
    const kept = loadAllEntries(m.globalRoot, 'default');
    expect(new Set(kept.map((e) => e.originProject))).toEqual(new Set(['reports']));
    expect(kept.map((e) => e.id)).toEqual(expect.arrayContaining(rows.map((e) => e.id)));
    for (const read of [
      ['context', '--auto'],
      ['recall', QUESTION],
    ]) {
      const every = await m.hippo(dirs[2], [...read, '--cross-project']);
      expect([every.includes(ALDER), every.includes(BIRCH)]).toEqual([true, true]);
    }
  });
});

describe('a folder with no store of its own, whose hooks save into the global store', () => {
  it('reads its note after a rename, a move and an init, and no folder of its name does', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [alder, birch] = [checkout(m, 'alder', 'reports'), checkout(m, 'birch', 'reports')];
    await m.hippo(alder, ['post-compact'], postCompactPayload('s0', alder, summaryWith([`Decision: ${ALDER}`])));
    expect(await shown(m, alder)).toEqual(everyWay('alder'));
    expect(await shown(m, birch)).toEqual(everyWay());

    const renamed = path.join(m.base, 'alder', 'papers');
    fs.renameSync(alder, renamed);
    expect(await shown(m, renamed)).toEqual(everyWay('alder'));
    // A new folder at the old path is another project.
    expect(await shown(m, checkout(m, 'alder', 'reports'))).toEqual(everyWay());

    const moved = path.join(folder(m, 'elsewhere'), 'papers');
    fs.renameSync(renamed, moved);
    initTestStore(path.join(moved, '.hippo'));
    // The hippo_recall tool now reads the folder's new store alone.
    expect(await shown(m, moved)).toEqual({ ...everyWay('alder'), hippo_recall: [] });
  });
});

describe('a folder with its own store', () => {
  it('reads its notes after a rename, and a copy of it is a project of its own', async () => {
    const m = machine();
    const alder = project(m, 'alder', 'reports');
    await m.hippo(alder, ['remember', ALDER]);
    const renamed = path.join(m.base, 'alder', 'papers');
    fs.renameSync(alder, renamed);
    expect(await shown(m, renamed)).toEqual(everyWay('alder'));

    const copy = path.join(m.base, 'alder', 'copy');
    fs.cpSync(renamed, copy, { recursive: true });
    const later = 'the Monday sheet means the rota that Alder prints';
    const id = /\[(\S+)\]/.exec(await m.hippo(renamed, ['remember', later]))![1];
    await m.hippo(renamed, ['share', id, '--force']);
    expect(await m.hippo(renamed, ['context', '--auto'])).toContain(later);
    expect(await m.hippo(copy, ['context', '--auto'])).not.toContain(later);
  });
});

describe('a recall that leaves notes of other projects out', () => {
  const LINE = /^2 matches in other projects not shown\. Add (.+) to see them\.$/m;

  async function sharedByTwo() {
    const m = machine();
    initTestStore(m.globalRoot);
    for (const [client, text] of Object.entries({ alder: ALDER, birch: BIRCH })) {
      const dir = project(m, client, `${client}-reports`);
      const id = /\[(\S+)\]/.exec(await m.hippo(dir, ['remember', text]))![1];
      await m.hippo(dir, ['share', id, '--force']);
    }
    return { m, cedar: project(m, 'cedar', 'cedar-reports') };
  }

  it('says how many in one line, names no project and no note, and shows them with the flag', async () => {
    const { m, cedar } = await sharedByTwo();
    const own = 'the Friday pack means the rota that Cedar prints';
    expect(await m.hippo(cedar, ['recall', QUESTION])).toBe(
      `No memories found for: ${QUESTION}\n2 matches in other projects not shown. Add --cross-project to see them.\n`,
    );
    await m.hippo(cedar, ['remember', own]);
    const text = await m.hippo(cedar, ['recall', QUESTION]);
    expect(text).toContain(own);
    expect(LINE.exec(text)?.[1]).toBe('--cross-project');
    expect(text).not.toMatch(/alder|birch/i);
    const every = await m.hippo(cedar, ['recall', QUESTION, '--cross-project']);
    expect([ALDER, BIRCH, own].filter((note) => !every.includes(note))).toEqual([]);
    expect(every).not.toContain('not shown');
    expect(await m.hippo(cedar, ['recall', 'zebra crossing'])).not.toContain('not shown');
    expect(await m.hippo(cedar, ['explain', QUESTION])).not.toMatch(/alder|birch/i);
    expect(await m.hippo(cedar, ['explain', QUESTION, '--cross-project'])).toContain('returned: 3');
  });

  it('adds one count to the JSON, and only when notes were left out', async () => {
    const { m, cedar } = await sharedByTwo();
    await m.hippo(cedar, ['remember', 'the Friday pack means the rota that Cedar prints']);
    const json = async (...flags: string[]) =>
      JSON.parse(await m.hippo(cedar, ['recall', QUESTION, '--json', ...flags]));
    const [kept, every] = [await json(), await json('--cross-project')];
    expect([kept.otherProjectMatches, kept.total, every.total]).toEqual([2, 1, 3]);
    expect(Object.keys(kept).filter((key) => !Object.keys(every).includes(key))).toEqual(['otherProjectMatches']);
  });

  it('a folder of no project, such as home, reads the notes of every project', async () => {
    const { m } = await sharedByTwo();
    const home = path.dirname(m.globalRoot);
    const text = await m.hippo(home, ['recall', QUESTION]);
    expect([text.includes(ALDER), text.includes(BIRCH), LINE.test(text)]).toEqual([true, true, false]);
  });

  it('the MCP tool follows the same rule over the global store', async () => {
    const { m } = await sharedByTwo();
    const bare = checkout(m, 'cedar', 'work');
    const recall = (args: { readonly query: string; readonly cross_project?: boolean }) =>
      m.hippo(bare, ['mcp'], toolCall('hippo_recall', args));
    const kept = await recall({ query: QUESTION });
    expect(kept).toContain('2 matches in other projects not shown. Add cross_project: true to see them.');
    expect(kept).not.toMatch(/alder|birch/i);
    const every = await recall({ query: QUESTION, cross_project: true });
    expect([every.includes(ALDER), every.includes(BIRCH)]).toEqual([true, true]);
  });
});
