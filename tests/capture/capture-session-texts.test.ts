// captureSessionTexts: the session-end capture for a caller that read its transcript on another machine.
import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { listAuditEvents } from '../../src/store/sqlite/audit/audit.js';
import { extractFromTexts } from '../../src/surface/capture/extract.js';
import { heldKeysOf } from '../../src/surface/capture/command.js';
import type { HeldText } from '../../src/base/ports/store/types.js';
import {
  captureSessionTexts,
  type CaptureContext,
  type SessionCaptureRequest,
} from '../../src/surface/capture/session-texts.js';
import { collectSessionTurns, sessionTail } from '../../src/surface/capture/transcript.js';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { resolveProjectIdentity } from '../../src/host/project-identity.js';
import { insertRejectedValue } from '../../src/store/sqlite/review/rejection.js';
import { normalizeValueForRejection, rejectionDigest } from '../../src/base/records/rejection-digest.js';
import { mergedText } from '../../src/base/util/same-text.js';
import { initProject, removeScratch, runHippo, scratch } from '../_helpers/compaction-hooks.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadEveryTenantEntries, loadAllEntries, loadEmbeddingIndex } from '../_helpers/root-forms.js';
import { startHashedEmbeddings } from '../_helpers/hashed-embedding-server.js';
import { loadConfig } from '../../src/host/config-file.js';
import { initTestStore } from '../_helpers/store-template.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry, sqliteStore } = sessionPerTest();

const TEXTS = [
  'We decided to use pnpm for the billing service because the lockfile is pnpm-lock.yaml.',
  'Never run database migrations on a Friday afternoon because the on-call team is small.',
  'Gotcha: the staging cache must be flushed after every deploy of the search service.',
];
const ITEMS = extractFromTexts(TEXTS).map((i) => i.content);
const CALLER = { name: 'acme-web', legacyName: 'web' };
const ACTOR = 'api_key:k1';

let dir: string;
let repo: string;
let root: string;

