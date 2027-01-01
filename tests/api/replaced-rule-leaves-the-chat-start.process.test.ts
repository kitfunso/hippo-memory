// A typed rule that a newer typed rule replaced (`smallModel.sortPairs`) leaves the chat start and the prompt
// block, and stays saved. A stand-in answers the sleep's question; capture types the rules from a transcript.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contextGet, sleepWholeStore } from '../../src/api/index.js';
import { newNotesAfter } from '../../src/api/sleep/new-note-finds.js';
import { Layer, USER_MESSAGE_TAG, USER_RULE_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import type { Llm } from '../../src/base/ports/llm.js';
import { apiCtx, cwdProject } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadAllEntries, writeEntriesTogether, writeEntry } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';

const OFF = { embeddings: { enabled: false }, extraction: { enabled: false }, autoShareOnSleep: false };
const ON = { ...OFF, smallModel: { sortPairs: true } };
const A = 'Always deploy the billing service from the `main` branch';
const B = 'Always deploy the billing service from the `release` branch';
// A rule that no pair names.
const C = 'Always squash the commits before a merge';
const original = process.cwd();
let root: string;
let home: string;

beforeEach(() => {
  const made = makeStore('replaced-rule', { config: ON });
  root = made.root;
  home = makeRoot('replaced-rule-home');
  vi.stubEnv('HIPPO_HOME', home);
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  process.chdir(made.base);
});

afterEach(() => {
  process.chdir(original);
  vi.restoreAllMocks();
});

const hippo = (...args: string[]): Promise<string> => runCliOut(args);
const rows = (): MemoryEntry[] => loadAllEntries(root, 'default');
const rowsOf = (text: string): MemoryEntry[] => rows().filter((r) => r.content === text);
const idOf = (text: string): string => rowsOf(text)[0]!.id;

/** The person says `rule` in a chat at `time`, and the capture of that chat saves it an hour later. */
async function say(rule: string, time: string): Promise<string> {
  vi.stubEnv('HIPPO_FAKE_NOW', `2026-11-20T${time}:00.000Z`);
  const file = join(process.cwd(), `chat-${time.replace(':', '')}.jsonl`);
  const turns = [
    ['user', 'Please add the retry.'],
    ['assistant', 'Added the retry and its test.'],
    ['user', `${rule}.`],
  ].map(([role, content]) =>
    JSON.stringify({ type: role, timestamp: `2026-11-18T${time}:00.000Z`, message: { role, content } }),
  );
  writeFileSync(file, `${turns.join('\n')}\n`);
  return hippo('capture', '--last-session', '--transcript', file);
}

const labelled = (label: string): Llm => ({
  send: async ({ prompt }) => {
    const pairs = prompt.match(/^Note 1: /gm)?.length ?? 0;
    return { ok: true, text: Array.from({ length: pairs }, (_, i) => `${i + 1}: ${label}`).join('\n') };
  },
});

async function sleep(label = 'REPLACED', noShare = true): Promise<void> {
  const ctx = apiCtx(root);
  await sleepWholeStore({ ...ctx, infra: { ...ctx.infra, llm: labelled(label) } }, { noShare });
}

const chatStart = (): Promise<string> => hippo('context', '--pinned-only', '--format', 'additional-context');

async function sayBoth(label?: string): Promise<void> {
  await say(A, '10:00');
  await say(B, '10:05');
  await sleep(label);
}

function expectShown(block: string, shown: readonly string[], hidden: readonly string[] = []): void {
  for (const text of shown) expect(block).toContain(text);
  for (const text of hidden) expect(block).not.toContain(text);
}

/** A row written at `minute` after noon on the day the chats are saved, in the typed rules' project. */
function noteAt(id: string, minute: number, content: string, over: Partial<MemoryEntry> = {}): MemoryEntry {
  const at = new Date(Date.UTC(2026, 10, 20, 12, minute)).toISOString();
  const note = createMemory(content, { layer: Layer.Semantic });
  return { ...note, id, created: at, validFrom: at, originProject: rowsOf(A)[0]!.originProject, ...over };
}

const TYPED: Partial<MemoryEntry> = {
  pinned: true,
  source: 'capture',
  confidence: 'observed',
  tags: [USER_RULE_TAG],
};
const setConfig = (store: string, config: typeof OFF): void =>
  writeFileSync(join(store, 'config.json'), JSON.stringify(config));

