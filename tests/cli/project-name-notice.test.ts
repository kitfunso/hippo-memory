// A folder whose project file and origin remote name two projects gets one line, the first time a note is saved there.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { initTestStore } from '../_helpers/store-template.js';

let tmp: string;

beforeEach(() => {
  tmp = makeRoot('project-name-notice', { init: false });
  const global = join(tmp, 'global');
  mkdirSync(global, { recursive: true });
  initTestStore(global);
  vi.stubEnv('HIPPO_HOME', global);
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
});

function checkout(name: string, remote: string, id: string | null): string {
  const folder = join(tmp, name);
  mkdirSync(join(folder, '.git'), { recursive: true });
  mkdirSync(join(folder, '.hippo'), { recursive: true });
  initTestStore(join(folder, '.hippo'));
  writeFileSync(join(folder, '.git', 'config'), `[remote "origin"]\n\turl = ${remote}\n`);
  if (id !== null) writeFileSync(join(folder, '.hippo-project.json'), JSON.stringify({ id }));
  return folder;
}

async function saved(cwd: string, text: string): Promise<string> {
  const r = await runCliAs(['remember', text], { cwd });
  expect(r.status, r.stderr).toBe(0);
  return r.stderr;
}

const REMOTE = 'https://github.com/acme/tools.git';

describe('hippo remember in a checkout with a project file', () => {
  it('says once for each folder that the file and the remote name two projects', async () => {
    const [first, second] = [checkout('a', REMOTE, 'payments'), checkout('b', REMOTE, 'payments')];
    const line = 'notes from this folder are saved as project "payments"';
    const told = await saved(first, 'the deploy runs from the release branch');
    expect(told).toContain(line);
    expect(told).toContain('github.com/acme/tools');
    expect(await saved(first, 'the pager rota moves on mondays')).not.toContain(line);
    expect(await saved(second, 'the ledger import closes at six')).toContain(line);
  });

  it.each([
    ['the file names the repository of the remote', 'tools'],
    ['there is no file', null],
  ])('says nothing when %s', async (_name, id) => {
    expect(await saved(checkout('c', REMOTE, id), 'the deploy runs from the release branch')).not.toContain(
      'saved as project',
    );
  });
});
