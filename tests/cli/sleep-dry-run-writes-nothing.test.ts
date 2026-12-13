import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { closeWorld, note, openWorld, projectNotes, type World } from '../_helpers/agent-memories-world.js';
import { initTestStore } from '../_helpers/store-template.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { arr, forAll, pick } from '../_helpers/property.js';

const worlds: World[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) closeWorld(w);
});

const ids = (root: string) =>
  loadAllEntries(root, 'default')
    .map((e) => e.id)
    .sort();

describe('hippo sleep --dry-run', () => {
  it('a dry run of the project or the global store learns no agent note and writes no memory', async () => {
    const lessons = [
      'Run the schema check before this service deploys.',
      'The staging database moved to the eu-central region.',
      'Rotate the CI deploy key every ninety days.',
      'Never force-push the release branch.',
    ];
    await forAll(0x9191, 2, arr(pick(lessons), 1, 3), async (bodies) => {
      const w = openWorld();
      worlds.push(w);
      initTestStore(w.global);
      const env = {
        ...process.env,
        HIPPO_HOME: w.global,
        HIPPO_TENANT: 'default',
        HOME: w.home,
        USERPROFILE: w.home,
        APPDATA: join(w.home, 'AppData', 'Roaming'),
        HIPPO_SKIP_AUTO_INTEGRATIONS: '1',
      };
      const seen = [];
      const expected = [];
      for (const target of ['project', 'global'] as const) {
        const notes = projectNotes(w, target === 'global' ? w.home : w.project);
        bodies.forEach((body, i) => note(notes, `lesson_${i}.md`, body));
        const before = { project: ids(w.local), global: ids(w.global) };
        const flags = target === 'global' ? ['--dry-run', '--global'] : ['--dry-run'];
        const run = await runCliAs(['sleep', ...flags], { cwd: w.project, env });
        seen.push({ target, status: run.status, project: ids(w.local), global: ids(w.global) });
        expected.push({ target, status: 0, ...before });
      }
      expect(seen).toEqual(expected);
    });
  });
});
