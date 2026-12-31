// `hippo forget` over a home store and two projects, with a made-up person at the terminal.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { forgetPersonCommand, type PersonTerminal } from '../../src/surface/cli/forget-person.js';
import { createMemory } from './default-half-life-memory.js';
import { makeRoot, makeStore } from './make-root.js';
import { loadAllEntries, writeEntry } from './root-forms.js';
import { runInProcess } from './run-in-process.js';

export const NAME = 'Anouk Verhaeghe';
export const NAMED = `${NAME} likes the Cedar plan`;
export type Flags = Record<string, string | boolean | string[]>;

/** Makes the three stores anew for each test of the file, and gives them with the command. */
export function personWorld() {
  // Each call closes its own handle so Windows lets the test move the store between commands.
  const world = { home: '', shop: '', desk: '' };

  beforeEach(() => {
    world.home = realpathSync.native(makeRoot('person-home'));
    world.shop = realpathSync.native(makeStore('person-shop').root);
    world.desk = realpathSync.native(makeStore('person-desk').root);
    vi.stubEnv('HIPPO_HOME', world.home);
    for (const name of ['HIPPO_SESSION_ID', 'CLAUDE_CODE_SESSION_ID', 'HIPPO_TENANT']) vi.stubEnv(name, '');
    for (const root of [world.shop, world.desk]) registerWorkspace(world.home, dirname(root));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function add(root: string, content: string, fields: Partial<MemoryEntry> = {}): MemoryEntry {
    const row = { ...createMemory(content), ...fields };
    writeEntry(root, row);
    return row;
  }

  const texts = (root: string): string[] =>
    loadAllEntries(root, 'default')
      .map((row) => row.content)
      .sort();
  const allTexts = () => Object.values(world).map(texts);

  /** Runs the command with a person at the terminal who types `answer`; an agent has none. */
  async function hippoForget(flags: Flags, answer: string | null = NAME, args: string[] = []) {
    const asked: string[] = [];
    const terminal: PersonTerminal = {
      isPerson: () => answer !== null,
      ask: (question) => {
        asked.push(question);
        return Promise.resolve(answer ?? '');
      },
    };
    const command = { hippoRoot: world.shop, tenantId: 'default', args, flags };
    const { status, stdout, stderr } = await runInProcess(() => forgetPersonCommand(command, terminal));
    return { status, stdout, stderr, asked };
  }

  const forget = (flags: Flags = {}, answer?: string | null) => hippoForget({ person: NAME, ...flags }, answer);
  const undo = (answer?: string | null) => hippoForget({ undo: true }, answer);
  const undoFiles = (): string[] =>
    existsSync(join(world.home, 'undo'))
      ? readdirSync(join(world.home, 'undo'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json'))
      : [];

  return { world, writeEntry, add, texts, allTexts, hippoForget, forget, undo, undoFiles };
}