async function sorted(older: string, newer: string, store = root): Promise<void> {
  const { noteSortedPairs } = apiCtx(store).store.consolidation;
  const mark = { created: '', id: '', failures: 0 };
  await noteSortedPairs!({ step: 'sortPairs', mark, pairs: [{ older, newer, label: 'REPLACED', at: mark.created }] });
}

describe('a typed rule that a newer typed rule replaced', () => {
  it('leaves the chat start, and hippo conflicts says how to bring it back', async () => {
    await say(A, '10:00');
    await say(B, '10:05');
    expectShown(await chatStart(), [A, B]);
    await sleep();
    expectShown(await chatStart(), [B], [A]);
    const started = JSON.stringify({ session_id: 's2', hook_event_name: 'SessionStart', source: 'startup' });
    expectShown(await runCliOut(['session-rules'], { input: started }), [B], [A]);
    const report = await hippo('conflicts');
    expect(report).toContain('Sorted by a small model (no note was changed)');
    expect(report).toContain('The older rule is not shown at a chat start.');
    expect(report).toContain(`hippo forget ${idOf(B)}`);
  });

  it.each(['BOTH', 'UNKNOWN', 'CLASH', 'SAME', 'MAYBE'])('stays on the answer %s', async (label) => {
    await sayBoth(label);
    expectShown(await chatStart(), [A, B]);
  });

  it('is still recalled, and prints again with the switch off or the newer rule forgotten', async () => {
    await sayBoth();
    expect(await hippo('recall', 'deploy the billing service')).toContain(A);
    setConfig(root, OFF);
    expectShown(await chatStart(), [A, B]);
    setConfig(root, ON);
    await hippo('forget', idOf(B));
    expectShown(await chatStart(), [A]);
  });

  it('does not come back at a prompt or in a search that names its words, as a rule or as the chat message', async () => {
    await sayBoth();
    expectShown(await hippo('context', 'main branch'), [], [A]);
    const message = { kind: 'raw', source: USER_MESSAGE_TAG } as const;
    writeEntry(root, noteAt('mem_message', 1, `${A}.`, { ...message, tags: [USER_MESSAGE_TAG] }));
    const input = JSON.stringify({
      session_id: 's1',
      hook_event_name: 'UserPromptSubmit',
      prompt: 'do we deploy the billing service from the main branch',
    });
    const block = await runCliOut(['context', '--pinned-only', '--format', 'additional-context'], { input });
    expectShown(block, [B], [A]);
  });

  it('leaves with the copy that a sleep put in the home store', async () => {
    setConfig(root, { ...ON, autoShareOnSleep: true });
    await say(A, '10:00');
    await sleep('REPLACED', false);
    expect(loadAllEntries(home, 'default').map((row) => row.content)).toContain(A);
    await say(B, '10:05');
    await sleep('REPLACED', false);
    expectShown(await chatStart(), [B], [A]);
  });

  it('prints again when the person says it again, and a replay of the old chat saves nothing', async () => {
    await say(A, '10:00');
    await sleep();
    await say(B, '10:05');
    await sleep();
    await say(A, '10:00');
    expect(rowsOf(A)).toHaveLength(1);
    await say(A, '10:10');
    await sleep();
    // Sleep deletes no pinned copy, so both rows of the text stay.
    expect(rowsOf(A)).toHaveLength(2);
    expectShown(await chatStart(), [A], [B]);
  });
});