beforeEach(() => {
  dir = makeRoot('session-texts', { init: false });
  // The store sits in a repo of its own, so a row stamped from its folder would read 'server-repo'.
  repo = path.join(dir, 'srv', 'server-repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  root = path.join(repo, '.hippo');
  initTestStore(root);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ctxFor = (hippoRoot: string, tenantId = 'default'): CaptureContext => ({
  store: sqliteStore(hippoRoot),
  config: loadConfig(hippoRoot),
  tenantId,
  actor: { subject: ACTOR, role: 'member' },
});
const req = (texts: readonly string[], over: Partial<SessionCaptureRequest> = {}): SessionCaptureRequest => ({
  sessionId: 'sess-1',
  project: CALLER,
  texts,
  ...over,
});
const contents = (hippoRoot: string, tenantId = 'default'): string[] =>
  loadAllEntries(hippoRoot, tenantId)
    .map((e) => e.content)
    .sort();

function reject(text: string): void {
  const db = openHippoDb(root);
  try {
    insertRejectedValue(db, {
      tenantId: 'default',
      digest: rejectionDigest(text),
      reason: 'test',
      rejectedBy: 'cli',
      rejectedAt: new Date().toISOString(),
      normalizedChars: normalizeValueForRejection(text).length,
    });
  } finally {
    closeHippoDb(db);
  }
}

function auditActors(op: 'remember' | 'reject_refusal', tenantId = 'default'): string[] {
  const db = openHippoDb(root);
  try {
    return listAuditEvents(db, { tenantId, op }).map((e) => e.actor);
  } finally {
    closeHippoDb(db);
  }
}

describe('captureSessionTexts', () => {
  it('writes capture rows under the caller tenant, project and session, audited as the caller', async () => {
    expect(ITEMS).toHaveLength(3);
    expect(resolveProjectIdentity(repo).name).toBe('server-repo');
    expect(await captureSessionTexts(ctxFor(root, 't1'), req(TEXTS))).toEqual({ captured: 3, skipped: 0, rejected: 0 });
    const rows = loadAllEntries(root, 't1');
    expect(rows.map((r) => r.content).sort()).toEqual([...ITEMS].sort());
    for (const r of rows) {
      expect(r).toMatchObject({
        source: 'capture',
        tenantId: 't1',
        originProject: 'acme-web',
        sourceSessionId: 'sess-1',
      });
    }
    expect(auditActors('remember', 't1')).toEqual([ACTOR, ACTOR, ACTOR]);
    expect(loadEveryTenantEntries(root)).toHaveLength(3);
  });

  it('starts no embed on a store with embeddings on, so it has none to wait for', async () => {
    const embeddings = await startHashedEmbeddings();
    onTestFinished(() => embeddings.close());
    const config = { embeddings: { provider: 'openai', model: 'hashed-16', apiBaseUrl: embeddings.url } };
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config));
    vi.stubEnv('OPENAI_API_KEY', 'test-key-not-secret');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    expect(await captureSessionTexts(ctxFor(root), req(TEXTS))).toEqual({ captured: 3, skipped: 0, rejected: 0 });
    expect([embeddings.requests(), Object.keys(loadEmbeddingIndex(root))]).toEqual([0, []]);
  });

  it('never stamps the folder of a store whose parent is no project', async () => {
    const home = path.join(dir, 'home');
    const homeStore = path.join(home, '.hippo');
    // Before initStore, which resolves the folder's identity once and caches it.
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('HOME', home);
    try {
      initTestStore(homeStore);
      expect(resolveProjectIdentity(home).name).toBe('');
      await captureSessionTexts(ctxFor(homeStore), req(TEXTS));
      expect(loadAllEntries(homeStore, 'default').map((r) => r.originProject)).toEqual([
        'acme-web',
        'acme-web',
        'acme-web',
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('writes under the context tenant whatever else the request carries', async () => {
    const smuggled = { ...req(TEXTS), global: true, tenantId: undefined, dryRun: true };
    expect((await captureSessionTexts(ctxFor(root, 't9'), smuggled)).captured).toBe(3);
    expect(loadEveryTenantEntries(root).map((r) => r.tenantId)).toEqual(['t9', 't9', 't9']);
  });

  it('throws on an empty project name and writes nothing', async () => {
    const blank = req(TEXTS, { project: { name: '', legacyName: 'web' } });
    await expect(captureSessionTexts(ctxFor(root), blank)).rejects.toThrow('project name must not be blank');
    expect(loadEveryTenantEntries(root)).toEqual([]);
  });

  // The shared store's own check: rows match names verbatim, so a rewritten name would split a project.
  it.each([
    ['an upper-case name', { name: 'Api', legacyName: 'api' }],
    ['a padded name', { name: ' api', legacyName: 'api' }],
    ['a name with a colon', { name: 'a:b', legacyName: 'api' }],
    ['an upper-case alias', { name: 'api', legacyName: 'api', aliases: ['Old-Api'] }],
    ['eleven aliases', { name: 'api', legacyName: 'api', aliases: Array.from({ length: 11 }, (_, i) => `a${i}`) }],
  ])('throws on %s and writes nothing', async (_name, project) => {
    await expect(captureSessionTexts(ctxFor(root), req(TEXTS, { project }))).rejects.toThrow(BadRequestError);
    expect(loadEveryTenantEntries(root)).toEqual([]);
  });

  it('captures for a lower-case name with aliases beside an upper-case legacy name', async () => {
    const project = { name: 'api', legacyName: 'Api', aliases: ['acme-api', 'api-old'] };
    expect((await captureSessionTexts(ctxFor(root), req(TEXTS, { project }))).captured).toBe(3);
    expect(loadEveryTenantEntries(root).map((r) => r.originProject)).toEqual(['api', 'api', 'api']);
  });

  it.each([
    ['a blank session id', { sessionId: '' }],
    ['a whitespace session id', { sessionId: ' \t ' }],
    ['a whitespace project name', { project: { name: '   ', legacyName: 'web' } }],
  ])('throws on %s and writes nothing', async (_name, over) => {
    await expect(captureSessionTexts(ctxFor(root), req(TEXTS, over))).rejects.toThrow(BadRequestError);
    expect(loadEveryTenantEntries(root)).toEqual([]);
  });

  it('scrubs the texts again, so a bearer token, an email and a home path never land', async () => {
    const token = 'abcdef0123456789abcdef0123456789';
    const texts = [
      `We decided the release bot sends Authorization: Bearer ${token} on every deploy call.`,
      'We decided to mail the release notes to alice.dev@example.com after every billing deploy.',
      'Never edit C:\\Users\\alice.dev\\billing\\deploy.yml by hand because the pipeline regenerates it.',
    ];
    expect((await captureSessionTexts(ctxFor(root), req(texts))).captured).toBe(3);
    const stored = contents(root).join('\n');
    expect(stored).not.toContain(token);
    expect(stored).not.toContain('alice');
    expect(stored).toContain('[email]');
    expect(stored).toContain('[home]');
  });

  it('captures nothing new the second time, and only the missing items after a partial run', async () => {
    expect((await captureSessionTexts(ctxFor(root), req(TEXTS.slice(0, 1)))).captured).toBe(1);
    expect(await captureSessionTexts(ctxFor(root), req(TEXTS))).toEqual({ captured: 2, skipped: 1, rejected: 0 });
    expect(await captureSessionTexts(ctxFor(root), req(TEXTS))).toEqual({ captured: 0, skipped: 3, rejected: 0 });
    expect(contents(root)).toEqual([...ITEMS].sort());
  });

  it('is blocked by a row stored with the bold markers capture once kept', async () => {
    const stored = 'Always run **npm test** first';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    expect(await captureSessionTexts(ctxFor(root), req([`${stored}.`]))).toEqual({
      captured: 0,
      skipped: 1,
      rejected: 0,
    });
    expect(contents(root)).toEqual([stored]);
  });

  it('stores the clean rule beside an unpinned "** " row, which repair sets aside', async () => {
    const stored = '** Never backfill them';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    const text = '- **Volume data.** Never backfill them.';
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 1, skipped: 0, rejected: 0 });
    expect(contents(root)).toEqual([stored, 'Never backfill them']);
  });

  it('is blocked by a pinned row that kept the bare "** " the old label split left', async () => {
    const stored = '** Never backfill them';
    writeEntry(root, { ...createMemory(stored, { pinned: true }), originProject: 'acme-web' });
    const text = '- **Volume data.** Never backfill them.';
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 0, skipped: 1, rejected: 0 });
    expect(contents(root)).toEqual([stored]);
  });

  it.each(['**Never deploy before tests', 'Always run **npm test before deploying'])(
    'is blocked by a row an old capture stored with its closing bold marker lost: %s',
    async (stored) => {
      writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
      expect(await captureSessionTexts(ctxFor(root), req([`${stored}.**`]))).toEqual({
        captured: 0,
        skipped: 1,
        rejected: 0,
      });
      expect(contents(root)).toEqual([stored]);
    },
  );

  it('stores a rule that differs from a held one only by "**" marks no lost closer explains', async () => {
    const stored = 'Never call f(**kwargs) or g(**options) without validation';
    const twin = 'Never call f(kwargs) or g(options) without validation';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    expect(await captureSessionTexts(ctxFor(root), req([`${stored}.`, `${twin}.`]))).toEqual({
      captured: 1,
      skipped: 1,
      rejected: 0,
    });
    expect(contents(root)).toEqual([stored, twin]);
  });

  it('stores the twin of a held rule whose own text has no bold pair', async () => {
    const stored = 'Never call f(**kwargs) without validation';
    const twin = 'Never call f(kwargs) without validation';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    expect(await captureSessionTexts(ctxFor(root), req([stored, `${twin}.`]))).toEqual({
      captured: 1,
      skipped: 1,
      rejected: 0,
    });
    expect(contents(root)).toEqual([stored, twin]);
  });

  it('stores the Redis rule beside a held bold question whose bullet it follows', async () => {
    const stored = '**Should we deploy on Fridays?**';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    const text = [
      '## Plan',
      '- **Should we deploy on Fridays?**',
      '- **Move the cache to Redis.**',
      'Should we keep the old cache?',
    ].join('\n');
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 1, skipped: 0, rejected: 0 });
    expect(contents(root)).toEqual([stored, 'Move the cache to Redis.']);
  });

  it('adds no row for a held rule whose bold label an old capture kept', async () => {
    const stored = '**Rule:** Always run tests before committing';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    const text = '- **Rule:** Always run tests before committing.';
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 0, skipped: 1, rejected: 0 });
    expect(contents(root)).toEqual([stored]);
  });

  it('adds only the second rule when a held row kept the bold opener of the first', async () => {
    const stored = '**Always run tests';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    const text = '**Always run tests. Never push to master.**';
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 1, skipped: 1, rejected: 0 });
    expect(contents(root)).toEqual([stored, 'Never push to master']);
  });

  it('adds no row beside a pinned rule whose bold label the old capture kept as a rule', async () => {
    const stored = '**Decision:** We will always use SQLite for offline storage';
    writeEntry(root, { ...createMemory(stored, { pinned: true }), originProject: 'acme-web' });
    const text = '- **Decision:** We will always use SQLite for offline storage.';
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 0, skipped: 1, rejected: 0 });
    expect(contents(root)).toEqual([stored]);
  });

  it('pairs a held spec bullet with its spec twin, not with the rule from the same lines', async () => {
    const stored = '**Rule:** Always run tests before committing.';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    const text = ['## Plan', '- **Rule:** Always run tests before committing.'].join('\n');
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 1, skipped: 1, rejected: 0 });
    expect(contents(root)).toEqual([stored, 'Always run tests before committing']);
  });

  it('stores the rule that precedes 50 addresses masked to one item', async () => {
    const addresses = Array.from(
      { length: 50 },
      (_, i) => `Never contact **reviewer${i}**@example.invalid without approval.`,
    );
    const text = ['Never push to main on Fridays.', ...addresses].join('\n');
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 2, skipped: 0, rejected: 0 });
    expect(contents(root).sort()).toEqual(['Never contact [email] without approval', 'Never push to main on Fridays']);
  });

  it('adds no row beside a base row that joined a bold label to the line below it', async () => {
    const stored = 'Never edit **the config.** always run the linter first';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    const text = ['Never edit **the config.**', 'always run the linter first.'].join('\n');
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 0, skipped: 1, rejected: 0 });
    expect(contents(root)).toEqual([stored]);
  });

  it('stores the rule after a held bold rule that a glued full stop ends', async () => {
    const stored = 'Never deploy **production**';
    writeEntry(root, { ...createMemory(stored), originProject: 'acme-web' });
    const text = 'Never deploy **production**.Always deploy staging.';
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 1, skipped: 1, rejected: 0 });
    expect(contents(root).sort()).toEqual(['Always deploy staging', stored]);
  });

  it('masks an address that bold removal rebuilds from a split one', async () => {
    const text = 'Never contact **reviewer**@example.invalid without approval.';
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 1, skipped: 0, rejected: 0 });
    expect(contents(root)).toEqual(['Never contact [email] without approval']);
  });

  it('redacts a secret that bold removal rebuilds from a split one', async () => {
    const text = 'Never commit **api_key**=9f8e7d6c5b4a3210ffff to the repo.';
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 1, skipped: 0, rejected: 0 });
    expect(contents(root)).toEqual(['Never commit [REDACTED] to the repo']);
  });

  it('reads a held row without pinned, as an external store adapter returns it, as unpinned', () => {
    const external: HeldText = { content: '** Never backfill them', source: 'capture', originProject: 'acme-web' };
    const twins = [{ old: external.content, clean: 'Never backfill them' }];
    expect(heldKeysOf([external], twins).has('Never backfill them')).toBe(false);
    expect(heldKeysOf([{ ...external, pinned: true }], twins).has('Never backfill them')).toBe(true);
  });

  it('is blocked by the caller project and user-global copies, never by another project', async () => {
    writeEntry(root, { ...createMemory(ITEMS[0]!), originProject: 'other' });
    writeEntry(root, { ...createMemory(ITEMS[1]!), originProject: '' });
    writeEntry(root, { ...createMemory(ITEMS[2]!), originProject: 'web' });
    expect(await captureSessionTexts(ctxFor(root), req(TEXTS))).toEqual({ captured: 1, skipped: 2, rejected: 0 });
    expect(
      loadAllEntries(root, 'default')
        .filter((r) => r.originProject === 'acme-web')
        .map((r) => r.content),
    ).toEqual([ITEMS[0]]);
  });

  it('is blocked by a sleep-merged row holding the text, never by another tenant', async () => {
    const merged = mergedText('[Consolidated from 2 related memories, newest first]', [
      ITEMS[0]!,
      'The search service reindexes nightly at two.',
    ]);
    writeEntry(root, { ...createMemory(merged), source: 'consolidation', originProject: 'acme-web' });
    writeEntry(root, { ...createMemory(ITEMS[1]!, { tenantId: 'someone-else' }), originProject: 'acme-web' });
    expect(await captureSessionTexts(ctxFor(root), req(TEXTS))).toEqual({ captured: 2, skipped: 1, rejected: 0 });
  });

  it('counts a tombstoned value as rejected and audits the refusal as the caller', async () => {
    reject(ITEMS[1]!);
    expect(await captureSessionTexts(ctxFor(root), req(TEXTS))).toEqual({ captured: 2, skipped: 0, rejected: 1 });
    expect(auditActors('reject_refusal')).toEqual([ACTOR]);
  });

  it('prints nothing and never exits', async () => {
    const spies = [vi.spyOn(console, 'log'), vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });
    reject(ITEMS[2]!);
    await captureSessionTexts(ctxFor(root), req(TEXTS));
    await captureSessionTexts(ctxFor(root), req(TEXTS));
    const blank = req(TEXTS, { project: { name: '', legacyName: '' } });
    await expect(captureSessionTexts(ctxFor(root), blank)).rejects.toThrow(BadRequestError);
    for (const spy of [...spies, exit]) expect(spy).not.toHaveBeenCalled();
  });
});

