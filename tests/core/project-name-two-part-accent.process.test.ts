// A folder or repository name with an accent has two spellings in Unicode that look the same, and a Mac and a Linux
// computer can give one project one of each. Both name one project.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { admitOriginWrite, admitProjectWrite } from '../../src/api/project-write-gate.js';
import type { ProjectWriteCall } from '../../src/api/types.js';
import { parseLines, parseNotes } from '../../src/domain/rule-page/page.js';
import { classifyOriginProject, projectNames } from '../../src/base/scope/project-identity.js';
import { arr, both, forAll, map, pick } from '../_helpers/property.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { AFTER_ANCHOR, ANCHOR, BEFORE_ANCHOR, commit, initGitRepo } from '../_helpers/churn-git-repo.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { initTestStore } from '../_helpers/store-template.js';

const { writeEntry } = sessionPerTest();
const FORMS = ['NFC', 'NFD'] as const;
const letters = pick([
  'm\u00fcller',
  'muller',
  'vi\u1ec7t',
  '\u0451\u043b\u043a\u0430',
  '\u304c',
  '\ud55c',
  'cedar',
  '\u00b2',
  '2',
]);
const name = map(
  both(arr(letters, 1, 3), pick(['app', 'git/birch/app'])),
  ([parts, end]) => `${parts.join('-')}-${end}`,
);

