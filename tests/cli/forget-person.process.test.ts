// `hippo forget --person` as a person runs it: a real terminal, and stores that another program holds.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';
import { mergedHeader, mergedText } from '../../src/base/util/same-text.js';
import { runCli } from '../../src/cli.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { saveDecision } from '../../src/entry/testing.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { insertEntityRow } from '../../src/store/sqlite/graph/graph-writes.js';
import { forgetPersonCommand } from '../../src/surface/cli/forget-person.js';
import { chatWorld, idIn } from '../_helpers/chat-world.js';
import { postCompactPayload, summaryWith } from '../_helpers/compaction-hooks.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { HIPPO_BIN } from '../_helpers/hippo-bin.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { objectsAt } from '../_helpers/objects-at.js';
import { dump } from '../_helpers/person-store.js';
import {
  batchWriteAndDeleteInFolder,
  loadAllEntries,
  loadDormantMemories,
  writeEntry,
} from '../_helpers/root-forms.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import { onHandle } from '../_helpers/test-session.js';
import { childEnv } from '../_helpers/with-fake-home.js';

const NAME = 'Anouk Verhaeghe';
const NAMED = `${NAME} likes the Cedar plan`;
const FACT = 'the cedar plan is liked';
const SHARED = { source: 'shared:shop:2026-02-02T00:00:00.000Z', created: '2026-01-02T00:00:00.000Z' };

let home: string;
let shop: string;

