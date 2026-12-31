// Which project reads which note, over every way an agent reads: the prompt hook, `hippo context`, `hippo recall`
// and the two MCP tools.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeFolderName } from '../../src/base/util/claude-session.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { checkout, folder, machine, moveFolder, project, type Machine } from '../_helpers/client-folders.js';
import { postCompactPayload, run, summaryWith } from '../_helpers/compaction-hooks.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import {
  addWorktree,
  chatStart,
  git,
  held,
  KEPT_STORES,
  rowsOfOneMessage,
  repository,
  typedIn,
  worktreeLayout,
  type Setup,
} from '../_helpers/linked-worktrees.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries, replaceDetectedConflicts, writeEntry } from '../_helpers/root-forms.js';
import { hippoRunAsync } from '../_helpers/spawn-hippo.js';
import { initTestStore } from '../_helpers/store-template.js';

const ALDER = 'the Friday pack means the claims list that Alder sends to its auditor';
const BIRCH = 'the Friday pack means the menu that Birch prints for its kitchen';
const QUESTION = 'what is the Friday pack';
const CLIENTS = ['alder', 'birch', 'cedar'] as const;
const SAYS = { alder: ALDER, birch: BIRCH, cedar: '' };

function nameProject(dir: string, id: string): void {
  fs.writeFileSync(path.join(dir, '.hippo-project.json'), JSON.stringify({ id }));
}

const promptHook = (cwd: string): string =>
  JSON.stringify({ session_id: 's1', cwd, hook_event_name: 'UserPromptSubmit', prompt: 'Please send the Friday pack' });

