// Notes that hooks saved in the global store under a plain folder name, before a folder had an id: which
// folder of that name reads them, and how the others say so.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeFolderName } from '../../src/base/util/claude-session.js';
import { checkout, folder, machine, moveFolder, project, type Machine } from '../_helpers/client-folders.js';
import { postCompactPayload, run, summaryWith } from '../_helpers/compaction-hooks.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { addWorktree, repository, worktreeLayout } from '../_helpers/linked-worktrees.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

const TRANSCRIPT = 'never send the Friday pack without the claims list';
const COMPACTED = 'the Friday pack means the claims list that Alder sends';
const GONE = 'the Monday sheet goes out at noon';
const BETWEEN = 'the Tuesday call is held in the blue room';
const NOTES = [TRANSCRIPT, COMPACTED, GONE, BETWEEN];

/** A Claude Code transcript that opens in `start` and ends in `end`. */
function transcript(m: Machine, session: string, start: string, end = start): void {
  const dir = path.join(m.home, '.claude', 'projects', claudeFolderName(start));
  fs.mkdirSync(dir, { recursive: true });
  // One line of padding puts the end past the part that is read from the start.
  const padding = JSON.stringify({ type: 'progress', sessionId: session, data: 'x'.repeat(70_000) });
  const line = (cwd: string) => JSON.stringify({ type: 'user', cwd, sessionId: session, message: { role: 'user' } });
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), [line(start), padding, line(end), ''].join('\n'));
}

function saved(m: Machine, content: string, session: string): void {
  const entry = createMemory(content, {
    source: 'capture',
    tags: ['rule', 'captured', 'from-user'],
    pinned: true,
    confidence: 'observed',
  });
  writeEntry(m.globalRoot, { ...entry, sourceSessionId: session, originProject: 'reports' });
}

async function oldStore() {
  const m = machine();
  initTestStore(m.globalRoot);
  const [alder, birch] = [checkout(m, 'alder', 'reports'), checkout(m, 'birch', 'reports')];
  const summary = summaryWith([`Decision: ${COMPACTED}`]);
  await m.hippo(alder, ['post-compact'], postCompactPayload('compacted', alder, summary));
  for (const table of ['memories', 'compactions']) {
    run(m.globalRoot, `UPDATE ${table} SET origin_project = 'reports' WHERE origin_project LIKE 'reports~%'`);
  }
  // The folder had no id then, so it has no marker either.
  fs.rmSync(path.join(alder, '.git', 'hippo-folder.json'));
  transcript(m, 'traced', alder);
  transcript(m, 'between', alder, birch);
  saved(m, TRANSCRIPT, 'traced');
  saved(m, GONE, 'gone');
  saved(m, BETWEEN, 'between');
  // It was compacted in one of its two folders, which tells no more than its transcript does.
  run(
    m.globalRoot,
    "INSERT INTO compactions (id, tenant_id, session_id, cwd, started_at, origin_project) SELECT 'c2', tenant_id, " +
      "'between', cwd, started_at, origin_project FROM compactions LIMIT 1",
  );
  return { m, alder, birch };
}

const holds = (text: string): string[] => NOTES.filter((note) => text.includes(note));
const prompt = (cwd: string) =>
  JSON.stringify({ session_id: 's9', cwd, hook_event_name: 'UserPromptSubmit', prompt: 'Please send the Friday pack' });
const hook = async (m: Machine, cwd: string) =>
  holds(await m.hippo(cwd, ['context', '--pinned-only', '--format', 'additional-context'], prompt(cwd)));
const context = async (m: Machine, cwd: string, ...flags: string[]) =>
  holds(await m.hippo(cwd, ['context', '--auto', ...flags]));
const recall = async (m: Machine, cwd: string, ...flags: string[]) =>
  holds(await m.hippo(cwd, ['recall', 'Friday pack Monday sheet Tuesday call', ...flags]));
const rules = async (m: Machine, cwd: string) => holds(await m.hippo(cwd, ['session-rules'], prompt(cwd)));
const originOf = (m: Machine, note: string) =>
  loadAllEntries(m.globalRoot, 'default').find((e) => e.content.includes(note))?.originProject;