describe('a project named with an accent', () => {
  it('is one project in both spellings, and a name that Unicode calls different is another one', async () => {
    await forAll(20261228, 400, both(both(name, name), both(pick(FORMS), pick(FORMS))), ([[mine, theirs], [a, b]]) => {
      const reader = { name: mine.normalize(a), legacyName: mine.normalize(a) };
      expect(classifyOriginProject(mine.normalize(b), reader)).toBe('project');
      const same = mine.normalize() === theirs.normalize();
      expect(classifyOriginProject(theirs.normalize(b), reader)).toBe(same ? 'project' : 'cross-project');
    });
  });

  it('keeps one name when no letter has an accent, and lists its own spelling first', () => {
    expect(projectNames({ name: 'cedar', legacyName: 'cedar' })).toEqual(['cedar']);
    const typed = 'mu\u0308ller';
    expect(projectNames({ name: typed, legacyName: typed })).toEqual([typed, 'm\u00fcller']);
  });

  it.each([
    ['one-part', 'NFC', 'NFD'],
    ['two-part', 'NFD', 'NFC'],
  ] as const)('finds in recall a shared note saved under the %s name', async (_name, saved, read) => {
    const { base } = makeStore('accent-project', { config: { embeddings: { enabled: false } } });
    const project = 'm\u00fcller-app';
    writeFileSync(join(base, '.hippo-project.json'), JSON.stringify({ id: project.normalize(read) }));
    const global = join(base, 'global-store');
    initTestStore(global);
    vi.stubEnv('HIPPO_HOME', global);
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    writeEntry(global, { ...createMemory('the cedar gate opens at nine'), originProject: project.normalize(saved) });
    const { stdout } = await runCliAs(['recall', 'cedar gate'], { cwd: base, env: { ...process.env } });
    expect(stdout).toContain('the cedar gate opens at nine');
  });

  it.each([
    ['before', true],
    ['after', false],
  ])(
    'keeps the notes shared under the folder name when hippo init runs %s the project file is made',
    async (_order, initFirst) => {
      const base = makeRoot('accent-folder', { init: false });
      const folder = join(base, 'm\u00fcller-app'.normalize('NFD'));
      mkdirSync(folder);
      const global = join(base, 'global-store');
      initTestStore(global);
      vi.stubEnv('HIPPO_HOME', global);
      vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
      const hippo = async (...args: string[]): Promise<string> => {
        const ran = await runCliAs(args, { cwd: folder, env: { ...process.env } });
        expect(ran.status, ran.stderr).toBe(0);
        return ran.stdout;
      };
      if (initFirst) await hippo('init');
      writeFileSync(join(folder, '.hippo-project.json'), JSON.stringify({ id: 'm\u00fcller-app' }));
      if (!initFirst) await hippo('init');
      writeEntry(global, {
        ...createMemory('the cedar gate opens at nine'),
        source: 'shared:mem_alder',
        originProject: 'm\u00fcller-app'.normalize('NFD'),
      });
      expect(await hippo('recall', 'cedar gate')).toContain('the cedar gate opens at nine');
      expect(await hippo('doctor', '--json')).not.toContain('folder-name');
    },
  );

  it.each([
    ['one-part', 'NFC', 'NFD'],
    ['two-part', 'NFD', 'NFC'],
  ] as const)(
    'is refused in the %s spelling when the write gate refuses the other one',
    async (_name, asked, bound) => {
      const [name, refused] = ['m\u00fcller-app'.normalize(asked), 'm\u00fcller-app'.normalize(bound)];
      const ctx = {
        tenantId: 'default',
        actor: { subject: 'api_key:k1', role: 'member' as const },
        projectWriteGate: ({ project, aliases }: ProjectWriteCall) =>
          [project, ...aliases].includes(refused) ? 'not your project' : null,
      };
      await expect(admitProjectWrite(ctx, { name })).rejects.toThrow('not your project');
      await expect(admitProjectWrite(ctx, { name: 'cedar', aliases: [name] })).rejects.toThrow('not your project');
      await expect(admitOriginWrite(ctx, name)).rejects.toThrow('not your project');
      expect(await admitProjectWrite(ctx, { name: 'cedar' })).toBeNull();
    },
  );

  it('keeps a rule that both spellings state in that project, and off the page of another one', () => {
    const said = 'always keep the caf\u00e9 rack in Birch';
    const [mac, linux] = ['m\u00fcller-app'.normalize('NFD'), 'm\u00fcller-app'];
    const part = [mac, linux].map((project, i) => ({
      at: `2026-12-0${i + 1}T10:00:00.000Z`,
      session: `s${i}`,
      project,
      text: said.normalize(FORMS[i]),
    }));
    const answer = JSON.stringify([{ rule: 'Keep it in Birch.', applies: 'always', quote: said }]);
    const notes = parseNotes(answer, part, 1)!;
    expect(notes.map((note) => note.project)).toEqual([mac]);
    for (const project of [mac, linux]) {
      const lines = parseLines(JSON.stringify([{ rule: 'Keep it in Birch.', from: [1], project }]), notes, []);
      expect(lines!.map((line) => line.project)).toEqual([mac]);
    }
    const other = parseNotes(answer, [part[0], { ...part[1], project: 'cedar' }], 1)!;
    expect(other[0].project).toBeNull();
  });

  it('tags the notes of a changed file under both spellings', async () => {
    const base = makeRoot('accent-churn', { init: false });
    const folder = join(base, 'm\u00fcller-app');
    mkdirSync(folder);
    initGitRepo(folder);
    writeFileSync(join(folder, 'gate.ts'), 'one');
    commit(folder, BEFORE_ANCHOR);
    const env = { ...process.env, HIPPO_HOME: join(base, 'global'), HIPPO_SKIP_AUTO_INTEGRATIONS: '1' };
    await runCliAs(['init', '--no-hooks', '--no-schedule', '--no-learn'], { cwd: folder, env });
    for (const form of FORMS) {
      writeEntry(join(folder, '.hippo'), {
        ...createMemory(`see gate.ts for the cedar gate, ${form}`),
        created: ANCHOR,
        originProject: 'm\u00fcller-app'.normalize(form),
      });
    }
    writeFileSync(join(folder, 'gate.ts'), 'two');
    commit(folder, AFTER_ANCHOR);
    const { stdout } = await runCliAs(['invalidate', '--churn'], { cwd: folder, env });
    expect(stdout).toContain('Tagged 2 memories');
  });
});