function toolCall(name: string, args: Readonly<Record<string, string | boolean>>): string {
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

describe('what a command saves for a client folder with no store', () => {
  const COMMANDS = {
    hippo_learn: (m, cwd) => m.hippo(cwd, ['mcp'], toolCall('hippo_learn', {})),
    'hippo sleep --global': (m, cwd) => m.hippo(cwd, ['sleep', '--global']),
    'hippo import --agents': (m, cwd) => m.hippo(cwd, ['import', '--agents']),
  } satisfies Record<string, Read>;

  /** Whether the client itself reads what `save` kept, after a new name and a first remote, and whether another does. */
  async function readers(save: Read, agentNote: boolean): Promise<boolean[]> {
    const m = machine();
    initTestStore(m.globalRoot);
    const [alder, birch] = [checkout(m, 'alder', 'reports'), checkout(m, 'birch', 'reports')];
    git(alder, 'init', '-q');
    if (agentNote) writeAgentNote(m, alder, ALDER);
    else git(alder, 'commit', '-q', '--allow-empty', '-m', `fix: ${ALDER}`);
    await save(m, alder);
    const renamed = path.join(folder(m, 'alder'), 'papers');
    await moveFolder(alder, renamed);
    git(renamed, 'remote', 'add', 'origin', 'https://github.com/alder/papers.git');
    const reads = await Promise.all([renamed, birch].map((cwd) => m.hippo(cwd, ['context', QUESTION])));
    return reads.map((text) => text.includes(ALDER));
  }

  it('git lessons and agent notes reach only that client, also after a new name and a first remote', async () => {
    const reads: Record<string, boolean[]> = {};
    for (const [way, save] of Object.entries(COMMANDS)) {
      reads[way] = await readers(save, way === 'hippo import --agents');
    }
    expect(reads).toEqual(Object.fromEntries(Object.keys(COMMANDS).map((way) => [way, [true, false]])));
  });

  it.each(['hippo_learn', 'hippo sleep --global'] as const)(
    '%s gives two clients with one commit subject a lesson each, and no second one on a repeat',
    async (way) => {
      const m = machine();
      initTestStore(m.globalRoot);
      const clients = [checkout(m, 'alder', 'reports'), checkout(m, 'birch', 'reports')];
      for (const cwd of clients) {
        git(cwd, 'init', '-q');
        git(cwd, 'commit', '-q', '--allow-empty', '-m', `fix: ${ALDER}`);
      }
      for (const cwd of [...clients, ...clients]) await COMMANDS[way](m, cwd);
      const reads = await Promise.all(clients.map((cwd) => m.hippo(cwd, ['context', QUESTION])));
      expect(reads.map((text) => text.includes(ALDER))).toEqual([true, true]);
      const origins = loadAllEntries(m.globalRoot, 'default').map((e) => e.originProject);
      expect([origins.length, new Set(origins).size]).toEqual([2, 2]);
    },
  );
});

describe('three clients on one machine at default settings', () => {
  it.each([
    ['three folder names', (client: string) => `${client}-reports`, false],
    ['one folder name', () => 'reports', false],
    ['one folder name and an id each', () => 'reports', true],
  ])('%s: 30 reads after a sleep show each client its own note and no other', async (_form, name, ids) => {
    const m = machine();
    const dirs = CLIENTS.map((client) => project(m, client, name(client)));
    for (const client of ['alder', 'birch'] as const) checkout(m, client, name(client));
    if (ids) dirs.forEach((dir, i) => nameProject(dir, `${CLIENTS[i]}-reports`));
    await Promise.all(
      CLIENTS.map(async (client, i) => {
        if (SAYS[client]) await m.hippo(dirs[i], ['remember', SAYS[client]]);
        for (let k = 0; k < 3; k++) await m.hippo(dirs[i], ['recall', QUESTION]);
        await m.hippo(dirs[i], ['sleep']);
      }),
    );
    if (fs.existsSync(m.globalRoot)) await m.hippo(m.base, ['sleep', '--global']);
    const owns = dirs.map((dir) => resolveProjectIdentity(dir)).map((own) => own.sharedName ?? own.name);
    expect(new Set(owns).size).toBe(CLIENTS.length);
    const held = loadAllEntries(m.globalRoot, 'default').map((e) => [e.content, e.originProject]);
    expect(held.sort()).toEqual(
      [
        [BIRCH, owns[1]],
        [ALDER, owns[0]],
      ].sort(),
    );
    for (let round = 0; round < 2; round++) {
      const reads = [await shown(m, dirs[0]), await shown(m, dirs[1]), await shown(m, dirs[2])];
      expect(reads).toEqual([everyWay('alder'), everyWay('birch'), everyWay()]);
    }
    const every = await m.hippo(dirs[2], ['recall', QUESTION, '--cross-project']);
    expect([every.includes(ALDER), every.includes(BIRCH)]).toEqual([true, true]);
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

  it('a folder that only a .hippo-project.json names is a project too', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    writeEntry(m.globalRoot, { ...createMemory(ALDER), originProject: 'alder-reports' });
    const cedar = folder(m, 'cedar', 'reports');
    fs.writeFileSync(path.join(cedar, '.hippo-project.json'), JSON.stringify({ id: 'cedar-reports' }));
    await m.hippo(cedar, ['post-compact'], postCompactPayload('s0', cedar, summaryWith([`Decision: ${BIRCH}`])));
    expect(await shown(m, cedar)).toEqual(everyWay('birch'));
  });

  it('hippo_conflicts names the pairs of the folder it runs in, and at home of every project', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [one, two] = [ALDER, 'the Friday pack never holds a claims list'].map((text) => ({
      ...createMemory(text),
      originProject: 'alder-reports',
    }));
    for (const entry of [one, two]) writeEntry(m.globalRoot, entry);
    const pair = { memoryAId: one.id, memoryBId: two.id, reason: 'always/never', score: 0.9 };
    replaceDetectedConflicts(m.globalRoot, [pair]);
    const cwds = [checkout(m, 'birch', 'reports'), m.home];
    const texts = await Promise.all(cwds.map((cwd) => m.hippo(cwd, ['mcp'], toolCall('hippo_conflicts', {}))));
    expect(texts.map((text) => text.includes(ALDER))).toEqual([false, true]);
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

    fs.mkdirSync(path.join(birch, '.git'));
    const own = /\[(\S+)\]/.exec(await m.hippo(birch, ['remember', BIRCH]))![1];
    fs.writeFileSync(
      path.join(birch, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/birch/menus.git\n',
    );
    await m.hippo(birch, ['share', own, '--force']);
    const shared = loadAllEntries(m.globalRoot, 'default').find((e) => e.content === BIRCH);
    expect(shared?.originProject).toBe('github.com/birch/menus');
  });
});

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
    // A checkout with no store reads what it saved there under the bare name, and it alone.
    const bare = checkout(m, 'cedar', 'work', 'reports');
    const note = 'the Monday sheet means the rota that Cedar prints';
    await m.hippo(bare, ['post-compact'], postCompactPayload('s0', bare, summaryWith([`Decision: ${note}`])));
    for (const table of ['memories', 'compactions']) {
      run(m.globalRoot, `UPDATE ${table} SET origin_project = 'reports' WHERE origin_project LIKE 'reports~%'`);
    }
    await m.hippo(m.base, ['projects', 'repair', '--global', '--apply']);
    expect(await m.hippo(bare, ['context', '--auto'])).toContain(note);
    expect(await shown(m, bare)).toEqual(everyWay());
    expect(await m.hippo(dirs[2], ['context', '--auto'])).not.toContain(note);
    expect(await m.hippo(dirs[2], ['sync'])).toContain('Synced 0 global memories');
    expect(await shown(m, dirs[2])).toEqual(everyWay());
    const kept = loadAllEntries(m.globalRoot, 'default');
    expect(
      kept
        .filter((e) => e.originProject === 'reports')
        .map((e) => e.id)
        .sort(),
    ).toEqual(rows.map((e) => e.id).sort());
    expect(kept).toHaveLength(rows.length + 1);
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
    await moveFolder(alder, renamed);
    expect(await shown(m, renamed)).toEqual(everyWay('alder'));
    // A new folder at the old path is another project.
    expect(await shown(m, checkout(m, 'alder', 'reports'))).toEqual(everyWay());

    const moved = path.join(folder(m, 'elsewhere'), 'papers');
    await moveFolder(renamed, moved);
    initTestStore(path.join(moved, '.hippo'));
    // The hippo_recall tool now reads the folder's new store alone.
    expect(await shown(m, moved)).toEqual({ ...everyWay('alder'), hippo_recall: [] });
  });
});

