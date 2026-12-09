// Every path that writes a new memory starts it on the store's configured default
// half-life, never the compiled one. Real stores and the built CLI; only the LLM fetch is stubbed.
import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { anthropicLlm } from '../../src/infra/anthropic-llm.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createMemory } from '../../src/entry/memory.js';
import { deriveHalfLife, Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { DEFAULT_HALF_LIFE_DAYS } from '../../src/base/memory/strength.js';
import * as api from '../../src/api/index.js';
import { consolidate } from '../../src/index.js';
import { buildDag, buildEntityProfiles } from '../../src/domain/consolidate/dag.js';
import { storeExtractedFacts } from '../../src/domain/learn/extract.js';
import { importGenericFile, importVault } from '../../src/entry/importers.js';
import { runCapture } from '../../src/surface/capture/command.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { importProjectMemories } from '../../src/api/agent-memories.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { sqliteStore, sqliteImportStores } from '../_helpers/env-global-opens.js';
import { runCli } from '../../src/cli.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { loadConfig } from '../../src/host/config-file.js';
import { writeEntry, loadAllEntries, readEntry, appendSessionEvent } from '../_helpers/root-forms.js';
import { initTestStore } from '../_helpers/store-template.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { REAL_IO } from '../_helpers/real-io.js';
import { FIXED_NOW, pinClock } from '../_helpers/fixed-clock.js';
import { TEST_RUN } from '../_helpers/test-run.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { both, forAll, pick } from '../_helpers/property.js';
import { objectCreate } from '../../src/api/objects/objects.js';
import { incidentOpen } from '../../src/api/objects/object-kinds.js';
import { predictionRecord } from '../../src/api/objects/predictions.js';

pinClock();

const HIPPO_BIN = path.resolve(__dirname, '..', '..', 'bin', 'hippo.js');
const CONFIGURED = 730;

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hippo-writer-hl-'));
  dirs.push(dir);
  return dir;
}

function store(): string {
  const root = path.join(tmp(), '.hippo');
  initTestStore(root);
  fs.writeFileSync(
    path.join(root, 'config.json'),
    JSON.stringify({ defaultHalfLifeDays: CONFIGURED, replay: { count: 0 } }),
  );
  return root;
}

/** `hippo <args>` run in this process from the store's project dir, the call bin/hippo.js makes; returns the exit code. */
async function hippoStatus(root: string, ...args: string[]): Promise<number> {
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const saved = process.cwd();
  process.chdir(path.dirname(root));
  try {
    return (await runInProcess(() => runCli(['node', 'hippo', ...args]))).status;
  } finally {
    process.chdir(saved);
  }
}

async function hippo(root: string, ...args: string[]): Promise<void> {
  expect(await hippoStatus(root, ...args)).toBe(0);
}

