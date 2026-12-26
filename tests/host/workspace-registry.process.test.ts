// Parallel `hippo init` runs each add their project to one workspaces.json: every entry has to stay.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { listRegisteredWorkspaces } from '../../src/host/workspace-registry.js';

const DIST = path.join(import.meta.dirname, '..', '..', 'dist', 'host', 'workspace-registry.js');
const WRITERS = 4;
const PROJECTS_EACH = 15;

const script = `
  import { registerWorkspace } from ${JSON.stringify(pathToFileURL(DIST).href)};
  const [root, id] = process.argv.slice(1);
  for (let n = 0; n < ${PROJECTS_EACH}; n++) registerWorkspace(root, root + '/p' + id + '-' + n);
`;

it('keeps every project that processes register at the same time', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-registry-'));
  try {
    const writers = Array.from({ length: WRITERS }, (_, id) =>
      spawn(process.execPath, ['--input-type=module', '-e', script, root, String(id)], { stdio: 'inherit' }),
    );
    const codes = await Promise.all(writers.map(async (child) => (await once(child, 'exit'))[0]));
    expect(codes).toEqual(writers.map(() => 0));
    expect(listRegisteredWorkspaces(root)).toHaveLength(WRITERS * PROJECTS_EACH);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