describe('the open session of a folder with no store', () => {
  it('stays out of hippo_recall with its session block, in every folder', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [alder, cedar] = [checkout(m, 'alder', 'reports'), checkout(m, 'cedar', 'reports')];
    const task = 'Please move the Alder meeting to the green room';
    const file = path.join(m.base, 'session.jsonl');
    const said = { type: 'user', cwd: alder, sessionId: 's1', message: { role: 'user', content: task } };
    fs.writeFileSync(file, `${JSON.stringify(said)}\n`);
    const hook = {
      session_id: 's1',
      cwd: alder,
      hook_event_name: 'PreCompact',
      trigger: 'auto',
      transcript_path: file,
    };
    await m.hippo(alder, ['pre-compact'], JSON.stringify(hook));
    expect(fs.readFileSync(path.join(m.globalRoot, 'buffer', 'active-task.md'), 'utf8')).toContain(task);
    const recall = toolCall('hippo_recall', { query: 'weather today', include_continuity: true });
    expect(await m.hippo(cedar, ['mcp'], recall)).not.toContain(task);
  });
});

/** A note that Claude Code keeps for a session in `cwd`; returns the session's transcript. */
function writeAgentNote(m: Machine, cwd: string, text: string): string {
  const session = path.join(m.home, '.claude', 'projects', claudeFolderName(cwd), 's1.jsonl');
  fs.mkdirSync(path.join(path.dirname(session), 'memory'), { recursive: true });
  fs.writeFileSync(session, `${JSON.stringify({ type: 'user', cwd, sessionId: 's1' })}\n`);
  const head = '---\nname: pack\ndescription: the pack\ntype: project\n---\n';
  fs.writeFileSync(path.join(path.dirname(session), 'memory', 'pack.md'), `${head}${text}\n`);
  return session;
}

/** `writeAgentNote`, then taken in as a hook does. */
async function agentNote(m: Machine, cwd: string, text: string): Promise<string> {
  const session = writeAgentNote(m, cwd, text);
  const log = path.join(m.base, 'notes.log');
  await m.hippo(cwd, ['__note-import-worker', '--transcript', session, '--cwd', cwd, '--log-file', log]);
  return session;
}

