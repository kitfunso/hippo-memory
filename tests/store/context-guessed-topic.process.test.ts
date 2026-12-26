// A context call with no words from its caller guesses the topic from git, and still shows the pinned rules.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { adminActor, contextGet, type ContextOptions } from '../../src/api/index.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { loadConfig } from '../../src/host/config-file.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { commit, initGitRepo } from '../_helpers/churn-git-repo.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { writeEntriesTogether } from '../_helpers/root-forms.js';
import { runCliOut } from '../_helpers/run-cli-as.js';

const PROJECT = 'proj';
const TOPIC = 'billing invoice';
const RULE = 'Always run the smoke check before a push';
const MATCH = 'the billing invoice rounds half up';

let local = '';
let global = '';

const row = (content: string, extra: Partial<MemoryEntry> = {}): MemoryEntry => ({
  ...createMemory(content),
  originProject: PROJECT,
  ...extra,
});
const pin = (content: string, extra: Partial<MemoryEntry> = {}) => row(content, { pinned: true, ...extra });

async function shown(opts: Partial<ContextOptions> = {}): Promise<string[]> {
  const ctx = { ...apiCtx(local, 'default', adminActor('test')), config: loadConfig(local) };
  const asked = { q: TOPIC, guessedTopic: true, currentProject: PROJECT, ...opts } as const;
  return (await contextGet(ctx, asked)).entries.map((e) => e.entry.content);
}

beforeEach(() => {
  local = makeRoot('ctx-guess-local');
  global = makeRoot('ctx-guess-global');
  vi.stubEnv('HIPPO_HOME', global);
});

describe('contextGet with a topic guessed from git', () => {
  it('shows the pins of both stores first, then the matches', async () => {
    writeEntriesTogether(local, [pin(RULE), row(MATCH), row('kiwi pelican note')]);
    writeEntriesTogether(global, [pin('Never print a key', { originProject: '' })]);

    const all = await shown();
    expect(new Set(all.slice(0, 2))).toEqual(new Set([RULE, 'Never print a key']));
    expect(all.slice(2)).toEqual([MATCH]);
  });

  it('shows the pins when no memory matches, and nothing when there is no pin either', async () => {
    writeEntriesTogether(local, [row('kiwi pelican note')]);
    expect(await shown()).toEqual([]);

    writeEntriesTogether(local, [pin(RULE)]);
    expect(await shown()).toEqual([RULE]);
  });

  it('leaves words the caller typed a pure search', async () => {
    writeEntriesTogether(local, [pin(RULE), row(MATCH)]);
    expect(await shown({ guessedTopic: undefined })).toEqual([MATCH]);
  });

  it('shows a pin that matches once, also when the other store holds a copy', async () => {
    const rule = `${RULE} of a billing invoice`;
    writeEntriesTogether(local, [pin(rule), row(MATCH)]);
    writeEntriesTogether(global, [row(rule)]);
    expect(await shown()).toEqual([rule, MATCH]);
  });

  it('keeps room for a match when the pins alone would fill the budget', async () => {
    const pins = Array.from({ length: 40 }, (_, i) => pin(`Rule ${i} ${'keeps the build green '.repeat(4)}`));
    writeEntriesTogether(local, [...pins, row(MATCH)]);
    const all = await shown({ budget: 200 });
    expect(all.length).toBeGreaterThan(1);
    expect(all.at(-1)).toBe(MATCH);
  });
});

it('context --auto shows a pinned rule while a file is changed', async () => {
  const { base } = makeStore('ctx-guess-cli');
  const opts = { cwd: base, env: { ...process.env, HIPPO_HOME: global } };
  const changed = path.join(base, 'invoice.txt');
  initGitRepo(base);
  fs.writeFileSync(changed, 'one\n');
  commit(base, '2026-01-01T00:00:00Z');
  await runCliOut(['remember', RULE, '--pin'], opts);
  await runCliOut(['remember', MATCH], opts);
  fs.writeFileSync(changed, 'one\ntwo\n');

  const auto = JSON.parse(await runCliOut(['context', '--auto', '--format', 'json'], opts));
  // A git read that ran out of time guesses nothing, and that list holds the pin either way.
  expect(auto.query).toBe('invoice');
  expect(JSON.stringify(auto.memories)).toContain(RULE);
  expect(JSON.stringify(auto.memories)).toContain(MATCH);

  const typed = JSON.parse(await runCliOut(['context', 'invoice', '--format', 'json'], opts));
  expect(JSON.stringify(typed.memories)).not.toContain(RULE);
});
