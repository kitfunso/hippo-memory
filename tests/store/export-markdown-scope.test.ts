/** `hippo export --format markdown` and the imports that read it back: each note keeps its scope. */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCli } from '../../src/cli.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { makeRoot } from '../_helpers/make-root.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';

const savedCwd = process.cwd();
let cwd: string;
beforeEach(() => {
  cwd = makeRoot('export-scope', { init: false });
  mkdirSync(join(cwd, 'global-hippo'));
  initTestStore(join(cwd, '.hippo'));
  vi.stubEnv('HIPPO_HOME', join(cwd, 'global-hippo'));
  vi.stubEnv('HIPPO_TENANT', 'default');
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  process.chdir(cwd);
});
afterEach(() => {
  process.chdir(savedCwd);
});

async function hippo(...args: string[]): Promise<string> {
  try {
    const r = await runInProcess(() => runCli(['node', 'hippo', ...args]));
    expect(r.status || Number(process.exitCode ?? 0), r.stderr).toBe(0);
    return r.stdout + r.stderr;
  } finally {
    process.exitCode = undefined;
  }
}

const NOTES = [
  ['the salary review of the made-up team is on Friday', 'slack:private:C123'],
  ['the made-up team keeps its rota in the shared sheet', 'team:private:rota'],
  ['the public channel of the made-up team posts on Monday', 'slack:public:C9'],
  ['a scope with a bar and a quote stays as it was written', 'odd | "scope" \\ here'],
  ['the build of project alpha needs node twenty two', null],
] as const;

function saved(content: string, scope: string | null): void {
  writeEntry(join(cwd, '.hippo'), { ...createMemory(content, {}), scope });
}

async function exported(file = 'all.md'): Promise<string> {
  const path = join(cwd, file);
  await hippo('export', path, '--format', 'markdown');
  return path;
}

/** Makes an empty store in a folder of its own and moves there. */
function emptyStore(name: string): string {
  const folder = join(cwd, name);
  mkdirSync(folder);
  initTestStore(join(folder, '.hippo'));
  process.chdir(folder);
  return join(folder, '.hippo');
}

const scopes = (root: string): [string, string | null][] =>
  loadAllEntries(root, 'default')
    .map((e): [string, string | null] => [e.content, e.scope ?? null])
    .sort();
const ALL = NOTES.map(([content, scope]): [string, string | null] => [content, scope]).sort();

describe('the scope of a note through a Markdown export and import', () => {
  it.each([
    ['--markdown', 'all.md', ['--markdown']],
    ['a bare file name', 'all.md', []],
    ['--file on a file with no .md ending', 'all.txt', ['--file']],
    ['--claude', 'all.md', ['--claude']],
    ['--cursor', 'all.md', ['--cursor']],
    ['--chatgpt', 'all.md', ['--chatgpt']],
  ])('comes back with %s, and no field line becomes a note', async (_, file, flags) => {
    for (const [content, scope] of NOTES) saved(content, scope);
    const path = await exported(file);
    const next = emptyStore('next');

    await hippo('import', ...flags, path);

    // The .md file imports lead each note with its heading, here the id.
    const got = scopes(next).map(([content, scope]) => [content.replace(/^mem_\w+: /, ''), scope]);
    expect(got.filter(([content]) => !content?.startsWith('### ')).sort()).toEqual(ALL);
  });

  it('comes back on each part of a note of several paragraphs', async () => {
    saved('the first paragraph of a private note\n\n---\n\nthe second paragraph of it', 'slack:private:C123');
    const path = await exported();
    const next = emptyStore('next');

    await hippo('import', '--markdown', path);

    expect(scopes(next)).toEqual([
      ['the first paragraph of a private note', 'slack:private:C123'],
      ['the second paragraph of it', 'slack:private:C123'],
    ]);
  });

  it('stays when a line that was replaced in the target store is cut from the note', async () => {
    saved('- the vault of the made-up team is in Leeds\n\n  the vault key changes each quarter', 'slack:private:C123');
    const path = await exported();
    const next = emptyStore('next');
    writeEntry(next, createMemory('the vault key changes each quarter', {}));
    const [old] = loadAllEntries(next, 'default');
    await hippo('supersede', old.id, 'the vault key changes each month');

    await hippo('import', '--markdown', path);

    expect(scopes(next)).toContainEqual(['the vault of the made-up team is in Leeds', 'slack:private:C123']);
  });

  it('is not guessed for a file of an older hippo, which says how many notes lack it', async () => {
    const line = (id: string) =>
      `_id: ${id} | created: 2026-01-02T03:04:05.000Z | tags: build | confidence: verified | half_life: 7d | strength: 1.00_`;
    writeFileSync(
      join(cwd, 'old.md'),
      `### mem_1\n\nthe build of alpha needs node\n\n${line('mem_1')}\n\n---\n\n### mem_2\n\nthe rota is in the sheet\n\n${line('mem_2')}`,
    );
    const next = emptyStore('next');

    const out = await hippo('import', '--markdown', join(cwd, 'old.md'));

    expect(out).toContain('2 notes came without a scope');
    // The same four rows as before the mark: the two notes and their two field lines.
    expect(scopes(next).map(([, scope]) => scope)).toEqual([null, null, null, null]);
  });

  it.each([
    ['a word with no quotes', 'scope: private'],
    ['a quote that is not closed', 'scope: "slack:private:C123'],
    ['a bad escape', 'scope: "slack\\qprivate"'],
    ['an empty text', 'scope: ""'],
    ['a scope of one person on a server', 'scope: "personal:private:bob"'],
    ['a scope of a note in review', 'scope: "quarantine:private:x"'],
    ['a misspelt field name', 'scop: "slack:private:C123"'],
  ])('leaves a note out when a hand made its mark %s', async (_, mark) => {
    saved(NOTES[0][0], NOTES[0][1]);
    saved(NOTES[4][0], NOTES[4][1]);
    const path = await exported();
    const text = readFileSync(path, 'utf8');
    const changed = text.replace('scope: "slack:private:C123"', () => mark);
    expect(changed).not.toBe(text);
    writeFileSync(path, changed);
    const next = emptyStore('next');

    const out = await hippo('import', '--markdown', path);

    expect(out).toContain('left out 1 note whose scope mark');
    expect(scopes(next)).toEqual([[NOTES[4][0], null]]);
  });
});