describe('a client folder that is copied, archived or replaced', () => {
  const copy = (from: string, to: string) => fs.cpSync(from, to, { recursive: true });

  it.each([
    ['archived, then copied back to its path', true, true],
    ['copied to a new name, then archived', false, true],
    ['archived by a copy, then copied to a new name', false, false],
    ['archived by a copy, then a new folder made at its path', true, false],
  ])('%s: the next folder reads none of its notes', async (_case, samePath, moved) => {
    const m = machine();
    initTestStore(m.globalRoot);
    const reads = async (cwd: string) => (await m.hippo(cwd, ['context', '--auto'])).includes(ALDER);
    const alder = checkout(m, 'alder');
    const next = samePath ? alder : path.join(m.base, 'birch');
    const archived = path.join(folder(m, 'archive'), 'alder');
    await m.hippo(alder, ['post-compact'], postCompactPayload('s0', alder, summaryWith([`Decision: ${ALDER}`])));
    if (moved && !samePath) copy(alder, next);
    if (moved) await moveFolder(alder, archived);
    else {
      copy(alder, archived);
      fs.rmSync(alder, { recursive: true });
    }
    if (moved && samePath) copy(archived, next);
    if (!moved && samePath) checkout(m, 'alder');
    if (!moved && !samePath) copy(archived, next);
    expect(await reads(next)).toBe(false);
    // A copy cannot be told from its first folder once that one is deleted, so neither reads the note.
    expect(await reads(archived)).toBe(moved);
  });
});

describe('repairs of the global store after a new folder took the path of an archived one', () => {
  it('leave the decision and the agent note with the archived folder', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const alder = checkout(m, 'alder', 'reports');
    const session = await agentNote(m, alder, BIRCH);
    const payload = JSON.parse(postCompactPayload('s1', alder, summaryWith([`Decision: ${ALDER}`])));
    await m.hippo(alder, ['post-compact'], JSON.stringify({ ...payload, transcript_path: session }));
    const archived = path.join(folder(m, 'archive'), 'reports');
    await moveFolder(alder, archived);
    checkout(m, 'alder', 'reports');
    const reads = async (cwd: string) => {
      const text = await m.hippo(cwd, ['context', QUESTION]);
      return [text.includes(ALDER), text.includes(BIRCH)];
    };
    expect(await reads(archived)).toEqual([true, true]);
    expect(await m.hippo(alder, ['doctor'])).not.toContain('hippo projects repair');
    await m.hippo(alder, ['sleep', '--global']);
    await m.hippo(alder, ['projects', 'repair', '--global', '--apply']);
    // Claude Code keeps its own notes by path, so the new folder has that one from Claude Code too.
    expect((await reads(alder))[0]).toBe(false);
    expect(await reads(archived)).toEqual([true, true]);
  });
});

describe('a folder on a disk that was mounted again under another number', () => {
  it('keeps its id, and a later copy of it still reads none of its notes', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const reads = async (cwd: string) => (await m.hippo(cwd, ['context', '--auto'])).includes(ALDER);
    const alder = checkout(m, 'alder');
    await m.hippo(alder, ['post-compact'], postCompactPayload('s0', alder, summaryWith([`Decision: ${ALDER}`])));
    const marker = path.join(alder, '.git', 'hippo-folder.json');
    const held = JSON.parse(fs.readFileSync(marker, 'utf8'));
    fs.writeFileSync(marker, JSON.stringify({ ...held, node: held.node.replace(/^\d+/, '7') }));
    expect(await reads(alder)).toBe(true);
    const archived = path.join(folder(m, 'archive'), 'alder');
    await moveFolder(alder, archived);
    const birch = path.join(m.base, 'birch');
    fs.cpSync(archived, birch, { recursive: true });
    expect([await reads(birch), await reads(archived)]).toEqual([false, true]);
  });
});

