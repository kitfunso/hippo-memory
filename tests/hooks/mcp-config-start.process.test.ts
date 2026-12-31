// For Zed, Cline and Warp: what the real CLI writes, and that the server it writes starts and reads the right notes.
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MCP_CONFIG_HOSTS } from '../../src/surface/hooks-install/rules/mcp-config.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import { hippoOnPath, recallFromWrittenServer } from '../_helpers/written-server.js';

const ALDER = 'Alder deploy key rotates on Mondays';
const BIRCH = 'Birch deploy key lives in the safe';

let base: string;
let env: NodeJS.ProcessEnv;
let home: string;
let project: string;
let outside: string;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-start-')));
  [home, project, outside] = ['home', 'alder', 'elsewhere'].map((name) => path.join(base, name));
  for (const dir of [home, project, outside]) fs.mkdirSync(dir);
  hippoOnPath(path.join(base, 'bin'));
  env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    HIPPO_SKIP_SCHEDULE: '1',
    PATH: `${path.join(base, 'bin')}${path.delimiter}${process.env.PATH}`,
  };
  // The global store is then ~/.hippo, as for a user.
  delete env.HIPPO_HOME;
});

afterEach(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

function hippo(cwd: string, ...args: string[]): string {
  const result = hippoRun(args, { cwd, env });
  expect([args.join(' '), result.status, result.stderr]).toEqual([args.join(' '), 0, expect.any(String)]);
  return `${result.stdout}${result.stderr}`;
}

function rowOf(tool: string) {
  const row = MCP_CONFIG_HOSTS.find((candidate) => candidate.name === tool);
  if (row?.format.kind !== 'json') throw new Error(`no JSON row for ${tool}`);
  const homes = { home, env };
  return { file: row.file(homes), folder: row.dirs(homes)[0], key: row.format.host.key };
}

function savedNotes(): void {
  hippo(project, 'init', '--no-learn', '--no-schedule', '--no-hooks');
  hippo(project, 'remember', ALDER);
  hippo(outside, 'remember', BIRCH, '--global');
}

describe('the server hippo writes for a tool starts there and recalls', () => {
  it.each([
    ['zed', 'Zed, in the project', () => project, ALDER],
    ['cline', 'the Cline CLI, in the folder it starts in', () => project, ALDER],
    ['cline', 'Cline in an editor, outside the project', () => outside, BIRCH],
    ['warp', 'Warp, outside the project', () => outside, BIRCH],
  ])('%s: %s', async (tool, _where, startsIn, note) => {
    savedNotes();
    const { file, folder, key } = rowOf(tool);
    fs.mkdirSync(folder, { recursive: true });
    hippo(project, 'hook', 'install', tool);
    const got = await recallFromWrittenServer({ file, key, cwd: startsIn(), env }, 'deploy key');
    expect(got.tools).toContain('hippo_recall');
    expect(got.text).toContain(note);
    if (note === BIRCH) expect(got.text).not.toContain(ALDER);
  });
});

describe.each(['zed', 'cline', 'warp'])('setting %s up from the command line', (tool) => {
  it('writes nothing for a tool with no folder, and nothing on a dry run', () => {
    const { file, folder, key } = rowOf(tool);
    hippo(project, 'init', '--no-learn', '--no-schedule');
    hippo(project, 'setup', '--no-schedule');
    expect([fs.existsSync(file), fs.existsSync(folder)]).toEqual([false, false]);
    fs.mkdirSync(folder, { recursive: true });
    hippo(project, 'setup', '--no-schedule', '--dry-run');
    const refused = hippoRun(['hook', 'install', tool, '--dry-run'], { cwd: project, env });
    expect([refused.status, refused.stderr]).toEqual([2, expect.stringContaining('has no --dry-run')]);
    expect(fs.existsSync(file)).toBe(false);
    hippo(project, 'setup', '--no-schedule');
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))[key])).toEqual(['hippo']);
  });

  it('adds one entry once, and leaves an entry you changed', () => {
    const { file, folder, key } = rowOf(tool);
    fs.mkdirSync(folder, { recursive: true });
    hippo(project, 'init', '--no-learn', '--no-schedule');
    const written = fs.readFileSync(file, 'utf8');
    expect(Object.keys(JSON.parse(written)[key])).toEqual(['hippo']);
    hippo(project, 'init', '--no-learn', '--no-schedule');
    hippo(project, 'setup', '--no-schedule');
    hippo(project, 'hook', 'install', tool);
    expect(fs.readFileSync(file, 'utf8')).toBe(written);
    const changed = written.replace('"mcp"', '"mcp", "--mine"');
    fs.writeFileSync(file, changed);
    expect(hippo(project, 'hook', 'uninstall', tool)).toContain('hippo did not write it');
    expect(fs.readFileSync(file, 'utf8')).toBe(changed);
  });
});
