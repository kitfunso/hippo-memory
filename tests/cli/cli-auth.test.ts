import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runCli } from '../../src/cli.js';
import { HOOK_AUDIENCE } from '../../src/base/scope/api-key.js';
import { isReservedActor } from '../../src/surface/server/auth.js';
import { runInProcess, type InProcessResult } from '../_helpers/run-in-process.js';
import { makeRoot } from '../_helpers/make-root.js';

const savedCwd = process.cwd();
let home = '';

const run = (...args: string[]): Promise<InProcessResult> => runInProcess(() => runCli(['node', 'hippo', ...args]));

async function hippo(...args: string[]): Promise<string> {
  const res = await run(...args);
  expect(res.status, res.stderr).toBe(0);
  return res.stdout;
}

beforeEach(() => {
  home = makeRoot('auth-cli', { init: false });
  vi.stubEnv('HIPPO_HOME', home);
  vi.stubEnv('HIPPO_TENANT', '');
  process.chdir(home);
});

afterEach(() => {
  process.chdir(savedCwd);
});

describe('hippo auth CLI', () => {
  it('create -> list -> revoke flow', async () => {
    await hippo('init', '--global');
    const created = await run('auth', 'create', '--label', 'test', '--global');
    const createOut = created.stdout;
    const keyMatch = createOut.match(/(hk_[a-z2-7]{24})/);
    const plainMatch = createOut.match(/(hk_[a-z2-7]{24}\.[a-z2-7]+)/);
    expect(keyMatch?.[1], 'key_id missing in output').toMatch(/^hk_[a-z2-7]{24}$/);
    expect(plainMatch?.[1], 'plaintext missing in output').toMatch(/^hk_[a-z2-7]{24}\.[a-z2-7]+$/);
    const keyId = keyMatch![1]!;
    // No --role means a member key that expires, so the mint says so: on stderr, and without the key.
    expect(created.stderr).toContain('no --role given, so this is a member key');
    expect(created.stderr).not.toContain(plainMatch![1]!);
    const narrow = await run('auth', 'create', '--role', 'member', '--global');
    expect([narrow.status, narrow.stderr.includes('no --role given')]).toEqual([0, false]);

    const listOut = await hippo('auth', 'list', '--global');
    expect(listOut).toContain(keyId);
    expect(listOut).toContain('test');

    await hippo('auth', 'revoke', keyId, '--global');
    expect(await hippo('auth', 'list', '--global')).not.toContain(keyId);
    expect(await hippo('auth', 'list', '--all', '--global')).toContain(keyId);
  });

  it('create --hook mints a member key with only the prompt hook audience, and refuses --role beside it', async () => {
    await hippo('init', '--global');
    const created = await run('auth', 'create', '--hook', '--label', 'prompt-hook', '--global', '--json');
    expect(created.status, created.stderr).toBe(0);
    expect(created.stderr).not.toContain('no --role given');
    const minted: { keyId: string; role: string; opens: string } = JSON.parse(created.stdout);
    expect(minted).toMatchObject({ role: 'member', opens: 'POST /v1/context/prompt' });
    const items: Array<{ keyId: string; scopes: string[] }> = JSON.parse(
      await hippo('auth', 'list', '--global', '--json'),
    );
    expect(items.find((i) => i.keyId === minted.keyId)?.scopes).toEqual([HOOK_AUDIENCE]);
    expect(await hippo('auth', 'create', '--hook', '--global')).toContain('opens:     POST /v1/context/prompt only');
    const both = await run('auth', 'create', '--hook', '--role', 'admin', '--global');
    expect(both.status).not.toBe(0);
    expect(both.stderr).toContain('--hook mints a member key that opens only the prompt hook route; drop --role');
  });
});

it('hippo auth list writes one audit row, readable with hippo audit list', async () => {
  await hippo('init', '--global');
  await hippo('auth', 'create', '--label', 'listed', '--global');
  await hippo('auth', 'list', '--global');
  const rows: Array<{ actor: string; metadata: unknown }> = JSON.parse(
    await hippo('audit', 'list', '--op', 'auth_list', '--global', '--json'),
  );
  expect(rows.map((r) => [r.actor, r.metadata])).toEqual([['cli', { rows: 1, active: true, allTenants: true }]]);
});

it('no sign-in can use the name that stands for a removed person', () => {
  expect([isReservedActor('removed'), isReservedActor('user:anouk')]).toEqual([true, false]);
});