describe('a folder with its own store', () => {
  it('reads the notes of its agent after its store is unpacked in a new folder', async () => {
    const m = machine();
    const alder = project(m, 'alder', 'reports');
    await agentNote(m, alder, ALDER);
    const next = folder(m, 'desk', 'reports');
    fs.cpSync(path.join(alder, '.hippo'), path.join(next, '.hippo'), { recursive: true });
    fs.rmSync(alder, { recursive: true });
    expect(await m.hippo(next, ['context', QUESTION])).toContain(ALDER);
  });

  it('reads its notes after a rename, and a copy of it is a project of its own', async () => {
    const m = machine();
    const alder = project(m, 'alder', 'reports');
    await m.hippo(alder, ['remember', ALDER]);
    const renamed = path.join(m.base, 'alder', 'papers');
    await moveFolder(alder, renamed);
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

describe('folders that are one project', () => {
  const NOTE = `Decision: ${ALDER}`;

  it('two worktrees of one repo with no remote, and two clones of one remote, share their notes', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const main = folder(m, 'alder', 'reports');
    git(main, 'init', '-q');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'start');
    git(main, 'worktree', 'add', '-q', path.join(m.base, 'alder', 'reports-draft'));
    const clones = ['desk', 'laptop'].map((at) => folder(m, at, 'menus'));
    for (const at of clones) {
      git(at, 'init', '-q');
      git(at, 'remote', 'add', 'origin', 'https://github.com/birch/menus.git');
    }
    for (const [one, other] of [[main, path.join(m.base, 'alder', 'reports-draft')], clones]) {
      const session = path.basename(one);
      const text = one === main ? NOTE : `Decision: ${BIRCH}`;
      await m.hippo(one, ['post-compact'], postCompactPayload(session, one, summaryWith([text])));
      // With no query, `hippo context` asks with the branch name, which a worktree has of its own.
      const reads = [await WAYS['the prompt hook'](m, other), await m.hippo(other, ['context', QUESTION])];
      const [own, not] = one === main ? [ALDER, BIRCH] : [BIRCH, ALDER];
      expect(reads.map((text) => [text.includes(own), text.includes(not)])).toEqual([
        [true, false],
        [true, false],
      ]);
    }
    // The worktree's link names the old path, which must stay free for another folder.
    await moveFolder(main, path.join(m.base, 'alder', 'papers'));
    await m.hippo(path.join(m.base, 'alder', 'reports-draft'), ['context', QUESTION]);
    expect(fs.existsSync(main)).toBe(false);
  });

  it('the notes an older release filed under a worktree name go where the main checkout reads them', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const main = project(m, 'alder', 'reports');
    git(main, 'init', '-q');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'start');
    git(main, 'worktree', 'add', '-q', path.join(m.base, 'alder', 'draft'));
    writeEntry(m.globalRoot, { ...createMemory(ALDER), originProject: 'draft' });
    const list = await m.hippo(main, ['projects', '--global']);
    const command = /hippo (projects merge draft \S+ --global)/.exec(list)![1];
    await m.hippo(main, [...command.split(' '), '--apply']);
    expect(await m.hippo(main, ['context', QUESTION])).toContain(ALDER);
  });

  const MAIN_RULE = 'always send the Friday pack twice';
  const TREE_RULE = 'never print the menu before noon';

  it.each<[string, Setup]>([
    ['beside the project', {}],
    ['inside it', { inside: true }],
    ['inside it, with `.hippo` text copies in Git', { inside: true, copies: true }],
    ['beside it, with `.hippo` text copies in Git', { copies: true }],
    ['a folder below the root whose twin has its own store', { sub: 'billing' }],
  ])('a worktree %s: a rule typed in either checkout shows in the other, and nowhere else', async (_at, setup) => {
    const m = machine();
    initTestStore(m.globalRoot);
    const { root, main, tree, cwd } = worktreeLayout(m, setup);
    await typedIn(m, main, `From now on, ${MAIN_RULE}`);
    expect(await chatStart(m, cwd)).toContain(MAIN_RULE);
    await typedIn(m, cwd, `From now on, ${TREE_RULE}`);
    git(root, 'worktree', 'remove', '--force', tree);
    const reads = [await chatStart(m, main), await chatStart(m, checkout(m, 'birch', 'reports'))];
    expect(reads.map((text) => [text.includes(MAIN_RULE), text.includes(TREE_RULE)])).toEqual([
      [true, true],
      [false, false],
    ]);
  });

  it.each(KEPT_STORES)('%s keeps its store', async (_kind, build) => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [cwd, holds, others] = await build(m);
    await typedIn(m, cwd, `From now on, ${TREE_RULE}`);
    expect(held(holds, TREE_RULE)).toBeGreaterThan(0);
    expect(others.map((root) => held(root, TREE_RULE))).toEqual(others.map(() => 0));
  });

  it('two worktrees that end a session at the same time lose no rule', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const { root, store, tree } = worktreeLayout(m);
    const reports = (at: string) => Array.from({ length: 20 }, (_, i) => `report ${at}-${i} in its drawer`);
    const rules = (at: string) => reports(at).map((report) => `From now on, always file ${report}`);
    const second = addWorktree(root, path.join(m.base, 'alder', 'y'));
    await Promise.all([typedIn(m, tree, ...rules('north')), typedIn(m, second, ...rules('south'))]);
    expect([...reports('north'), ...reports('south')].filter((report) => held(store, report) === 0)).toEqual([]);
  });

  it.each<[string, Setup]>([
    ['no remote and `.hippo` text copies in Git', { copies: true }],
    ['a remote and a store in a folder of the repository', { sub: 'billing', remote: true }],
  ])('%s: a rule that a worktree saved in the home store still shows there alone', async (_layout, setup) => {
    const m = machine();
    initTestStore(m.globalRoot);
    const { store, cwd } = worktreeLayout(m, { ...setup, store: false, branch: 'send-the-friday-pack' });
    // Saved while the main checkout had no `.hippo`, so under the names the worktree had then.
    const aside = `${store}-aside`;
    if (fs.existsSync(store)) await moveFolder(store, aside);
    await typedIn(m, cwd, `From now on, ${MAIN_RULE}`);
    if (fs.existsSync(aside)) await moveFolder(aside, store);
    initTestStore(store);
    expect(held(m.globalRoot, MAIN_RULE)).toBeGreaterThan(0);
    const ways = [chatStart, WAYS['the prompt hook'], WAYS['hippo recall'], WAYS.hippo_context];
    const shows = (at: string) => Promise.all(ways.map(async (way) => (await way(m, at)).includes(MAIN_RULE)));
    expect(await shows(cwd)).toEqual([true, true, true, true]);
    expect(await shows(checkout(m, 'birch', 'reports'))).toEqual([false, false, false, false]);
  });

  it.each([
    ['a plain message leaves no row', 'Please move to the green room', 'green room', [0, 0], true, false],
    ['a typed rule leaves the one row of the main checkout', MAIN_RULE, MAIN_RULE, [1, 0], false, true],
  ] as const)('with whole messages off, in a worktree %s', async (_name, text, words, want, inTree, off) => {
    const message = text === MAIN_RULE ? `From now on, ${text}` : text;
    expect(await rowsOfOneMessage(message, words, true, true)).toEqual(want);
    expect(await rowsOfOneMessage(message, words, inTree, off)).toEqual([1, 0]);
  });

  it('`hippo init` and `--scan` make no store in a worktree of a project that has one', async () => {
    const m = machine();
    const { root, tree, store } = worktreeLayout(m);
    const flags = ['--no-hooks', '--no-schedule', '--no-learn', '--no-embeddings'];
    expect(await m.hippo(tree, ['init', ...flags])).toContain(`Already initialized at ${store}`);
    const scan = path.join(m.base, 'scan');
    addWorktree(repository(m, 'scan', 'a'), path.join(scan, 'a-tree'));
    addWorktree(root, path.join(scan, 'of-outside'));
    addWorktree(repository(m, 'elsewhere'), path.join(scan, 'loose'));
    await m.hippo(m.base, ['init', '--scan', scan, ...flags]);
    const dirs = [tree, ...['a', 'a-tree', 'of-outside', 'loose'].map((name) => path.join(scan, name))];
    expect(dirs.map((dir) => fs.existsSync(path.join(dir, '.hippo')))).toEqual([false, true, false, false, true]);
  });
});