describe('what hides nothing', () => {
  it('a newer pinned note that nobody typed, which also lets no second copy in', async () => {
    await say(C, '09:00');
    await say(A, '10:00');
    // Dated before the second saying of A, so only its not being typed keeps that copy out.
    const early = { pinned: true, validFrom: '2026-11-18T10:05:00.000Z' };
    writeEntry(root, noteAt('mem_agent', 1, B, early));
    await sorted(idOf(A), 'mem_agent');
    expectShown(await chatStart(), [A, B, C]);
    await say(A, '10:10');
    expect(rowsOf(A)).toHaveLength(1);
  });

  it('a newer typed rule over an older pinned note that nobody typed', async () => {
    await say(C, '09:00');
    await say(A, '10:00');
    writeEntry(root, noteAt('mem_agent', 1, B, { pinned: true }));
    await sorted('mem_agent', idOf(A));
    expectShown(await chatStart(), [A, B, C]);
  });

  it('a newer typed rule that the chat start does not load', async () => {
    await say(C, '09:00');
    await say(A, '10:00');
    writeEntry(root, noteAt('mem_away', 1, B, { ...TYPED, originProject: 'elsewhere' }));
    await sorted(idOf(A), 'mem_away');
    expectShown(await chatStart(), [A, C], [B]);
  });

  it('the switch off, which reads no pair', async () => {
    await sayBoth();
    const reads = async (): Promise<number> => {
      const ctx = apiCtx(root);
      const read = vi.spyOn(ctx.store.consolidation, 'replacedRules');
      await contextGet(ctx, { pinnedOnly: true, currentProject: cwdProject() });
      return read.mock.calls.length;
    };
    expect(await reads()).toBe(1);
    setConfig(root, OFF);
    expect(await reads()).toBe(0);
  });

  it('a pair in a store whose own switch is off', async () => {
    await say(A, '10:00');
    const [french, german] = ['French', 'German'].map((l) => `Always write the release notes in ${l}`);
    const typed = { ...TYPED, originProject: '' };
    writeEntry(home, noteAt('mem_french', 1, french!, typed));
    writeEntry(home, noteAt('mem_german', 2, german!, typed));
    await sorted('mem_french', 'mem_german', home);
    setConfig(home, OFF);
    expectShown(await chatStart(), [french!, german!]);
    setConfig(home, ON);
    setConfig(root, OFF);
    expectShown(await chatStart(), [german!], [french!]);
  });

  it('a copy in the home store whose rule holds for every project', async () => {
    await sayBoth();
    writeEntry(home, noteAt('g_all', 1, A, { ...TYPED, source: 'promoted:elsewhere', originProject: '' }));
    expectShown(await chatStart(), [A, B]);
  });

  it('a pair read that fails, which costs no chat start', async () => {
    await sayBoth();
    const ctx = apiCtx(root);
    vi.spyOn(ctx.store.consolidation, 'replacedRules').mockRejectedValue(new Error('the store is busy'));
    const { entries } = await contextGet(ctx, { pinnedOnly: true, currentProject: cwdProject() });
    expect(entries.map(({ entry }) => entry.content).sort()).toEqual([A, B]);
  });
});

describe('a typed rule reaches the question', () => {
  it('past the newest 20 notes, and before three notes that match its words better', async () => {
    await say(A, '10:00');
    for (const n of [1, 2, 3]) writeEntry(root, noteAt(`mem_like${n}`, n, `${B} since week ${n}`));
    await say(B, '12:10');
    for (let n = 0; n < 20; n++) writeEntry(root, noteAt(`mem_other${n}`, 30 + n, `Zebra ${n} eats at dawn`));
    await sleep();
    const { pairs } = await apiCtx(root).store.consolidation.sortedPairs!({ limit: 100 });
    expect(pairs.map((p) => `${p.older} > ${p.newer}`)).toContain(`${idOf(A)} > ${idOf(B)}`);
  });

  it('also when it gives the agent a standing order', async () => {
    const [npm, pnpm] = ['npm', 'pnpm'].map((tool) => `From now on, Claude should always use ${tool} here`);
    await say(npm!, '10:00');
    await say(pnpm!, '10:05');
    await sleep();
    expectShown(await chatStart(), [pnpm!], [npm!]);
  });

  it('out of a long backlog, and no taken note falls behind the mark', async () => {
    await say(A, '10:00');
    const others = Array.from({ length: 201 }, (_, n) => noteAt(`mem_b${n}`, n + 1, `Zebra ${n} eats at dawn`));
    writeEntriesTogether(root, others);
    const backlog = await newNotesAfter(apiCtx(root), { created: '2026-01-01T00:00:00.000Z', id: '' });
    expect(backlog.notes.map((note) => note.content)).toContain(A);
    expect([backlog.notes.length, backlog.skipped]).toEqual([61, 141]);
    const first = await newNotesAfter(apiCtx(root), null);
    expect([first.notes.length, first.after]).toEqual([21, { created: '', id: '' }]);
  });
});
