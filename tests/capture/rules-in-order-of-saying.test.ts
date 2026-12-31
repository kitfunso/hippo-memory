import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { userRulesGet } from '../../src/api/index.js';
import { runCli } from '../../src/cli.js';
import { USER_RULE_TAG, type MemoryEntry } from '../../src/base/memory/entry.js';
import { newestWithin } from '../../src/domain/context/select-policy.js';
import { cwdProject } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, writeEntry } = sessionPerTest();

const RULE = 'Use `yarn` instead of `npm`';
const END = 'From now on use `pnpm`, `yarn` is no longer used';
const SAVED = new Date(2026, 10, 20, 12).toISOString();
const original = process.cwd();
let store: string;

beforeEach(() => {
  const { base, root } = makeStore('rule-order');
  store = root;
  vi.stubEnv('HIPPO_HOME', makeRoot('rule-order-home'));
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  vi.stubEnv('HIPPO_FAKE_NOW', SAVED);
  process.chdir(base);
});

afterEach(() => {
  process.chdir(original);
});

async function hippo(...args: string[]): Promise<string> {
  const result = await runInProcess(() => runCli(['node', 'hippo', ...args]));
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
}

function chat(rule: string, time?: string, day = '2026-11-18'): string {
  const file = rule === RULE ? 'a.jsonl' : rule === END ? 'b.jsonl' : 'c.jsonl';
  const path = join(process.cwd(), `${day}-${file}`);
  const lines = [
    ['user', 'Please add the retry.', '09:58'],
    ['assistant', 'Added the retry and its test.', '09:59'],
    ['user', `${rule}.`, time],
  ].map(([role, content, at]) => {
    const timestamp = time === undefined ? undefined : `${day}T${at}:00.000Z`;
    return JSON.stringify({ type: role, timestamp, message: { role, content } });
  });
  writeFileSync(path, `${lines.join('\n')}\n`);
  return path;
}

const capture = (path: string) => hippo('capture', '--last-session', '--transcript', path);
const rows = () => loadAllEntries(store, 'default');
const rules = () => rows().filter((row) => row.source === 'capture' && row.tags.includes(USER_RULE_TAG));

function liveRule(content: string): MemoryEntry {
  const live = rules().filter((row) => row.content === content && row.pinned && row.supersededBy === null);
  expect(live, `live pinned rule: ${content}`).toHaveLength(1);
  expect(live[0]!.confidence).toBe('observed');
  return live[0]!;
}

it.each([false, true])('a rule saved after its correction stays retired on replay (file copy %s)', async (file) => {
  if (file) {
    writeFileSync('notes.md', `- ${RULE}\n`);
    await hippo('import', '--markdown', 'notes.md');
    expect(rows()).toMatchObject([{ source: 'import:markdown', content: RULE }]);
  }
  const a = chat(RULE, '10:00');
  await capture(chat(END, '10:03'));
  const end = liveRule(END);
  expect(await capture(a)).toContain('Captured 1 items');
  expect(liveRule(END).id).toBe(end.id);
  const saved = rules();
  expect(saved.filter((row) => row.content === RULE)).toMatchObject([{ supersededBy: end.id }]);
  await capture(a);
  expect(rules()).toEqual(saved);
});

it('an earlier correction leaves the later rule live on capture and replay', async () => {
  const b = chat(END, '10:02');
  await capture(chat(RULE, '10:05'));
  const rule = liveRule(RULE);
  vi.stubEnv('HIPPO_FAKE_NOW', new Date(2026, 10, 20, 13).toISOString());
  await capture(b);
  liveRule(END);
  expect(liveRule(RULE).id).toBe(rule.id);
  const read = await userRulesGet(apiCtx(store), { currentProject: cwdProject() });
  expect(read.map((row) => row.content)).toEqual([END, RULE]);
  expect(newestWithin(read, 1, () => 1).map((row) => row.content)).toEqual([RULE]);
  const saved = rules();
  await capture(b);
  expect(rules()).toEqual(saved);
});

it.each([
  [RULE, END],
  [END, RULE],
])('a rule said again before hippo saved its correction is kept (%s first)', async (...order) => {
  for (const said of order) await capture(chat(said, said === RULE ? '10:00' : '10:02'));
  expect(rules().filter((row) => row.content === RULE && row.supersededBy === null)).toEqual([]);
  await capture(chat(RULE, '10:05'));
  liveRule(END);
  liveRule(RULE);
});

it.each(['forget', 'reject'])('saves a rule stated again after %s removes its correction', async (verb) => {
  await capture(chat(RULE, '10:00'));
  const first = liveRule(RULE);
  await capture(chat(END, '10:03'));
  const correction = liveRule(END);
  expect(rules().find((row) => row.id === first.id)?.supersededBy).toBe(correction.id);
  await hippo(verb, correction.id, ...(verb === 'reject' ? ['--reason', 'wrong'] : []));
  expect(rows().some((row) => row.id === correction.id)).toBe(false);

  vi.stubEnv('HIPPO_FAKE_NOW', '2026-11-21T12:00:00.000Z');
  await capture(chat(RULE, '10:05', '2026-11-21'));
  expect(liveRule(RULE).id).not.toBe(first.id);
});

it('a correction still ends an older rule after a newer rule replaced it', async () => {
  const bun = 'From now on use `bun`, `pnpm` is no longer used';
  await capture(chat(bun, '10:05'));
  await capture(chat(END, '10:03'));
  await capture(chat(RULE, '10:00'));
  const [newest, middle, oldest] = [bun, END, RULE].map((said) => rules().find((row) => row.content === said));
  expect(liveRule(bun).id).toBe(newest?.id);
  expect(middle?.supersededBy).toBe(newest?.id);
  expect(oldest?.supersededBy).toBe(middle?.id);
});

it('a late rule ends with the first correction after it', async () => {
  const jest = 'From now on use `vitest`, `jest` is no longer used';
  await capture(chat(END, '10:05'));
  await capture(chat(jest, '10:03'));
  await capture(chat('Always install with `yarn` and test with `jest`', '10:00'));
  const late = rules().find((row) => row.content.startsWith('Always install'));
  expect(late?.supersededBy).toBe(liveRule(jest).id);
});

it.each<[string, string | undefined]>([
  [RULE, undefined],
  [END, undefined],
  [RULE, '10:02'],
  [END, '10:00'],
])('keeps the old behaviour without timestamps on the first chat (%s, second time %s)', async (first, time) => {
  await capture(chat(first));
  liveRule(first);
  await capture(chat(first === RULE ? END : RULE, time));
  const end = liveRule(END);
  if (first === END) liveRule(RULE);
  else expect(rules().filter((row) => row.content === RULE)).toMatchObject([{ supersededBy: end.id }]);
});

it('an ended rule does not come back from a resumed chat beside an import of an older release', async () => {
  writeEntry(store, createMemory(RULE, { source: 'import:markdown', tags: ['imported'], confidence: 'observed' }));
  await capture(chat(END));
  liveRule(END);
  await capture(chat(RULE, '10:00'));
  expect(rules().map((row) => row.content)).toEqual([END]);
});

it('prints the day the rule was saved even when it took effect earlier', async () => {
  await capture(chat(RULE, '10:00'));
  expect(liveRule(RULE)).toMatchObject({ created: SAVED, validFrom: '2026-11-18T10:00:00.000Z' });
  expect(await hippo('recall', 'yarn')).toContain(`${RULE} (saved 20 Nov 2026)`);
});