describe('a global store that stands inside a project folder', () => {
  it.each(['.hippo', 'agent-store'])('%s: that folder reads its notes there, and no other folder does', async (at) => {
    const alder = makeRoot('inner-global', { init: false });
    const m = machine({ HIPPO_HOME: path.join(alder, at) });
    initTestStore(path.join(alder, '.hippo'));
    const read = async (cwd: string) => (await m.hippo(cwd, ['context', '--auto'])).includes(ALDER);
    await m.hippo(alder, ['remember', ALDER, '--global']);
    expect(await read(alder)).toBe(true);
    expect(await read(project(m, 'birch', path.basename(alder)))).toBe(false);
    // The MCP tools too go by the folder they run in, not by the folder around the store.
    const birch = checkout(m, 'cedar', path.basename(alder));
    await m.hippo(birch, ['post-compact'], postCompactPayload('s0', birch, summaryWith([`Decision: ${BIRCH}`])));
    expect(await shown(m, birch)).toEqual(everyWay('birch'));
  });

  it.each(['.hippo', 'agent-store'])('%s: keeps its notes after a new name and a first remote', async (at) => {
    const place = machine();
    const alder = checkout(place, 'alder');
    const cedar = path.join(place.base, 'cedar');
    const [before, after] = [alder, cedar].map((dir) => machine({ HIPPO_HOME: path.join(dir, at) }));
    initTestStore(path.join(alder, at));
    await before.hippo(alder, ['remember', ALDER, '--global']);
    await moveFolder(alder, cedar);
    expect(await shown(after, cedar)).toEqual(everyWay('alder'));
    fs.appendFileSync(
      path.join(cedar, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/alder/cedar.git\n',
    );
    expect(await shown(after, cedar)).toEqual(everyWay('alder'));
  });
});

describe('the file that keeps the id of a folder', () => {
  it('never lands in a commit, with a store in the folder or without', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [withStore, without] = [project(m, 'alder', 'reports'), folder(m, 'birch', 'reports')];
    for (const dir of [withStore, without]) {
      git(dir, 'init', '-q');
      await m.hippo(dir, ['context', '--auto']);
      git(dir, 'add', '-A');
      const staged = execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' });
      expect(staged).not.toContain('hippo-folder.json');
    }
    // A second clone holds the Markdown copy and its old ignore file, and no database.
    fs.writeFileSync(path.join(withStore, '.hippo', '.gitignore'), '*.db*\n');
    git(withStore, 'add', '.hippo/.gitignore');
    git(withStore, 'commit', '-qm', 'notes');
    const draft = path.join(m.base, 'alder', 'draft');
    git(m.base, 'clone', '-q', withStore, draft);
    await m.hippo(draft, ['context', '--auto']);
    git(draft, 'add', '-A');
    expect(fs.existsSync(path.join(draft, '.hippo', 'hippo-folder.json'))).toBe(true);
    expect(execFileSync('git', ['ls-files'], { cwd: draft, encoding: 'utf8' })).not.toContain('hippo-folder.json');

    const kept = [path.join(withStore, '.hippo'), path.join(without, '.git')];
    expect(kept.map((dir) => fs.existsSync(path.join(dir, 'hippo-folder.json')))).toEqual([true, true]);
  });
});