describe('notes under a plain folder name that several client folders have', () => {
  it('no other folder of that name reads them, with a remote, with a store or with neither', async () => {
    const { m, birch } = await oldStore();
    const dana = checkout(m, 'dana', 'reports');
    fs.appendFileSync(
      path.join(dana, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/dana/reports\n',
    );
    for (const cwd of [birch, dana, project(m, 'cedar', 'reports')]) {
      expect([await rules(m, cwd), await hook(m, cwd), await context(m, cwd)]).toEqual([[], [], []]);
      expect(await recall(m, cwd)).toEqual([]);
      expect(await context(m, cwd, '--cross-project')).toEqual(NOTES);
      expect(await recall(m, cwd, '--cross-project')).toEqual(NOTES);
    }
    expect(NOTES.map((note) => originOf(m, note))).toEqual(NOTES.map(() => 'reports'));
  });

  it('the folder their session ran in takes them back once, and keeps them after a rename', async () => {
    const { m, alder } = await oldStore();
    for (const read of [hook, rules, context]) {
      expect(await read(m, alder)).toEqual(read === rules ? [TRANSCRIPT] : [TRANSCRIPT, COMPACTED]);
    }
    const own = originOf(m, TRANSCRIPT);
    expect(own).toMatch(/^reports~[0-9a-f]{8}$/);
    // One session is gone from the disk and one ran in two folders, so nothing says whose they are.
    expect(NOTES.map((note) => originOf(m, note))).toEqual([own, own, 'reports', 'reports']);
    const claims = await m.hippo(alder, ['audit', 'list', '--global', '--op', 'project_repair', '--json']);
    expect(claims.match(/folder-claim/g)).toHaveLength(1);

    const renamed = path.join(folder(m, 'alder'), 'papers');
    await moveFolder(alder, renamed);
    expect(await context(m, renamed)).toEqual([TRANSCRIPT, COMPACTED]);
  });

  it('a worktree beside the project takes back the old notes of its own chats', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const { main, tree } = worktreeLayout(m);
    transcript(m, 'traced', tree);
    saved(m, TRANSCRIPT, 'traced');
    const other = checkout(m, 'birch', 'reports');
    const reads = [await rules(m, tree), await rules(m, main), await rules(m, other)];
    expect(reads).toEqual([[TRANSCRIPT], [TRANSCRIPT], []]);
  });

  it('a worktree takes no old note of a session that ran at its path before it was made', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const main = repository(m, 'alder', 'reports');
    initTestStore(path.join(main, '.hippo'));
    const tree = path.join(m.base, 'alder', 'x');
    transcript(m, 'traced', tree);
    saved(m, TRANSCRIPT, 'traced');
    addWorktree(main, tree);
    expect([await rules(m, tree), await rules(m, main)]).toEqual([[], []]);
  });

  it('takes them back when Claude Code wrote the folder name in another case', async () => {
    const { m, alder } = await oldStore();
    const sessions = path.join(m.home, '.claude', 'projects');
    fs.renameSync(
      path.join(sessions, claudeFolderName(alder)),
      path.join(sessions, claudeFolderName(alder).toUpperCase()),
    );
    expect(await rules(m, alder)).toEqual([TRANSCRIPT]);
  });

  it('a new folder at the path of an archived one takes none of them', async () => {
    const { m, alder } = await oldStore();
    await moveFolder(alder, path.join(folder(m, 'archive'), 'reports'));
    checkout(m, 'alder', 'reports');
    expect([await rules(m, alder), await hook(m, alder), await context(m, alder)]).toEqual([[], [], []]);
    expect(await m.hippo(alder, ['doctor'])).toContain('4 old notes');
  });

  it('a folder that has got a store since keeps them after a rename too', async () => {
    const { m, alder } = await oldStore();
    initTestStore(path.join(alder, '.hippo'));
    // The first command after the upgrade only reads.
    expect(await rules(m, alder)).toEqual([TRANSCRIPT]);
    const renamed = path.join(folder(m, 'alder'), 'papers');
    await moveFolder(alder, renamed);
    expect(await context(m, renamed)).toEqual([TRANSCRIPT, COMPACTED]);
  });

  it('doctor counts the rest, and its command gives them to the folder', async () => {
    const { m, alder } = await oldStore();
    // Doctor only looks, so it counts the notes that the next read takes back too.
    expect(await m.hippo(alder, ['doctor'])).toContain('4 old notes');
    expect(NOTES.map((note) => originOf(m, note))).toEqual(NOTES.map(() => 'reports'));
    await context(m, alder);
    const report = await m.hippo(alder, ['doctor']);
    expect(report).toContain('2 old notes in the global store under the plain folder name reports');
    const command = /hippo (projects merge reports reports~[0-9a-f]{8} --global --apply)/.exec(report)![1];
    await m.hippo(alder, command.split(' '));
    expect([await context(m, alder), await recall(m, alder)]).toEqual([NOTES, NOTES]);
    expect(await m.hippo(alder, ['doctor'])).not.toContain('plain folder name');
  });
});

it('doctor names a command that a shell reads whole for a folder with a special character', async () => {
  const m = machine();
  initTestStore(m.globalRoot);
  const folderNamed = checkout(m, 'alder', 'r&d');
  writeEntry(m.globalRoot, { ...createMemory(GONE), originProject: 'r&d' });
  const report = await m.hippo(folderNamed, ['doctor']);
  const args = /hippo (projects merge .* --global --apply)/.exec(report)![1];
  const said = execSync(`node -p "process.argv.slice(1).join()" -- ${args}`, { encoding: 'utf8', stdio: 'pipe' });
  expect(said.trim()).toMatch(/^projects,merge,r&d,r&d~[0-9a-f]{8},--global,--apply$/);
});

