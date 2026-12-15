// Five promises whose breach harms a user for good: a pin survives sleep and repair, churn never touches a raw row,
// and nothing goes to a model unless the user turned it on. Each case seeds a control that the code still acts on,
// so a pass cannot come from a scenario the code never reaches.
import { describe, expect, it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CHURN_STALE_TAG, Layer } from '../../src/base/memory/entry.js';
import type { Llm } from '../../src/base/ports/llm.js';
import { extractRememberedFacts, projectNameRepair } from '../../src/api/index.js';
import { markChurnStaleInReach } from '../../src/api/sleep/churn.js';
import { consolidate } from '../../src/index.js';
import { loadConfig } from '../../src/host/config-file.js';
import { DAY_MS, GIT_CALL_TIMEOUT_MS } from '../../src/base/util/time.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadEveryTenantEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry, readEntry, apiCtx } = sessionPerTest();

describe('sleep merge leaves a pinned memory alone', () => {
  it('a pinned look-alike is not merged or demoted while its unpinned look-alikes still merge', async () => {
    const root = makeRoot('harm-guards');
    const text = 'the staging database restores nightly from the eu bucket';
    const pinned = createMemory(text, { layer: Layer.Episodic, pinned: true });
    const alikes = [`${text} at two`, `${text} after the vacuum job`].map((t) =>
      createMemory(t, { layer: Layer.Episodic }),
    );
    for (const e of [pinned, ...alikes]) writeEntry(root, e);

    await consolidate(root, { now: new Date(Date.now() + DAY_MS) });

    const parents = loadEveryTenantEntries(root).flatMap((e) => (e.source === 'consolidation' ? e.parents : []));
    expect(parents.sort()).toEqual(alikes.map((e) => e.id).sort());
    // Sleep's other passes may lengthen a pin's half-life; merging would cut it to 0.3 of itself.
    expect(readEntry(root, pinned.id)).toMatchObject({ pinned: true });
    expect(readEntry(root, pinned.id)?.halfLifeDays).toBeGreaterThanOrEqual(pinned.halfLifeDays);
  });
});

describe('project repair keeps a pinned consolidated memory', () => {
  it('sets aside an unpinned merge across two projects and leaves the pinned one live', async () => {
    const root = makeRoot('harm-guards');
    const parent = (text: string, origin: string) => ({
      ...createMemory(text, { layer: Layer.Semantic }),
      originProject: origin,
    });
    const [a, b] = [
      parent('the deploy script needs node 22', 'repo-a'),
      parent('the flaky sync test needs a fresh dir', 'repo-b'),
    ];
    const merge = (text: string, pinned: boolean) => ({
      ...createMemory(text, { layer: Layer.Semantic, source: 'consolidation', pinned }),
      originProject: '',
      parents: [a.id, b.id],
    });
    const [plain, pinned] = [
      merge('node 22 and a fresh dir fix both repos', false),
      merge('node 22 and a fresh dir, kept by hand', true),
    ];
    for (const e of [a, b, plain, pinned]) writeEntry(root, e);

    const repaired = await projectNameRepair(apiCtx(root), { dryRun: false });

    expect(repaired.setAside).toEqual([plain.id]);
    expect(repaired.untraced).toEqual([pinned.id]);
    expect(readEntry(root, pinned.id)).toMatchObject({ pinned: true });
  });
});

describe('the churn pass never alters a raw memory', () => {
  it('tags a distilled memory of a changed file and leaves a raw one with the same text untouched', async () => {
    const root = makeRoot('harm-guards');
    const repoDir = makeRoot('harm-guards-repo', { init: false });
    const ctx = apiCtx(root);
    const git = (...args: string[]) => {
      const run = ctx.infra.machine.git.run(args, { cwd: repoDir, timeoutMs: GIT_CALL_TIMEOUT_MS });
      if (!run.ok) throw run.error;
    };
    git('init');
    git('config', 'user.name', 'Test User');
    git('config', 'user.email', 'test@example.com');
    writeFileSync(join(repoDir, 'k.ts'), 'v1');
    git('add', '.');
    git('commit', '-m', 'add k');
    const memory = (kind: 'distilled' | 'raw') => ({
      ...createMemory('see k.ts for the setup', {
        kind,
        ...(kind === 'raw' && { artifactRef: 'slack://T1/C1/1.0', owner: 'user:U1' }),
      }),
      created: '2026-01-01T00:00:00.000Z',
      originProject: ctx.infra.machine.projectIdentity(repoDir).name,
    });
    const [distilled, raw] = [memory('distilled'), memory('raw')];
    for (const e of [distilled, raw]) writeEntry(root, e);

    const reports = await markChurnStaleInReach(ctx, { root, repoDir, dryRun: false });

    expect(reports.find((r) => r.root === root)?.result).toMatchObject({ marked: 1 });
    expect(readEntry(root, distilled.id)?.tags).toContain(CHURN_STALE_TAG);
    expect(readEntry(root, raw.id)?.tags).not.toContain(CHURN_STALE_TAG);
  });
});

describe('nothing goes to a model unless the user turned it on', () => {
  it('remember sends no content for fact extraction under the default config, and does when asked', async () => {
    const root = makeRoot('harm-guards');
    const send = vi.fn<Llm['send']>(async () => ({ ok: true, text: '[]' }));
    const base = apiCtx(root);
    const ctx = { ...base, infra: { ...base.infra, llm: { send } } };
    const entry = createMemory('the build cache lives in /var/cache/hippo on the CI runners');

    await expect(extractRememberedFacts(ctx, entry, { requested: false })).resolves.toEqual({ status: 'off' });
    expect(send).not.toHaveBeenCalled();
    await expect(extractRememberedFacts(ctx, entry, { requested: true })).resolves.toMatchObject({ status: 'ran' });
    expect(send).toHaveBeenCalledOnce();
  });

  it('session capture starts with follow-up rule extraction off', () => {
    expect(loadConfig(makeRoot('harm-guards')).capture.followUpRules).toBe('off');
  });
});
