import type { FullContext } from '../_helpers/api-ctx.js';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { join } from 'node:path';
import { runCapture } from '../../src/surface/capture/command.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { extractFromTexts } from '../../src/surface/capture/extract.js';
import { sessionTail, summarizeSessionTurns, type SessionTurn } from '../../src/surface/capture/transcript.js';
import { extractLessons, partitionLessons } from '../../src/domain/learn/autolearn.js';
import { contextGet } from '../../src/api/index.js';
import { createMemory } from '../../src/entry/memory.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import { Layer } from '../../src/base/memory/entry.js';
import { closeHippoDb } from '../../src/db/index.js';
import { gatedWrite } from '../../src/store/sqlite/capture/gated-write.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { openStore } from '../../src/store/sqlite/runtime/handles.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import { initTestStore } from '../_helpers/store-template.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry, apiCtx } = sessionPerTest();

const captureTurns = (turns: readonly SessionTurn[]) => {
  const { users, assistants } = sessionTail(turns);
  return extractFromTexts([...users, ...assistants]);
};

describe('capture retains complete supported assertions', () => {
  it('rejects the reported fragment, outcome and stripped build commit', () => {
    expect(extractFromTexts(['Error: Found local migration files to be'])).toEqual([]);
    expect(extractFromTexts(['Rule: succeeds (inserts or updates)'])).toEqual([]);
    const parsed = extractLessons('0f26e3e chore: bump build 78 for testflight deploy');
    expect(parsed).toEqual(['bump build 78 for testflight deploy']);
    expect(partitionLessons(parsed)).toEqual({ kept: [], dropped: parsed });
  });

  it('keeps subjects, comparisons, negation, reasons and conditions', () => {
    const statements = [
      'We decided to use SQLite because the app must work offline.',
      'Prefer pnpm over npm because the repository uses pnpm-lock.yaml.',
      'Decision: we use pnpm, never npm, because the lockfile is pnpm-lock.yaml.',
      'The search cache must be flushed when the deployment changes its schema.',
      'If the API returns HTTP 429, always retry after the Retry-After delay.',
      'Never touch the generated config, because the deploy step rewrites it.',
    ];
    for (const statement of statements) {
      const [item] = extractFromTexts([statement]);
      expect(item?.content, statement).toBe(statement.replace(/^Decision: /, '').replace(/\.$/, ''));
    }
  });

  it('keeps complete long sentences within the bound and skips overlong ones', () => {
    const supported = `Always preserve the source assertion because ${'the data matters '.repeat(14)}and the reviewer needs its full context.`;
    expect(supported.length).toBeGreaterThan(200);
    expect(supported.length).toBeLessThan(500);
    expect(extractFromTexts([supported])[0]?.content).toBe(supported.slice(0, -1));
    expect(extractFromTexts([`Always preserve ${'the original data '.repeat(35)}before changing it.`])).toEqual([]);
  });

  it('excludes fenced and quoted output while retaining inline code', () => {
    const text = [
      '```text',
      'Error: migrate users to the production database.',
      '```',
      '> Never touch the generated config, because the deploy step rewrites it.',
      'Never call `write(a, b)` before validating the tenant.',
    ].join('\n');
    expect(extractFromTexts([text]).map((item) => item.content)).toEqual([
      'Never call `write(a, b)` before validating the tenant',
    ]);
  });

  it('joins wrapped reasons and conditions without mining a wrapped error log', () => {
    const text = [
      'The API must retry after HTTP 429',
      'because the provider enforces a per-account quota.',
      '',
      'LegacyDbPushMissingRemoteError: Found local migration files to be',
      'inserted before the last migration on remote database.',
    ].join('\n');
    expect(extractFromTexts([text]).map((item) => item.content)).toEqual([
      'The API must retry after HTTP 429 because the provider enforces a per-account quota',
    ]);
  });

  it('does not manufacture a source assertion by clipping a transcript turn', () => {
    const user = `Decision: the release app ${'uses the shared configuration '.repeat(22)}because the signed package must match the manifest.`;
    const assistant = `The storage service must ${'retain the source details '.repeat(95)}until verification finishes.`;
    const turns: SessionTurn[] = [
      { role: 'user', text: user },
      { role: 'assistant', text: assistant },
    ];
    const summary = summarizeSessionTurns(turns);
    expect(summary).toContain(user);
    expect(summary).toContain(assistant);
    expect(captureTurns(turns)).toEqual([]);
  });

  it('never joins adjacent transcript turns into one memory', () => {
    const turns: SessionTurn[] = [
      { role: 'user', text: 'Never edit the lockfile by hand' },
      { role: 'user', text: 'thanks' },
      { role: 'user', text: '```\nNever push from the VM\n```' },
      {
        role: 'assistant',
        text: 'You must never run the migration twice, because the second run deletes the seed rows',
      },
      { role: 'assistant', text: 'succeeds (inserts or updates)' },
      { role: 'assistant', text: 'Here is the file:' },
    ];
    expect(captureTurns(turns).map((item) => item.content)).toEqual([
      'Never edit the lockfile by hand',
      'You must never run the migration twice, because the second run deletes the seed rows',
    ]);
  });

  it('keeps a fence or a spec heading inside the turn that opened it', () => {
    const turns: SessionTurn[] = [
      { role: 'user', text: 'Here is the log:\n```\nError: build failed' },
      { role: 'user', text: 'Never deploy on Fridays because the on-call rota is thin.' },
      { role: 'assistant', text: 'Plan:\n- Move the cache to Redis' },
      { role: 'assistant', text: '- the deploy script lives in scripts/deploy.sh' },
    ];
    expect(captureTurns(turns)).toEqual([
      {
        content: 'Never deploy on Fridays because the on-call rota is thin',
        category: 'rule',
        tags: ['rule', 'captured'],
      },
      { content: 'Move the cache to Redis', category: 'spec', tags: ['spec', 'captured'] },
    ]);
  });

  it('stores a statement two turns repeat once', () => {
    const turns: SessionTurn[] = [
      { role: 'user', text: 'Never push from the VM to main.' },
      { role: 'assistant', text: 'Never push from the VM to main.' },
    ];
    expect(captureTurns(turns).map((item) => item.content)).toEqual(['Never push from the VM to main']);
  });

  it('splits one statement per capitalised line and drops non-statements', () => {
    const text = [
      'Never edit the lockfile by hand',
      'Always run the linter before you push',
      'Should we always rebase before merging?',
      '- [x] Never skip the migration check on release branches',
      '| Never | trust a table cell as a rule |',
      '    always = true  # indented code, never a rule',
      '```',
      'Never push from the VM',
      '```',
      'The fallback (never used in prod) must stay behind the feature flag.',
    ].join('\n');
    expect(extractFromTexts([text]).map((item) => item.content)).toEqual([
      'Never edit the lockfile by hand',
      'Always run the linter before you push',
      'Never skip the migration check on release branches',
      'The fallback (never used in prod) must stay behind the feature flag',
    ]);
  });
});