describe('an old copy that a folder with a store put in the global store', () => {
  it.each([
    ['share', 'has faded in the folder', 'dormant', 'reports'],
    ['promote', 'was forgotten in the folder', 'forget', null],
  ])('of a %s whose note %s goes back to that folder and to no other', async (verb, _what, then, label) => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [alder, birch] = [project(m, 'alder', 'reports'), project(m, 'birch', 'reports')];
    const own = path.join(alder, '.hippo');
    const entry = createMemory(COMPACTED, { source: 'cli' });
    writeEntry(own, { ...entry, originProject: 'reports' });
    await m.hippo(alder, [verb, entry.id, ...(verb === 'share' ? ['--force'] : [])]);
    // The label and the origin that a release before the folder ids gave the copy.
    run(m.globalRoot, "UPDATE memories SET origin_project = 'reports'");
    if (label) run(m.globalRoot, `UPDATE memories SET source = 'shared:${label}:' || created`);
    if (then === 'forget') await m.hippo(alder, ['forget', entry.id]);
    else {
      run(own, "UPDATE memories SET last_retrieved = '2024-01-01T00:00:00.000Z', half_life_days = 1, strength = 0.001");
      await m.hippo(alder, ['sleep', '--no-share']);
    }
    expect(loadAllEntries(own, 'default')).toEqual([]);
    expect([await context(m, birch), await context(m, alder)]).toEqual([[], [COMPACTED]]);
    expect(await m.hippo(alder, ['doctor'])).not.toContain('plain folder name');
  });
});

describe('an old copy that a namesake folder pulled into its own store', () => {
  it('goes back to the folder that shared it, whichever of the two opens first and from a folder below too', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [alder, birch] = [project(m, 'alder', 'reports'), project(m, 'birch', 'reports')];
    const entry = createMemory(COMPACTED, { source: 'cli' });
    writeEntry(path.join(alder, '.hippo'), { ...entry, originProject: 'reports' });
    await m.hippo(alder, ['share', entry.id, '--force']);
    run(m.globalRoot, "UPDATE memories SET origin_project = 'reports', source = 'shared:reports:' || created");
    // What `hippo sync` of that release did: the global row, under its own id.
    const [copy] = loadAllEntries(m.globalRoot, 'default');
    writeEntry(path.join(birch, '.hippo'), copy);
    await context(m, birch);
    expect(originOf(m, COMPACTED)).toBe('reports');
    await context(m, folder(m, 'alder', 'reports', 'src'));
    expect(originOf(m, COMPACTED)).toMatch(/^reports~[0-9a-f]{8}$/);
  });
});

describe('a session in a folder that holds only the Markdown copy of its notes', () => {
  it('saves its decision for that folder and none other of its name', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [alder, birch] = [checkout(m, 'alder', 'reports'), checkout(m, 'birch', 'reports')];
    for (const dir of [alder, birch]) fs.mkdirSync(path.join(dir, '.hippo', 'episodic'), { recursive: true });
    const decision = 'We decided to use the blue folder for the Friday pack';
    const said = { role: 'assistant', content: [{ type: 'text', text: decision }] };
    const file = path.join(m.base, 'session.jsonl');
    fs.writeFileSync(file, `${JSON.stringify({ type: 'assistant', cwd: alder, message: said })}\n`);
    const end = ['__session-end-worker', '--transcript', file, '--session-id', 's1'];
    await m.hippo(alder, [...end, '--log-file', path.join(m.base, 'end.log')]);
    await m.hippo(alder, ['post-compact'], postCompactPayload('s2', alder, summaryWith([`Decision: ${GONE}`])));
    expect(originOf(m, GONE)).toMatch(/^reports~/);
    const reads = [await m.hippo(alder, ['context', '--auto']), await m.hippo(birch, ['context', '--auto'])];
    expect(reads.map((text) => [text.includes('blue folder'), text.includes(GONE)])).toEqual([
      [true, true],
      [false, false],
    ]);
  });
});

describe('a failed command in a folder with no store', () => {
  const failure = (cwd: string) =>
    JSON.stringify({
      session_id: 's1',
      cwd,
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'make pack' },
      error: 'Exit code 3\nmake pack failed: the claims list has no header row',
    });

  it('is a lesson of that folder alone, and a second folder that meets it keeps its own', async () => {
    const m = machine();
    initTestStore(m.globalRoot);
    const [alder, birch] = [checkout(m, 'alder', 'reports'), checkout(m, 'birch', 'menus')];
    const lesson = 'the claims list has no header row';
    const reads = async () =>
      Promise.all([alder, birch].map(async (cwd) => (await m.hippo(cwd, ['context', '--auto'])).includes(lesson)));
    await m.hippo(alder, ['capture-error'], failure(alder));
    expect(await reads()).toEqual([true, false]);
    await m.hippo(birch, ['capture-error'], failure(birch));
    await m.hippo(birch, ['capture-error'], failure(birch));
    expect(await reads()).toEqual([true, true]);
    expect(loadAllEntries(m.globalRoot, 'default')).toHaveLength(2);
  });
});