function fetcher(text: string) {
  return vi.fn<typeof fetch>(
    async () =>
      new Response(JSON.stringify({ content: [{ text }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
}

function seed(root: string, content: string, opts: Partial<Parameters<typeof createMemory>[1]> = {}): MemoryEntry {
  const entry = createMemory(content, { baseHalfLifeDays: CONFIGURED, ...opts });
  writeEntry(root, entry);
  return entry;
}

/** The memories `write` added to the store. */
async function added<T>(root: string, write: () => T): Promise<MemoryEntry[]> {
  const before = new Set(loadAllEntries(root, 'default').map((e) => e.id));
  await write();
  return loadAllEntries(root, 'default').filter((e) => !before.has(e.id));
}

const writers: [string, (root: string) => Promise<MemoryEntry[]>][] = [
  [
    'api supersede',
    (root) => {
      const old = seed(root, 'the deploy window is Tuesday afternoon');
      const ctx: FullContext = apiCtx(root, 'default', api.adminActor('cli'));
      return added(root, () => api.supersede(ctx, old.id, 'the deploy window is Thursday morning'));
    },
  ],
  [
    'CLI supersede',
    (root) => {
      const old = seed(root, 'the staging database lives in eu-west-1');
      return added(root, () => hippo(root, 'supersede', old.id, 'the staging database lives in eu-central-1'));
    },
  ],
  [
    'CLI trace record',
    (root) =>
      added(root, () =>
        hippo(
          root,
          'trace',
          'record',
          '--task',
          'deploy',
          '--steps',
          '[{"action":"build","observation":"ok"}]',
          '--outcome',
          'success',
        ),
      ),
  ],
  [
    'CLI learn --git',
    (root) => {
      const repo = path.dirname(root);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
      git('init', '-q');
      git('config', 'user.email', 'test@example.com');
      git('config', 'user.name', 'Test');
      git('config', 'commit.gpgsign', 'false');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'x');
      git('add', 'a.txt');
      git('commit', '-q', '-m', 'fix: the parser dropped the trailing newline on windows paths during export');
      // A fresh process names the project from the repo made after the store; in process that git config is never read.
      return added(root, () =>
        execFileSync(process.execPath, [HIPPO_BIN, 'learn', '--git', '--days', '30'], {
          cwd: repo,
          env: { ...process.env, HIPPO_SKIP_AUTO_INTEGRATIONS: '1' },
          stdio: 'ignore',
        }),
      );
    },
  ],
  [
    'CLI watch',
    (root) =>
      added(root, async () => {
        // watch exits with the watched command's code.
        expect(await hippoStatus(root, 'watch', '--', 'node', '-e', 'process.exit(3)')).toBe(3);
      }),
  ],
  [
    'Claude Code memory import',
    (root) => {
      const home = tmp();
      const project = fs.realpathSync.native(path.dirname(root)).replace(/[^a-zA-Z0-9]/g, '-');
      const memDir = path.join(home, '.claude', 'projects', project, 'memory');
      fs.mkdirSync(memDir, { recursive: true });
      fs.writeFileSync(
        path.join(memDir, 'lesson.md'),
        '---\nname: lesson\n---\nPrefer parameterized queries to string concatenation for SQL.\n',
      );
      return added(root, () =>
        importProjectMemories(root, {
          run: TEST_RUN,
          configAt: loadConfig,
          tenantId: 'default',
          stores: sqliteImportStores({}),
          machine: { home, env: {}, platform: process.platform, ...REAL_IO },
        }),
      );
    },
  ],
  [
    'capture',
    (root) => {
      const file = path.join(tmp(), 'session.txt');
      fs.writeFileSync(file, 'decision: rotate deploy keys every 90 days\n');
      vi.spyOn(console, 'log').mockImplementation(() => {});
      return added(root, () =>
        runCapture(captureTarget(root), {
          tenantId: 'default',
          source: 'file',
          filePath: file,
          dryRun: false,
          global: false,
        }),
      );
    },
  ],
  [
    'file import',
    (root) => {
      const file = path.join(tmp(), 'notes.txt');
      fs.writeFileSync(file, 'The nightly backup runs at 02:00 UTC.\n\nRestores are tested every quarter.\n');
      return added(root, () => importGenericFile(file, { tenantId: 'default', hippoRoot: root }));
    },
  ],
  [
    'vault import result',
    async (root) => {
      const vault = tmp();
      fs.writeFileSync(path.join(vault, 'note.md'), 'The on-call rota changes every Monday at 09:00.\n');
      // The row itself goes through remember(); the result's copy must say what was stored.
      return (await importVault(vault, { tenantId: 'default', hippoRoot: root, name: 'notes' })).entries;
    },
  ],
  [
    'extracted facts',
    (root) => {
      const source = seed(root, 'Alice prefers dark mode and vim keybindings');
      return added(root, () =>
        storeExtractedFacts(sqliteStore(root), {
          source,
          facts: [{ content: 'Alice prefers dark mode', tags: ['speaker:alice'], valence: 'neutral' }],
          baseHalfLifeDays: loadConfig(root).defaultHalfLifeDays,
          now: new Date(),
        }),
      );
    },
  ],
  [
    'sleep: auto-promoted trace',
    async (root) => {
      await appendSessionEvent(root, 'default', {
        sessionId: 's1',
        eventType: 'action',
        content: 'ran the migration',
        source: 'agent',
      });
      await appendSessionEvent(root, 'default', {
        sessionId: 's1',
        eventType: 'session_complete',
        content: 'success',
        source: 'agent',
        metadata: { summary: 'migrated the billing table' },
      });
      return added(root, () => consolidate(root, { now: FIXED_NOW }));
    },
  ],
  [
    'sleep: merged semantic',
    (root) => {
      const backbone = 'rotate the staging tls certificates before expiry';
      seed(root, backbone, { layer: Layer.Episodic });
      seed(root, `${backbone} and notify the on-call channel`, { layer: Layer.Episodic });
      return added(root, () => consolidate(root, { dryRun: false }));
    },
  ],
  [
    'DAG summary',
    (root) => {
      const facts = ['alice filed X', 'alice noted Y', 'alice closed Z'].map((c) =>
        seed(root, c, { layer: Layer.Episodic, dagLevel: 1, tags: ['extracted', 'speaker:alice'] }),
      );
      return added(root, () =>
        buildDag(sqliteStore(root), facts, {
          now: evalNow(),
          baseHalfLifeDays: loadConfig(root).defaultHalfLifeDays,
          llm: anthropicLlm({ apiKey: 'test-key', fetcher: fetcher('alice files, notes and closes tickets') }),
        }),
      );
    },
  ],
  [
    'DAG entity profile',
    (root) => {
      const l2s = ['alice prefers python type hints', 'alice owns the API layer'].map((c) =>
        seed(root, c, {
          layer: Layer.Semantic,
          tags: ['speaker:alice', 'dag-summary'],
          confidence: 'inferred',
          dagLevel: 2,
        }),
      );
      return added(root, () =>
        buildEntityProfiles(sqliteStore(root), l2s, {
          now: evalNow(),
          baseHalfLifeDays: loadConfig(root).defaultHalfLifeDays,
          llm: anthropicLlm({ apiKey: 'test-key', fetcher: fetcher('alice is the typed-python API owner') }),
        }),
      );
    },
  ],
];

describe('typed object writers on a configured default half-life', () => {
  it('starts every typed object memory on the configured default half-life, as an ordinary memory', async () => {
    const kinds = ['decision', 'process', 'policy', 'skill', 'brief', 'customer note', 'incident', 'prediction'];
    await forAll(0x8383, 2, pick([1, 14, 30, 60, 180, 365, 730, 1095]), async (days) => {
      const seen: string[] = [];
      const root = store();
      fs.writeFileSync(
        path.join(root, 'config.json'),
        JSON.stringify({ defaultHalfLifeDays: days, replay: { count: 0 } }),
      );
      const ctx: FullContext = apiCtx(root, 'default', api.adminActor('cli'));
      try {
        const saved = [
          await objectCreate(ctx, 'decision', { decisionText: `freeze deploys ${days} days before launch` }),
          await objectCreate(ctx, 'process', { processName: 'release', steps: ['tag', `wait ${days} days`] }),
          await objectCreate(ctx, 'policy', { policyName: 'retention', policyText: `keep logs ${days} days` }),
          await objectCreate(ctx, 'skill', { skillName: 'rotate', instructions: `rotate keys every ${days} days` }),
          await objectCreate(ctx, 'project_brief', { repo: 'billing', summary: `billing ships every ${days} days` }),
          await objectCreate(ctx, 'customer_note', { customer: 'globex', note: `globex renews in ${days} days` }),
          await incidentOpen(ctx, { incidentText: `the deploy stalled for ${days} minutes` }),
          await predictionRecord(ctx, { classTag: 'latency', claimText: `p99 stays under ${days} ms` }),
        ];
        saved.forEach(({ memoryId }, i) => {
          const entry = memoryId === null ? null : readEntry(root, memoryId);
          const onDefault = entry !== null && entry.halfLifeDays === deriveHalfLife(days, entry);
          seen.push(`${kinds[i]} at ${days}: ${onDefault ? 'configured' : String(entry?.halfLifeDays)}`);
        });
      } finally {
        await ctx.store.close();
      }
      expect(seen).toEqual(kinds.map((kind) => `${kind} at ${days}: configured`));
    });
  });
});

describe('writers on a configured default half-life', () => {
  it.each(writers)('%s starts the new memory on the configured default', async (name, write) => {
    const root = store();
    const written = await write(root);
    // The file import splits its two paragraphs into two rows; every other writer makes one row from its seed.
    expect(written).toHaveLength(name === 'file import' ? 2 : 1);
    for (const entry of written) {
      expect(entry.halfLifeDays).toBe(deriveHalfLife(CONFIGURED, entry));
      expect(readEntry(root, entry.id)?.halfLifeDays).toBe(entry.halfLifeDays);
    }
  });

  it('keeps the compiled default distinct from the configured one, so the table can fail', () => {
    expect(DEFAULT_HALF_LIFE_DAYS).not.toBe(CONFIGURED);
  });

  it('api.remember starts new memories on arbitrary configured half-lives', async () => {
    const kinds: readonly ('distilled' | 'raw')[] = ['distilled', 'raw'];
    const tagSets: readonly string[][] = [
      [],
      ['error'],
      ['alpha', 'beta'],
      ['error', 'alpha', 'beta'],
      ['alpha', 'error'],
    ];
    const gen = both(pick([1, 14, 30, 90, 180, 365, 730, 1095]), both(pick(tagSets), pick(kinds)));
    await forAll(97, 16, gen, async ([days, [tags, kind]]) => {
      const root = store();
      fs.writeFileSync(
        path.join(root, 'config.json'),
        JSON.stringify({ defaultHalfLifeDays: days, replay: { count: 0 } }),
      );
      const ctx: FullContext = apiCtx(root, 'default', api.adminActor('cli'));
      let outcome = 'configured half-life';
      try {
        const result = await api.remember(ctx, {
          content: `configured default half life probe ${days} days`,
          kind,
          tags,
        });
        const expected = deriveHalfLife(days, { tags });
        if (result.halfLifeDays !== expected) outcome = 'returned another half-life';
        else if (readEntry(root, result.id)?.halfLifeDays !== expected) {
          outcome = 'stored another half-life';
        }
      } finally {
        await ctx.store.close();
        removeDir(path.dirname(root));
      }
      expect(outcome).toBe('configured half-life');
    });
  });
});

describe('an invalid configured default half-life', () => {
  it.each([0, -30, 'forever'])('%s warns, and writers fall back to the built-in default', async (value) => {
    const root = store();
    fs.writeFileSync(
      path.join(root, 'config.json'),
      JSON.stringify({ defaultHalfLifeDays: value, replay: { count: 0 } }),
    );
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const old = seed(root, 'the deploy window is Tuesday afternoon');
    const ctx: FullContext = apiCtx(root, 'default', api.adminActor('cli'));
    const [entry] = await added(root, () => api.supersede(ctx, old.id, 'the deploy window is Thursday morning'));
    expect(entry.halfLifeDays).toBe(deriveHalfLife(DEFAULT_HALF_LIFE_DAYS, entry));
    expect(warn.mock.calls.some((args) => String(args[0]).includes('"defaultHalfLifeDays"'))).toBe(true);
  });
});