describe('the rows of the README table that the 30 reads do not cover', () => {
  const TYPED = 'Please move the Alder meeting to the green room';
  const RULE = 'From now on, always print the claims list twice';

  /** A project with a saved note and one ended Claude Code session, on a machine that can only read. */
  async function endedSession() {
    const m = machine();
    const dir = project(m, 'alder', 'reports');
    await m.hippo(dir, ['remember', ALDER]);
    const typed = [TYPED, RULE].map((content) => JSON.stringify({ type: 'user', message: { role: 'user', content } }));
    const file = path.join(m.base, 'session.jsonl');
    fs.writeFileSync(file, `${typed.join('\n')}\n`);
    const end = ['__session-end-worker', '--transcript', file, '--log-file', path.join(m.base, 'end.log')];
    await m.hippo(dir, [...end, '--session-id', 's1']);
    return { m, dir, end };
  }

  it('the next session reads the note and the typed words, and only the words stay out of the Markdown copy', async () => {
    const { m, dir } = await endedSession();
    const read = async (query: string, words: string) => (await m.hippo(dir, ['recall', query])).includes(words);
    expect([await read(QUESTION, ALDER), await read('green room meeting', TYPED)]).toEqual([true, true]);
    const copy = path.join(dir, '.hippo', 'episodic');
    const files = fs.readdirSync(copy).map((name) => fs.readFileSync(path.join(copy, name), 'utf8'));
    const held = [ALDER, 'always print the claims list twice', 'green room'];
    expect(held.map((words) => files.some((text) => text.includes(words)))).toEqual([true, true, false]);
  });

  it('a session with HIPPO_READ_ONLY=1 reads the notes and saves nothing', async () => {
    const { m, dir, end } = await endedSession();
    const env = { PATH: process.env.PATH, HOME: m.home, USERPROFILE: m.home, HIPPO_HOME: m.globalRoot };
    const readOnly = (args: string[]) =>
      hippoRunAsync(args, { cwd: dir, env: { ...env, HIPPO_SKIP_SCHEDULE: '1', HIPPO_READ_ONLY: '1' } });
    const before = loadAllEntries(path.join(dir, '.hippo'), 'default');
    expect((await readOnly(['recall', QUESTION])).stdout).toContain(ALDER);
    expect((await readOnly(['remember', BIRCH])).status).toBe(1);
    await readOnly([...end, '--session-id', 's2']);
    expect(loadAllEntries(path.join(dir, '.hippo'), 'default')).toEqual(before);
  });

  it('an agent in a folder of no project reads every note in the global store', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    for (const [client, text] of [
      ['alder', ALDER],
      ['birch', BIRCH],
    ]) {
      const dir = project(m, client, 'reports');
      const id = /\[(\S+)\]/.exec(await m.hippo(dir, ['remember', text]))![1];
      await m.hippo(dir, ['share', id, '--force']);
    }
    const text = await m.hippo(m.home, ['context', '--auto']);
    expect([text.includes(ALDER), text.includes(BIRCH)]).toEqual([true, true]);
  });
});

