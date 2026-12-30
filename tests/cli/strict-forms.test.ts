// Forms that take things away stop on a blank value, an option they do not read, and a copied comment.
import { expect, it, vi } from 'vitest';
import { parseArgs } from '../../src/cli.js';
import { COMMANDS } from '../../src/surface/cli/verbs.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

it.each<[keyof typeof COMMANDS, string[], string]>([
  ['wm', ['clear', '--session-id', 's1'], 'Unknown flag --session-id for hippo wm clear'],
  ['wm', ['clear', '--limit', '1'], 'Unknown flag --limit for hippo wm clear'],
  ['snapshot', ['clear', '--session', 's2'], 'Unknown flag --session for hippo snapshot clear'],
  ['audit', ['prune', '--older-than', '30d', '--op', 'recall'], 'Unknown flag --op for hippo audit prune'],
  ['audit', ['--fix', '--limit', '5'], 'Unknown flag --limit for hippo audit --fix'],
  ['dedup', ['--scope', 'team'], 'Unknown flag --scope for hippo dedup'],
  ['invalidate', ['v1', '--scope', 'team'], 'Unknown flag --scope for hippo invalidate'],
  [
    'import',
    ['--vault', 'notes', '--name', 'work', '--tenant', 'ann'],
    'Unknown flag --tenant for hippo import --vault',
  ],
  ['import', ['--vault', 'notes', '--name', 'work', '--tag', ''], '--tag requires a value'],
  ['goal', ['complete', 'goal_1', '--outcome='], '--outcome requires a value'],
  ['refine', ['--model=', ' '], '--model requires a value'],
  ['audit', ['--fix', '--tenant', '', ' '], '--tenant requires a value'],
  ['forget', ['--person', 'Anouk', 'mem_1'], 'Unexpected word "mem_1" for hippo forget'],
  ['forget', ['--undo', 'mem_1'], 'Unexpected word "mem_1" for hippo forget'],
  ['forget', ['--person', 'Anouk', '--scope', 'team'], 'Unknown flag --scope for hippo forget --person'],
  ['forget', ['--person', 'Anouk', '--archive'], 'Unknown flag --archive for hippo forget --person'],
  ['forget', ['--person', 'Anouk', '--undo'], 'Unknown flag --undo for hippo forget --person'],
  ['forget', ['--undo', '--also', 'Anouk'], 'Unknown flag --also for hippo forget --undo'],
  ['forget', ['--person', 'Anouk', '--keep'], '--keep requires a value'],
  ['forget', ['--person', 'Anouk', '--also', ' '], '--also requires a value'],
])('%s %j stops before the verb loads', async (verb, rest, says) => {
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const run = vi.spyOn(COMMANDS[verb], 'run').mockResolvedValue(undefined);
  const result = await runCliAs([verb, ...rest], { cwd: makeRoot('strict-forms') });
  expect([result.status, result.stderr]).toEqual([expect.any(Number), expect.stringContaining(says)]);
  expect(run).not.toHaveBeenCalled();
  run.mockRestore();
});

it('a blank filter still lists the audit log', async () => {
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const run = vi.spyOn(COMMANDS.audit, 'run').mockResolvedValue(undefined);
  expect((await runCliAs(['audit', 'list', '--op', ''], { cwd: makeRoot('strict-forms') })).status).toBe(0);
  expect(run).toHaveBeenCalledOnce();
  run.mockRestore();
});

it('drops the options of a comment with its words, and keeps a # in a text', () => {
  const parse = (...line: string[]) => parseArgs(['node', 'hippo', ...line]);
  expect(parse('audit', '#', 'add', '--fix')).toMatchObject({ args: [], flags: {} });
  expect(parse('forget', 'mem_1', '--dry-run', '#', 'or', '--archive')).toMatchObject({
    args: ['mem_1'],
    flags: { 'dry-run': true },
  });
  expect(parse('remember', 'see', '#', '12', '--pin').args).toEqual(['see', '#', '12']);
  expect(parse('invalidate', '--dry-run', '--', '#').args).toEqual(['#']);
  expect(parse('init', '--scan', '#', '--no-hooks').flags).toEqual({ scan: '#', 'no-hooks': true });
});

it.each(['clear', 'flush'])('wm %s names --task, which it does not read, and clears nothing', async (form) => {
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const { base: cwd } = makeStore('wm-task');
  await runCliAs(['wm', 'push', '--content', 'keep', '--task', 'alder'], { cwd });
  const result = await runCliAs(['wm', form, '--task', 'birch'], { cwd });
  expect([result.status, result.stderr]).toEqual([
    2,
    expect.stringContaining(`Unknown flag --task for hippo wm ${form}`),
  ]);
  expect((await runCliAs(['wm', 'read'], { cwd })).stdout).toContain('keep');
});