describe('captureSessionTexts caps', () => {
  it.each([
    ['31 texts', Array.from({ length: 31 }, () => TEXTS[0]!)],
    ['a 33 KiB text', ['a'.repeat(33 * 1024)]],
    ['257 KiB in all', [...Array.from({ length: 8 }, () => 'a'.repeat(32 * 1024)), 'a'.repeat(1024)]],
  ])('rejects %s as a bad request and writes nothing', async (_name, texts) => {
    await expect(captureSessionTexts(ctxFor(root), req(texts))).rejects.toThrow(BadRequestError);
    expect(loadEveryTenantEntries(root)).toEqual([]);
  });

  it('writes the newest 50 of 60 items and counts the rest as skipped', async () => {
    const text = Array.from(
      { length: 60 },
      (_, i) => `Never deploy the worker pool number ${i + 100} on a Friday because the on-call team is small.`,
    ).join('\n\n');
    const items = extractFromTexts([text]).map((i) => i.content);
    expect(items).toHaveLength(60);
    expect(await captureSessionTexts(ctxFor(root), req([text]))).toEqual({ captured: 50, skipped: 10, rejected: 0 });
    expect(contents(root)).toEqual(items.slice(-50).sort());
  });
});

describe('captureSessionTexts against the CLI', () => {
  it('stores what `hippo capture --last-session` stores for the same transcript', async () => {
    const s = scratch();
    try {
      await initProject(s);
      const transcript = path.join(s.dir, 't.jsonl');
      const lines = TEXTS.flatMap((text) => [
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'OK, noted.' }] } },
      ]);
      fs.writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      const cli = await runHippo(['capture', '--last-session', '--transcript', transcript], s.proj, s.env, '');
      expect(cli.status, cli.stderr).toBe(0);

      const { users, assistants } = sessionTail(collectSessionTurns(fs.readFileSync(transcript, 'utf8')));
      await captureSessionTexts(
        ctxFor(root),
        req([...users, ...assistants], { project: { name: 'proj', legacyName: 'proj' } }),
      );
      expect(contents(root)).toEqual(contents(s.hippoRoot));
      expect(contents(root)).toEqual([...ITEMS].sort());
    } finally {
      onTestFinished(() => removeScratch(s));
    }
  });
});