describe('two clients whose stores are swapped', () => {
  const NOTES = {
    northwind: 'the Friday pack means the claims list that Northwind sends to its auditor',
    contoso: 'the Friday pack means the menu that Contoso prints for its kitchen',
  };

  it.each([
    ['its own store', 'northwind', [true, false]],
    ['the store of the other client in its place', 'contoso', [false, true]],
    ['no store', null, [false, false]],
  ] as const)('an agent of Northwind reads what %s holds, by every way', async (_form, held, want) => {
    const [north, south] = [machine(), machine()];
    for (const [m, note] of [
      [north, NOTES.northwind],
      [south, NOTES.contoso],
    ] as const) {
      initTestStore(m.globalRoot);
      // A note of no project, since the project rule hides another project's note whichever store holds it.
      await m.hippo(m.base, ['remember', note, '--global']);
    }
    const stores = { northwind: north.globalRoot, contoso: south.globalRoot };
    const agent = machine({ HIPPO_HOME: held ? stores[held] : path.join(north.base, 'no-store') });
    // The hippo_recall tool reads the folder's own store alone, so the folder's store is swapped too.
    const dir = checkout(agent, 'northwind', 'reports');
    if (held) fs.cpSync(stores[held], path.join(dir, '.hippo'), { recursive: true });
    for (const way of EVERY_WAY) {
      // With no store a command ends in an error, whose text must hold neither note.
      const text = await WAYS[way](agent, dir).catch((err: Error) => {
        if (held) throw err;
        return String(err);
      });
      expect([way, text.includes(NOTES.northwind), text.includes(NOTES.contoso)]).toEqual([way, ...want]);
    }
  });
});

describe('a recall that leaves notes of other projects out', () => {
  const line = (flag: string) =>
    'At least 2 matches in other projects not shown; they can belong to another client. ' +
    `Add ${flag} only when the user asks for another project.`;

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
      `No memories found for: ${QUESTION}\n${line('--cross-project')}\n`,
    );
    await m.hippo(cedar, ['remember', own]);
    const text = await m.hippo(cedar, ['recall', QUESTION]);
    expect(text).toContain(own);
    expect(text.split('\n')).toContain(line('--cross-project'));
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
    expect([text.includes(ALDER), text.includes(BIRCH), text.includes('not shown')]).toEqual([true, true, false]);
  });

  it('the MCP tool follows the same rule over the global store', async () => {
    const { m } = await sharedByTwo();
    const bare = checkout(m, 'cedar', 'work');
    const recall = (args: { readonly query: string; readonly cross_project?: boolean }) =>
      m.hippo(bare, ['mcp'], toolCall('hippo_recall', args));
    const kept = await recall({ query: QUESTION });
    expect(kept).toContain(line('cross_project: true'));
    expect(kept).not.toMatch(/alder|birch/i);
    const every = await recall({ query: QUESTION, cross_project: true });
    expect([every.includes(ALDER), every.includes(BIRCH)]).toEqual([true, true]);
  });
});
