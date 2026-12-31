// `hippo reject` and `hippo invalidate` reach the trust and learn flows through src/api, as HTTP and MCP do.
import { realpathSync } from 'node:fs';
import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { adminActor, ForbiddenError, rejectOnHost, remember } from '../../src/api/index.js';
import { handleDedup } from '../../src/surface/cli/maintenance.js';
import { handleRecall } from '../../src/surface/cli/recall.js';
import { handleForget, handleInvalidate, handleOutcome } from '../../src/surface/cli/curate.js';
import { handleSupersede } from '../../src/surface/cli/remember.js';
import { handleInspect } from '../../src/surface/cli/status.js';
import { handleReject } from '../../src/surface/cli/rejections.js';
import { listRejectionsForTenant } from '../../src/domain/trust/reject-flow.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import type { CommandContext } from '../../src/surface/cli/flag-values.js';
import { readEntry, writeEntry } from '../_helpers/root-forms.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';

let root: string;
const cli = (): FullContext => apiCtx(root, 'default', adminActor('cli'));

beforeEach(() => {
  root = makeRoot('cli-curate-api', { config: { embeddings: { enabled: false } } });
});
afterEach(() => {
  vi.unstubAllEnvs();
  removeDir(root);
});

describe('the CLI curate verbs go through src/api', () => {
  it('hippo reject writes the tombstone under the api actor and removes the row', async () => {
    const id = (await remember(cli(), { content: 'the backup job runs on tuesdays at noon' })).id;
    const run = await runInProcess(() =>
      handleReject({ hippoRoot: root, tenantId: 'default', args: [id], flags: { reason: 'wrong day' } }),
    );
    expect(run.status).toBe(0);
    expect(readEntry(root, id, 'default')).toBeNull();
    expect((await listRejectionsForTenant(sqliteStore(root), 'default')).map((row) => row.rejectedBy)).toEqual([
      adminActor('cli').subject,
    ]);
  });

  it('hippo reject of a row with a lead-in says only that lead-in is refused; --value and a bare row do not', async () => {
    const withLeadIn = createMemory('Yes.', { leadIn: 'user: Is the flight booked?' });
    const bare = createMemory('Sure thing.');
    writeEntry(root, withLeadIn);
    writeEntry(root, bare);
    const reject = (args: string[], flags: Record<string, string>) =>
      runInProcess(() =>
        handleReject({ hippoRoot: root, tenantId: 'default', args, flags: { reason: 'wrong', ...flags } }),
      );

    const byId = await reject([withLeadIn.id], {});
    expect(byId.stdout).toContain('The text is refused under this lead-in only. Use --value to refuse it everywhere.');
    const byBare = await reject([bare.id], {});
    expect(byBare.stdout).not.toContain('under this lead-in only');
    const byValue = await reject([], { value: 'Yes.' });
    expect(byValue.stdout).not.toContain('under this lead-in only');
  });

  it('forget and reject say which record still holds the text of the memory they removed', async () => {
    const plain = createMemory('a plain fact');
    const note = createMemory('call Acme in March', { source: 'customer_note' });
    const policy = createMemory('no deploys on Fridays', { source: 'policy' });
    const trace = createMemory('Alder release: tag, build', { source: 'auto-promote', sourceSessionId: 's1' });
    for (const m of [plain, note, policy, trace]) writeEntry(root, m);
    const run = (verb: typeof handleForget, id: string) =>
      runInProcess(() => verb({ hippoRoot: root, tenantId: 'default', args: [id], flags: { reason: 'wrong' } }));

    expect((await run(handleForget, note.id)).stdout).toContain(
      'The customer note it belongs to still holds this text. See: hippo note list',
    );
    expect((await run(handleReject, policy.id)).stdout).toContain('The policy it belongs to still holds this text.');
    expect((await run(handleForget, trace.id)).stdout).toContain(
      'The log of its session still holds this text. See: hippo session show --id s1',
    );
    expect((await run(handleForget, plain.id)).stdout).not.toContain('still holds this text');
  });

  it('hippo invalidate weakens the matching row through the api', async () => {
    const id = (await remember(cli(), { content: 'we deploy with jenkins pipelines' })).id;
    const run = await runInProcess(() =>
      handleInvalidate({
        hippoRoot: root,
        tenantId: 'default',
        args: ['jenkins'],
        flags: { reason: 'github actions' },
      }),
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(id);
    expect(readEntry(root, id, 'default')?.confidence).toBe('stale');
  });

  it.each([
    ['webpack', 'The build uses webpack.'],
    ['вебпак', 'Вебпак собирает проект две минуты'],
    ['node.js', 'The worker runs on node.js, not on bun'],
  ])('hippo invalidate %s finds the word at a sentence end and in any script', async (pattern, content) => {
    const id = (await remember(cli(), { content })).id;
    await remember(cli(), { content: 'the staging database is reset each night' });
    const run = await runInProcess(() =>
      handleInvalidate({ hippoRoot: root, tenantId: 'default', args: [pattern], flags: { 'dry-run': true } }),
    );
    expect(run.stdout).toContain('1 memories WOULD be invalidated');
    expect(run.stdout).toContain(id);
    expect(run.stdout).toContain('The copies that hippo shared of them go too.');
  });

  it('refuses a word it would drop and changes no memory', async () => {
    const { base: cwd, root } = makeStore('curate-words', { config: { embeddings: { enabled: false } } });
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    vi.stubEnv('HIPPO_TENANT', 'default');
    const ctx = apiCtx(root, 'default', adminActor('cli'));
    const [first, second] = [
      (await remember(ctx, { content: 'jenkins is named after a butler' })).id,
      (await remember(ctx, { content: 'the staging database is reset each night' })).id,
    ];
    const before = [first, second].map((id) => readEntry(root, id, 'default'));
    for (const [args, extra] of [
      [['forget', first, second], `word "${second}"`],
      [['reject', first, second, '--reason', 'wrong'], `word "${second}"`],
      [['invalidate', 'jenkins', 'build', 'server'], 'words "build server"'],
    ] as const) {
      const result = await runCliAs(args, { cwd });
      expect([result.status, result.stderr]).toEqual([
        2,
        `Unexpected ${extra} for hippo ${args[0]}. Nothing was changed. ` +
          'Put a text of several words in quotes; an option starts with --.\n',
      ]);
    }
    const outcome = await runCliAs(['outcome', first, '--bad'], { cwd });
    expect([outcome.status, outcome.stderr]).toEqual([1, expect.stringContaining(`--id ${first}`)]);
    expect([first, second].map((id) => readEntry(root, id, 'default'))).toEqual(before);
  });

  it('finds an id of the global store: inspect shows it, forget and supersede name the store', async () => {
    const globalRoot = realpathSync.native(makeRoot('cli-curate-global'));
    vi.stubEnv('HIPPO_HOME', globalRoot);
    const ctx = apiCtx(globalRoot, 'default', adminActor('cli'));
    const { id } = await remember(ctx, { content: 'the office printer is on the second floor' });
    const run = (handler: (c: CommandContext) => Promise<void>, args: string[]) =>
      runInProcess(() => handler({ hippoRoot: root, tenantId: 'default', args, flags: {} }));

    const shown = await run(handleInspect, [id]);
    expect(shown.stdout).toContain(`global (${globalRoot})`);
    expect(shown.stdout).toContain('the office printer is on the second floor');
    for (const refused of [
      await run(handleForget, [id]),
      await run(handleSupersede, [id, 'it is on the third floor']),
    ]) {
      expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining('is in the global store')]);
    }
    expect((await run(handleInspect, ['mem_nope'])).stderr).toContain('Memory not found: mem_nope');
    removeDir(globalRoot);
  });

  it('rejectOnHost reports every removed row and refuses a caller who is not the host admin', async () => {
    const text = 'the nightly export runs at four in the morning';
    const id = (await remember(cli(), { content: text })).id;
    const result = await rejectOnHost(cli(), { memoryId: parseMemoryId(id), reason: 'wrong time' });
    expect(result).toMatchObject({ content: text, removedIds: [id], successorIds: [], dormantSuccessorIds: [] });
    expect(readEntry(root, id, 'default')).toBeNull();
    const member = apiCtx(root, 'default', { subject: 'api_key:hk_m', role: 'member' });
    await expect(rejectOnHost(member, { value: 'anything else', reason: 'x' })).rejects.toThrow(ForbiddenError);
  });

  it('rejectOnHost keeps the personal refusal for a personal row by id', async () => {
    const owner: FullContext = apiCtx(root, 'default', { subject: 'api_key:hk_a', role: 'member', owner: 'a' });
    const id = (await remember(owner, { content: 'my own reminder about the dentist', personal: true })).id;
    await expect(rejectOnHost(cli(), { memoryId: parseMemoryId(id), reason: 'x' })).rejects.toThrow(
      "Personal memories can't be rejected. Use forget to remove it.",
    );
  });

  describe('hippo outcome', () => {
    const run = async (verb: typeof handleOutcome, args: string[], flags: Record<string, string | boolean>) =>
      (await runInProcess(() => verb({ hippoRoot: root, tenantId: 'default', args, flags }))).stdout;
    const marks = (at: string, id: string) => {
      const entry = readEntry(at, id, 'default')!;
      return [entry.outcomePositive, entry.outcomeNegative];
    };

    it('reaches the rows recall showed from the global store, by the last recall and by id', async () => {
      const home = makeRoot('cli-curate-global');
      vi.stubEnv('HIPPO_HOME', home);
      const shared = createMemory('The staging gateway listens on port 9200', { tenantId: 'default' });
      writeEntry(home, shared);

      await run(handleRecall, ['staging', 'gateway', 'port'], {});
      expect(await run(handleOutcome, [], { bad: true })).toContain('Applied negative outcome to 1 memory');
      expect(await run(handleOutcome, [], { id: shared.id, bad: true })).toContain('outcome to 1 memory');
      expect(marks(home, shared.id)).toEqual([0, 2]);
    });

    it('marks the newest recall also when it named a session with --session-id', async () => {
      const older = createMemory('Payments retry three times with a 5 second gap', { tenantId: 'default' });
      const newer = createMemory('The search index is rebuilt each Sunday night', { tenantId: 'default' });
      for (const entry of [older, newer]) writeEntry(root, entry);

      vi.stubEnv('HIPPO_SESSION_ID', 'window-a');
      await run(handleRecall, ['payments', 'retry'], {});
      await run(handleRecall, ['search', 'index', 'rebuild'], { 'session-id': 'goal-7' });
      await run(handleOutcome, [], { bad: true });

      expect([marks(root, older.id), marks(root, newer.id)]).toEqual([
        [0, 0],
        [0, 1],
      ]);
    });

    it("marks what this session read last, not another window's recall", async () => {
      const mine = createMemory('Payments retry three times with a 5 second gap', { tenantId: 'default' });
      const theirs = createMemory('The search index is rebuilt each Sunday night', { tenantId: 'default' });
      for (const entry of [mine, theirs]) writeEntry(root, entry);

      vi.stubEnv('HIPPO_SESSION_ID', 'window-a');
      await run(handleRecall, ['payments', 'retry'], {});
      vi.stubEnv('HIPPO_SESSION_ID', 'window-b');
      await run(handleRecall, ['search', 'index', 'rebuild'], {});
      vi.stubEnv('HIPPO_SESSION_ID', 'window-a');
      await run(handleOutcome, [], { good: true });

      expect(marks(root, mine.id)).toEqual([1, 0]);
      expect(marks(root, theirs.id)).toEqual([0, 0]);
    });

    it('refuses --good with --bad and marks nothing', async () => {
      const entry = createMemory('The cache key holds the user id and the locale', { tenantId: 'default' });
      writeEntry(root, entry);
      const flags = { id: entry.id, good: true, bad: true };
      const refused = await runInProcess(() =>
        handleOutcome({ hippoRoot: root, tenantId: 'default', args: [], flags }),
      );
      expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining('not both')]);
      expect(marks(root, entry.id)).toEqual([0, 0]);
    });
  });

  it('dedup --dry-run lists every pair, the real run the first 15', async () => {
    for (let n = 0; n < 32; n++) {
      const text = `Check number ${n >> 1} of the release list needs a second person`;
      writeEntry(root, createMemory(text, { tenantId: 'default' }));
    }
    const listed = async (flags: { 'dry-run'?: boolean }) => {
      const { stdout } = await runInProcess(() =>
        handleDedup({ hippoRoot: root, tenantId: 'default', args: [], flags }),
      );
      return [stdout.match(/% similar/g)?.length, /and (\d+) more/.exec(stdout)?.[1]];
    };
    expect(await listed({ 'dry-run': true })).toEqual([16, undefined]);
    expect(await listed({})).toEqual([15, '1']);
  });
});