describe('automatic quality does not govern manual or trusted import storage', () => {
  let scratch: string;
  let root: string;
  let ctx: FullContext;

  beforeEach(() => {
    scratch = makeRoot('quality-context', { init: false });
    root = join(scratch, 'project', '.hippo');
    initTestStore(root);
    const global = join(scratch, 'global');
    initTestStore(global);
    vi.stubEnv('HIPPO_HOME', global);
    ctx = apiCtx(root, 'default', { subject: 'cli', role: 'admin' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps complete manual/import preferences in recent context and keeps pins under existing rules', async () => {
    const manual = createMemory('Prefer pnpm for dependency installs', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      source: 'cli',
      layer: Layer.Episodic,
    });
    const imported = createMemory('Use SQLite for the offline cache', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      source: 'claude-code',
      tags: ['agent-memory'],
      layer: Layer.Episodic,
    });
    const pin = { ...createMemory('Use tabs', { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS }), pinned: true };
    const noise = createMemory('Found local migration files to be', {
      baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS,
      source: 'capture',
      confidence: 'observed',
      layer: Layer.Episodic,
    });
    for (const entry of [manual, pin, noise]) writeEntry(root, entry);
    const db = openStore(root, storeFilesOf(root).opens);
    try {
      expect(gatedWrite(db, storeFilesOf(root), imported, { worthCheck: false })).toBe('written');
    } finally {
      closeHippoDb(db);
    }
    const recent = await contextGet(ctx, { pinnedOnly: true, includeRecent: 5, currentProject: 'project' });
    const ids = recent.entries.map(({ entry }) => entry.id);
    expect(ids).toContain(manual.id);
    expect(ids).toContain(imported.id);
    expect(ids).toContain(pin.id);
    expect(ids).not.toContain(noise.id);
  });

  it('surfaces hand-written rules the automatic check would refuse', async () => {
    const texts = [
      'Failed migrations must be rolled back by hand on the VM',
      'Never force-push unless you must',
      'Always check which branch the PR merges into',
      'To deploy the site run npm run deploy in website/',
    ];
    const manual = texts.map((text) =>
      createMemory(text, { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'cli', layer: Layer.Episodic }),
    );
    for (const entry of manual) writeEntry(root, entry);
    const recent = await contextGet(ctx, { pinnedOnly: true, includeRecent: 10, currentProject: 'project' });
    expect(recent.entries.map(({ entry }) => entry.content).sort()).toEqual([...texts].sort());
  });

  it('capture stores no copy of a line a row holds with its bold markers', async () => {
    const stored = 'Always run **npm test** first';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text: `${stored}.` }],
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([stored]);
  });

  it('capture stores the clean rule beside an unpinned row with a bare leading "** "', async () => {
    const stored = '** Never backfill them';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text: '- **Volume data.** Never backfill them.' }],
      dryRun: false,
      global: false,
    });
    expect(
      loadAllEntries(root, 'default')
        .map((entry) => entry.content)
        .sort(),
    ).toEqual([stored, 'Never backfill them']);
  });

  it('capture stores no copy of a rule a pinned row holds with a bare leading "** "', async () => {
    const stored = '** Never backfill them';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic, pinned: true }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text: '- **Volume data.** Never backfill them.' }],
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([stored]);
  });

  it.each(['**Never deploy before tests', 'Always run **npm test before deploying'])(
    'capture stores no copy of a rule an old capture stored with its closing bold marker lost: %s',
    async (stored) => {
      const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
      writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
      await runCapture(captureTarget(root), {
        tenantId: 'default',
        source: 'last-session',
        sessionTurns: [{ role: 'user', text: `${stored}.**` }],
        dryRun: false,
        global: false,
      });
      expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([stored]);
    },
  );

  it('capture stores a rule that differs from a held one only by "**" marks no lost closer explains', async () => {
    const stored = 'Never call f(**kwargs) or g(**options) without validation';
    const twin = 'Never call f(kwargs) or g(options) without validation';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [
        { role: 'user', text: `${stored}.` },
        { role: 'user', text: `${twin}.` },
      ],
      dryRun: false,
      global: false,
    });
    // The stated rule replaces the held unpinned copy of its text; the twin is stored beside it.
    const live = loadAllEntries(root, 'default').filter((entry) => entry.supersededBy === null);
    const pairs = live.map((entry) => [entry.content, entry.pinned]);
    expect(pairs.sort()).toEqual(
      [
        [stored, true],
        [twin, true],
      ].sort(),
    );
  });

  it('capture stores the twin of a held rule whose own text has no bold pair', async () => {
    const stored = 'Never call f(**kwargs) without validation';
    const twin = 'Never call f(kwargs) without validation';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [
        { role: 'user', text: stored },
        { role: 'user', text: `${twin}.` },
      ],
      dryRun: false,
      global: false,
    });
    // The stated rule replaces the held unpinned copy of its text; the twin is stored beside it.
    const live = loadAllEntries(root, 'default').filter((entry) => entry.supersededBy === null);
    const pairs = live.map((entry) => [entry.content, entry.pinned]);
    expect(pairs.sort()).toEqual(
      [
        [stored, true],
        [twin, true],
      ].sort(),
    );
  });

  it('capture stores the Redis rule beside a held bold question whose bullet it follows', async () => {
    const stored = '**Should we deploy on Fridays?**';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    const text = [
      '## Plan',
      '- **Should we deploy on Fridays?**',
      '- **Move the cache to Redis.**',
      'Should we keep the old cache?',
    ].join('\n');
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text }],
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([stored, 'Move the cache to Redis.']);
  });

  it('capture adds no row for a held rule whose bold label an old capture kept', async () => {
    const stored = '**Rule:** Always run tests before committing';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text: '- **Rule:** Always run tests before committing.' }],
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([stored]);
  });

  it('capture adds only the second rule when a held row kept the bold opener of the first', async () => {
    const stored = '**Always run tests';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text: '**Always run tests. Never push to master.**' }],
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([stored, 'Never push to master']);
  });

  it('capture adds no row beside a pinned rule whose bold label the old capture kept as a rule', async () => {
    const stored = '**Decision:** We will always use SQLite for offline storage';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic, pinned: true }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text: '- **Decision:** We will always use SQLite for offline storage.' }],
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([stored]);
  });

  it('capture pairs a held spec bullet with its spec twin, not with the rule from the same lines', async () => {
    const stored = '**Rule:** Always run tests before committing.';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text: ['## Plan', '- **Rule:** Always run tests before committing.'].join('\n') }],
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([
      stored,
      'Always run tests before committing',
    ]);
  });

  it('capture counts and stores one item for 50 addresses masked alike, beside the rule before them', async () => {
    const addresses = Array.from(
      { length: 50 },
      (_, i) => `Never contact **reviewer${i}**@example.invalid without approval.`,
    );
    const text = ['Never push to main on Fridays.', ...addresses].join('\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const run = (dryRun: boolean) =>
      runCapture(captureTarget(root), {
        tenantId: 'default',
        source: 'last-session',
        sessionTurns: [{ role: 'user', text }],
        dryRun,
        global: false,
      });
    await run(true);
    expect(log.mock.calls.flat().join('\n')).toContain('[dry-run] Captured 2 items');
    await run(false);
    expect(
      loadAllEntries(root, 'default')
        .map((entry) => entry.content)
        .sort(),
    ).toEqual(['Never contact [email] without approval', 'Never push to main on Fridays']);
  });

  it('capture adds no row beside a base row that joined a bold label to the line below it', async () => {
    const stored = 'Never edit **the config.** always run the linter first';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text: ['Never edit **the config.**', 'always run the linter first.'].join('\n') }],
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([stored]);
  });

  it('capture stores the rule after a held bold rule that a glued full stop ends', async () => {
    const stored = 'Never deploy **production**';
    const options = { baseHalfLifeDays: DEFAULT_HALF_LIFE_DAYS, source: 'capture', confidence: 'observed' } as const;
    writeEntry(root, createMemory(stored, { ...options, layer: Layer.Episodic }));
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text: 'Never deploy **production**.Always deploy staging.' }],
      dryRun: false,
      global: false,
    });
    const kept = loadAllEntries(root, 'default').map((entry) => entry.content);
    expect(kept.sort()).toEqual(['Always deploy staging', stored]);
  });

  it.each([
    [
      'an address',
      'Never contact **reviewer**@example.invalid without approval.',
      'Never contact [email] without approval',
    ],
    ['a secret', 'Never commit **api_key**=9f8e7d6c5b4a3210ffff to the repo.', 'Never commit [REDACTED] to the repo'],
  ])('capture masks %s that bold removal rebuilds from a split one', async (_kind, text, expected) => {
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: [{ role: 'user', text }],
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([expected]);
  });

  it('session capture stores a rule from the turn after one that left a fence open', async () => {
    const turns: SessionTurn[] = [
      { role: 'user', text: 'Here is the log:\n```\nError: build failed' },
      { role: 'user', text: 'Never deploy on Fridays because the on-call rota is thin.' },
    ];
    await runCapture(captureTarget(root), {
      tenantId: 'default',
      source: 'last-session',
      sessionTurns: turns,
      dryRun: false,
      global: false,
    });
    expect(loadAllEntries(root, 'default').map((entry) => entry.content)).toEqual([
      'Never deploy on Fridays because the on-call rota is thin',
    ]);
  });
});