beforeEach(() => {
  home = realpathSync.native(makeRoot('person-home'));
  shop = realpathSync.native(makeStore('person-shop').root);
  vi.stubEnv('HIPPO_HOME', home);
  for (const name of ['HIPPO_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'HIPPO_TENANT']) vi.stubEnv(name, '');
  registerWorkspace(home, dirname(shop));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
  const row = { ...createMemory(content), ...fields };
  writeEntry(root, row);
  return row;
}

const texts = (root: string) => loadAllEntries(root, 'default').map((row) => row.content);
const both = () => [texts(home), texts(shop)];

async function hippoForget(flags: Record<string, string | boolean>, hippoRoot = shop) {
  const terminal = { isPerson: () => true, ask: () => Promise.resolve(String(flags.person ?? NAME)) };
  const command = { hippoRoot, tenantId: 'default', args: [], flags };
  return runInProcess(() => forgetPersonCommand(command, terminal));
}

const RULE = `Always ask ${NAME} before deploying the Cedar service`;

it.each([
  ['note', async () => add(shop, `${NAMED} too`)],
  ['decision', () => saveDecision(objectsAt(shop), 30, 'default', { decisionText: RULE })],
])('changes nothing when a %s about the person came in after the list', async (_, save) => {
  add(shop, NAMED);
  const late = () => save().then(() => NAME);
  const command = { hippoRoot: shop, tenantId: 'default', args: [], flags: { person: NAME } };

  const first = await runInProcess(() => forgetPersonCommand(command, { isPerson: () => true, ask: late }));

  expect([first.status, texts(shop).filter((text) => text.includes(NAME)).length]).toEqual([1, 2]);
  expect(first.stdout).toContain('More about this person came in after the list was shown.');
  expect((await hippoForget({ person: NAME })).status).toBe(0);
  expect(texts(shop).join()).not.toContain(NAME);
});

describe('a person deleted while a chat is open', () => {
  const ask = 'Please ask @ before deploying the Cedar service.';
  const long = `Before you deploy ${'the Cedar service and '.repeat(12)}the site, ask @.`;
  const not = `I checked ${'the Cedar service and '.repeat(4)}said not ${'to wait for the site and '.repeat(5)}@.`;
  it.each([
    ['J. Zindle', 'J. Zindle', ask],
    ['Dr. J. Zindle', 'Dr. J. Zindle', ask],
    ['Zindle', 'Zindle', long],
    ['Jane Zindle', 'Zindle, Jane', long],
    ['Jane Zindle', 'Jane Zindle', not],
    ['Jane Zindle', 'Jane Zindle Smith', ask],
    ['Jane Zindle', "Jane Zindle's team", ask],
  ])('after a delete of %s, "%s" stays out when the open chat ends: %s', async (person, as, form) => {
    const w = chatWorld();
    const sentence = form.replace('@', as);
    w.say('user', sentence, -5);
    add(w.root, `${sentence} The orchard gates open at dawn.`);
    expect((await hippoForget({ person, also: 'Jane Zindle Smith' }, w.root)).status).toBe(0);
    expect(w.holding('Zindle')).toEqual([]);
    w.say('user', 'The orchard gates open at dawn.', -1);
    await w.end();
    expect(w.holding('orchard')).toContain('user-message: The orchard gates open at dawn.');
    expect(w.holding('Zindle')).toEqual([]);
  });

  it('keeps out what hippo never held, and saves what is said after the delete', async () => {
    const w = chatWorld();
    w.say('user', `${NAME} moved to the Alder office.`, -5);
    add(w.root, NAMED);
    expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
    w.say('user', `${NAME} is back and leads the orchard team.`, 5);
    await w.end();
    expect(w.holding(NAME)).toEqual([`user-message: ${NAME} is back and leads the orchard team.`]);
  });

  it('keeps a name in the reply handoff of a chat that began after the delete', async () => {
    const w = chatWorld();
    add(w.root, NAMED);
    expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
    w.say('user', `${NAME} is back and leads the orchard team.`, 5);
    w.say('assistant', 'Noted.', 5);
    await w.end('--close', 'notes');
    expect(JSON.stringify(dump(w.root).session_handoffs)).toContain(`${NAME} is back`);
  });

  const states = ['a close', 'a reply', 'a reply save', 'a compaction'];
  it.each(states)('leaves the name out of the state that %s writes', async (event) => {
    const w = chatWorld();
    w.say('user', 'The orchard gates open at dawn.', -6);
    w.say('user', `Please delete all about ${NAME}.`, -5);
    w.say('user', `Then tell me who took over from ${NAME.replace(' ', '\n')}.`, -5);
    w.say('assistant', `Run: hippo forget --person "${NAME}"`, -4);
    add(w.root, NAMED);
    expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
    if (event === 'a compaction') {
      const payload = { session_id: 's1', transcript_path: join(w.home, 'chat.jsonl'), cwd: w.folder };
      await w.hippo(['pre-compact'], { input: JSON.stringify(payload) });
      const facts = Array.from({ length: 12 }, (_, i) => `The orchard row ${i + 1} needs water on day ${i + 1}`);
      const compact_summary = summaryWith([...facts, `${NAME} waters the last row`], `The user deleted ${NAME}.`);
      // With a chat file the hook also starts a detached import, which holds the test folder on Windows.
      await w.hippo(['post-compact'], { input: postCompactPayload('s1', w.folder, compact_summary) });
      expect(w.holding('needs water')).toHaveLength(10);
      const record = JSON.stringify(dump(w.root).compactions);
      expect(facts.filter((fact) => !record.includes(fact))).toEqual([]);
    } else {
      const close = { 'a reply': ['--close', 'turn'], 'a reply save': ['--close', 'notes'] }[event];
      await w.end(...(close ?? []));
      expect(dump(w.root).session_handoffs).toHaveLength(1);
    }
    const all = JSON.stringify(dump(w.root, /^(?!meta$|memories_(fts|trigram)_)/));
    expect(all).toContain('The orchard gates open at dawn.');
    expect(all).not.toContain('Verhaeghe');
  });

  it.each(['Dr. Verhaeghe', 'J. R. Verhaeghe', 'Nadia\n\nVerhaeghe', 'Nadia Verhaeghe'])(
    'leaves %j out of the note and the handoff of an open chat, though a cut goes through the name',
    async (name) => {
      const w = chatWorld();
      w.say('user', 'The orchard gates open at dawn.', -6);
      const timestamp = new Date(Date.now() - 300_000).toISOString();
      const message = { role: 'user', content: 'What is left to do?' };
      // The note of a chat's last reply needs a chat that names its folder.
      const line = { type: 'user', cwd: w.folder, timestamp, message };
      appendFileSync(join(w.home, 'chat.jsonl'), `${JSON.stringify(line)}\n`);
      w.say('assistant', `The gate is green. Ask ${name} before the harvest.`, -4);
      add(w.root, `${name.replace(/\s+/g, ' ')} leads the orchard team`);
      expect((await hippoForget({ person: name.replace(/\s+/g, ' ') }, w.root)).status).toBe(0);
      await w.end();
      const all = JSON.stringify(dump(w.root, /^(?!meta$|memories_(fts|trigram)_)/));
      expect(all).toContain('The orchard gates open at dawn.');
      expect(all).not.toContain('Verhaeghe');
    },
  );

  it('leaves a saved task as it is when each message of the chat names the person', async () => {
    const w = chatWorld();
    await w.hippo(['snapshot', 'save', '--task', 'Plant', '--summary', 'Twelve rows are in', '--next-step', 'Water']);
    w.say('user', `Please delete all about ${NAME}.`, -5);
    w.say('assistant', `Run: hippo forget --person "${NAME}"`, -4);
    add(w.root, NAMED);
    expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
    const payload = { session_id: 's1', transcript_path: join(w.home, 'chat.jsonl'), cwd: w.folder };
    await w.hippo(['pre-compact'], { input: JSON.stringify(payload) });
    expect(JSON.stringify(dump(w.root).task_snapshots)).toContain('Twelve rows are in');
    expect(JSON.stringify(dump(w.root).task_snapshots)).not.toContain('User Messages');
  });

  it('keeps the name out of a captured file, which has no time, and saves what you remember', async () => {
    const w = chatWorld();
    const said = `We decided that ${NAME} leads the orchard team`;
    const file = join(w.home, 'chat.txt');
    writeFileSync(file, `${said}.\n`);
    add(w.root, NAMED);
    expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
    const { stdout } = await w.hippo(['capture', '--file', file]);
    expect(stdout).toMatch(/Captured 0 items \(.* 1 rejected\)/);
    await w.hippo(['remember', said]);
    expect(w.holding(NAME)).toEqual([`cli: ${said}`]);
  });

  it('keeps the first forty words free when the name comes later in the same sentence', async () => {
    const w = chatWorld();
    const start = `The orchard has ${'rows of apple trees and '.repeat(9)}a pond`;
    add(w.root, `${start} behind the house of ${NAME}.`);
    expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
    w.say('user', `${start}.`, -1);
    await w.end();
    expect(w.holding('orchard')).toContain(`user-message: ${start}.`);
  });

  it.each(['rule', 'summary item'])('keeps a deleted %s out when the chat is read again', async (kind) => {
    const w = chatWorld();
    w.say('user', `${RULE}.`, -5);
    await w.end();
    expect(w.rows().some((row) => row.source === 'capture' && row.content.includes(NAME))).toBe(true);
    if (kind === 'rule') w.say('user', `Remember this: ${RULE}. Tell the release team too.`, -3);
    expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
    expect(w.holding(NAME)).toEqual([]);

    if (kind === 'rule') {
      w.say('user', 'Please finish the tests for the orchard service.', -1);
      await w.end();
      expect(w.holding('orchard')).not.toEqual([]);
    } else {
      const items = [`Rule: Check the release first. ${RULE}.`, 'Decision: we store dates as UTC here'];
      const input = postCompactPayload('s2', w.folder, summaryWith(items));
      await w.hippo(['post-compact'], { input });
      expect(w.holding('UTC')).toHaveLength(1);
    }
    expect(w.holding(NAME)).toEqual([]);
  });

  it.each([
    ['last', 'The orchard gates open at dawn.'],
    ['first', `The orchard has ${'rows of apple trees and '.repeat(9)}a pond.`],
  ])('saves the unrelated sentence on its own when it came %s in the message', async (position, other) => {
    const w = chatWorld();
    w.say('user', position === 'first' ? `${other} ${RULE}.` : `${RULE}. ${other}`, -5);
    await w.end();
    expect(w.rows().some((row) => row.content.includes(NAME) && row.content.includes(other))).toBe(true);
    expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
    w.say('user', other, -1);
    await w.end();
    expect(w.holding('orchard')).toContain(`user-message: ${other}`);
    expect(w.holding(NAME)).toEqual([]);
  });
});

it('keeps a rejected decision, its note, graph names and search row cut together on undo', async () => {
  const w = chatWorld();
  const saved = await w.hippo(['decide', NAMED]);
  expect(saved.status).toBe(0);
  const memoryId = parseMemoryId(w.rows()[0]!.id);
  onHandle(w.root, (db) => {
    for (const name of [NAME, `Ask ${NAME}`]) {
      insertEntityRow(db, 'default', { entityType: 'person', name, memoryId });
    }
  });
  expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
  const list = async () => (await w.hippo(['decide', 'list'])).stdout;
  const cut = '[removed] likes the Cedar plan';
  expect(await list()).toContain(cut);
  expect((await w.hippo(['reject', '--value', NAMED, '--reason', 'wrong'])).status).toBe(0);
  const back = await hippoForget({ undo: true }, w.root);
  expect(back.status).toBe(0);
  expect(await list()).toContain(cut);
  expect(w.rows().map((row) => row.content)).toEqual([cut]);
  const names = onHandle(w.root, (db) => db.prepare('SELECT name FROM entities ORDER BY id').all());
  expect(names).toEqual([{ name: '[removed]' }, { name: 'Ask [removed]' }]);
  const search = onHandle(w.root, (db) => db.prepare('SELECT content FROM memories_fts WHERE id = ?').all(memoryId));
  expect(search).toEqual([{ content: cut }]);
  for (const label of [memoryId, '1 decision stays out', '2 graph names stay out']) {
    expect(back.stdout.split(label)).toHaveLength(2);
  }
  const audit = onHandle(w.root, (db) => db.prepare("SELECT metadata_json FROM audit_log WHERE op = 'undo'").get());
  expect(JSON.parse(String(audit?.metadata_json))).toMatchObject({ barred: 4 });
});

it('keeps a later rejection out of the reason shown by rejections', async () => {
  const w = chatWorld();
  const reason = async () => (await w.hippo(['rejections'])).stdout;
  expect((await w.hippo(['reject', '--value', FACT, '--reason', NAMED])).status).toBe(0);
  expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
  expect(await reason()).toContain('[removed] likes the Cedar plan');
  expect((await w.hippo(['reject', '--value', NAMED, '--reason', 'wrong'])).status).toBe(0);
  const back = await hippoForget({ undo: true }, w.root);
  expect(back.status).toBe(0);
  expect(await reason()).toContain('[removed] likes the Cedar plan');
  expect(back.stdout).toContain('1 rejection stays out');
});

async function splitMerge(state: string, rejected: string, kept: string) {
  const w = chatWorld();
  const entry = add(w.root, mergedText(mergedHeader(2), [rejected, kept]), {
    source: 'consolidation',
    confidence: 'observed',
  });
  if (state === 'faded') {
    const move = { entry, strength: 0.01, reason: 'decay' as const, dormantAt: new Date().toISOString() };
    batchWriteAndDeleteInFolder(w.root, [], [], { dormant: [move] });
  }
  const rows = () => (state === 'live' ? w.rows() : loadDormantMemories(w.root, 'default'));
  expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
  const before = rows();
  expect(before.map((row) => row.content)).toEqual([mergedText(mergedHeader(1), [kept])]);
  return { w, entry, rows, before };
}

it.each([
  ['live', NAMED],
  ['faded', 'Anouk-Verhaeghe agrees.'],
  ['live', NAME],
  ['faded', NAME],
])('keeps the surviving %s bullet on undo after rejecting "%s"', async (state, rejected) => {
  const { w, entry, rows, before } = await splitMerge(state, rejected, 'Billing runs on Tuesday.');
  expect((await w.hippo(['reject', '--value', rejected, '--reason', 'wrong'])).status).toBe(0);
  const back = await hippoForget({ undo: true }, w.root);
  expect(back.status).toBe(0);
  expect(rows()).toEqual(before);
  expect(back.stdout).toContain(entry.id);
  expect(back.stdout).not.toContain('Did not come back');
});

it.each(['live', 'faded'])('never restores a %s merge after its replacement was forgotten by id', async (state) => {
  const { w, entry, before } = await splitMerge(state, NAMED, 'The amber windmill turns slowly.');
  const id = before[0]!.id;
  expect(id).not.toBe(entry.id);
  const args = state === 'live' ? ['forget', id] : ['dormant', 'forget', id];
  expect((await w.hippo(args)).status).toBe(0);
  const back = await hippoForget({ undo: true }, w.root);
  expect(back.status).toBe(0);
  expect(
    Object.values(dump(w.root, /./))
      .flat()
      .filter((row) => row.includes('windmill')),
  ).toEqual([]);
  const hits = onHandle(w.root, (db) =>
    db.prepare("SELECT id FROM memories_fts WHERE content LIKE '%windmill%'").all(),
  );
  expect(hits).toEqual([]);
  expect(back.stdout).not.toContain('Did not come back');
  expect(back.stdout).toContain(entry.id);
});

it('names an unreadable backup and finishes the delete when it can be read', async () => {
  add(shop, NAMED);
  const copy = join(shop, 'backups', 'hippo-repair.db');
  mkdirSync(dirname(copy), { recursive: true });
  onHandle(shop, (db) => db.prepare('VACUUM INTO ?').run(copy));
  const saved = readFileSync(copy);
  writeFileSync(copy, 'unreadable backup');
  const first = await hippoForget({ person: NAME });
  expect(first.stdout).toContain('hippo-repair.db could not be read, and can still hold the name');
  expect(first.stdout).not.toContain('0 places left');
  expect(first.status).toBe(1);
  writeFileSync(copy, saved);
  expect((await hippoForget({ person: NAME })).status).toBe(0);
  expect(existsSync(copy)).toBe(false);
});

it('names the barred id without printing the text on undo', async () => {
  const w = chatWorld();
  const id = idIn(await w.hippo(['remember', `${RULE}. Check the release first.`]));
  expect((await hippoForget({ person: NAME }, w.root)).status).toBe(0);
  const again = idIn(await w.hippo(['remember', RULE]));
  expect((await w.hippo(['forget', again])).status).toBe(0);

  const { status, stdout } = await hippoForget({ undo: true }, w.root);
  expect(status).toBe(0);
  expect(stdout).toContain(`Someone forgot or rejected a text after the delete.\n! 1 memory stays out: ${id}`);
  expect(stdout).not.toContain(RULE);
  expect(stdout).not.toContain('Did not come back');
  expect(w.holding(NAME)).toEqual([]);
});

/** Runs `job` while another program holds the write lock of the store. */
async function whileHeld<T>(root: string, job: () => Promise<T>): Promise<T> {
  const other = new DatabaseSync(join(root, 'hippo.db'));
  other.exec('BEGIN IMMEDIATE');
  try {
    return await job();
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
}

describe('a store that another program holds', () => {
  it('a busy project: nothing changed there, "Not finished", and the second run ends the work', async () => {
    add(home, NAMED);
    add(shop, `${NAMED} too`);

    const first = await whileHeld(shop, () => hippoForget({ person: NAME }));

    expect(first.status).toBe(1);
    expect(first.stdout).toContain('! Not finished. Done in 1 of 2 folders.');
    expect(first.stdout).toContain(
      `${dirname(shop)} is busy: nothing is changed there.\n  Run the same command again.`,
    );
    expect(both()).toEqual([[], [`${NAMED} too`]]);
    expect((await hippoForget({ person: NAME })).status).toBe(0);
    expect(both()).toEqual([[], []]);
  });

  it('a busy global store that holds the copy of a fact with no name in it: no project changes; the second run takes the copy too', async () => {
    const note = add(shop, NAMED, { created: SHARED.created });
    add(shop, FACT, { extractedFrom: note.id, created: note.created });
    add(home, FACT, SHARED);

    const first = await whileHeld(home, () => hippoForget({ person: NAME }));

    expect(first.stdout).toContain('the global store is busy: nothing is changed there, and no project is changed.');
    expect(first.status).toBe(1);
    expect(both()).toEqual([[FACT], expect.arrayContaining([NAMED, FACT])]);
    expect((await hippoForget({ person: NAME })).status).toBe(0);
    expect(both()).toEqual([[], []]);
  });

  it('undo when one store is busy: that store is unchanged, the others are back, the same command ends it', async () => {
    add(home, NAMED);
    add(shop, `${NAMED} too`);
    await hippoForget({ person: NAME });

    const first = await whileHeld(home, () => hippoForget({ undo: true }));

    expect(first.status).toBe(1);
    expect(first.stdout).toContain('the global store is busy: nothing is changed there.');
    expect(both()).toEqual([[], [`${NAMED} too`]]);
    expect((await hippoForget({ undo: true })).status).toBe(0);
    expect(both()).toEqual([[NAMED], [`${NAMED} too`]]);
    expect(existsSync(join(home, 'undo'))).toBe(true);
  });
});

describe('the command line', () => {
  const env = () => childEnv({ ...process.env, HOME: home, USERPROFILE: home, HIPPO_SKIP_SCHEDULE: '1' });

  it('a pipe can look but not delete, and not undo', async () => {
    add(home, NAMED);
    await hippoForget({ person: NAME });
    add(shop, NAMED);
    const piped = (...args: string[]) =>
      hippoRun(['forget', ...args], { cwd: dirname(shop), env: env(), input: `${NAME}\n` });

    const [look, back] = [piped('--person', NAME), piped('--undo')];

    expect([look.status, back.status]).toEqual([1, 1]);
    expect(look.stdout).toContain('This name is in 1 place. Nothing is changed.');
    for (const { stdout } of [look, back]) expect(stdout).toContain('This command has no terminal to ask in.');
    expect(both()).toEqual([[], [NAMED]]);
  });

  it('two --person are refused, so no name is dropped', async () => {
    const { status, stderr } = await runInProcess(() =>
      runCli(['node', 'hippo', 'forget', '--person', NAME, '--person', 'Birch Alder']),
    );

    expect([status, stderr]).toEqual([1, expect.stringContaining('takes one --person')]);
  });

  it('names the Git history of a project that shares its store', async () => {
    add(shop, NAMED);
    const git = (...args: string[]) => spawnSync('git', args, { cwd: dirname(shop), env: env() });
    git('init');
    git('add', '--force', '.hippo');

    const { stdout } = await hippoForget({ person: NAME });

    expect(stdout).toContain(`Git history of ${dirname(shop)} (it shares .hippo),`);
  });

  it('reads each --also and each --keep, and gives them all in the command for a person', async () => {
    const [red, blue] = [add(shop, `${NAMED} in red`), add(shop, `${NAMED} in blue`)];
    add(shop, 'A. Vhg called');
    const flags = `--also "A. Vhg" --also user:anouk --keep ${red.id} --keep ${blue.id}`;
    const args = flags.split(/ (?=--)| (?=user|mem|")/).map((word) => word.replaceAll('"', ''));

    const { stdout } = await runInProcess(() => runCli(['node', 'hippo', 'forget', '--person', NAME, ...args]));

    expect(stdout).toContain('This name is in 1 place.');
    expect(stdout).toContain(`  hippo forget --person "${NAME}" ${flags}\n`);
  });

  /** `hippo forget` in a real terminal, with the name typed at the question. */
  const typed = (args: string, extra: NodeJS.ProcessEnv = {}) =>
    spawnSync('script', ['-qec', `'${process.execPath}' '${HIPPO_BIN}' forget ${args}`, '/dev/null'], {
      cwd: dirname(shop),
      env: { ...env(), ...extra },
      input: `${NAME}\n`,
      encoding: 'utf8',
    });

  it.runIf(process.platform === 'linux')('a real terminal made with `script`: type the name, the delete runs', () => {
    add(shop, NAMED);

    const { status, stdout } = typed(`--person '${NAME}'`);

    expect(stdout).toContain('1 note deleted');
    expect(status).toBe(0);
    expect(texts(shop)).toEqual([]);
  });

  it.runIf(process.platform === 'linux')('an agent with a real terminal cannot delete and cannot undo', async () => {
    add(home, NAMED);
    await hippoForget({ person: NAME });
    add(shop, NAMED);
    const agent = { CLAUDE_CODE_SESSION_ID: 'cc_1' };

    const runs = [typed(`--person '${NAME}'`, agent), typed('--undo', agent)];

    expect(runs.map(({ status }) => status)).toEqual([1, 1]);
    for (const { stdout } of runs) expect(stdout).toContain('CLAUDE_CODE_SESSION_ID is set here');
    expect(both()).toEqual([[], [NAMED]]);
  });
});
