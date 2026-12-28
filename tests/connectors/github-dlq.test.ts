import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parkInDlq, listDlq } from '../../src/surface/connectors/dlq.js';
import {
  githubDlq,
  replayGithubDlqEntry,
  type DlqBucket,
  type IngestHook,
} from '../../src/surface/connectors/github/dlq.js';
import type { ConnectorContext } from '../../src/surface/connectors/ingest.js';
import type { RouteQuery, TenantRoute } from '../../src/base/ports/store/connectors.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { arr, both, forAll, pick } from '../_helpers/property.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';

describe('github DLQ', () => {
  let root: string;
  let ctx: FullContext;

  beforeEach(() => {
    root = makeRoot('github-dlq');
    ctx = apiCtx(root, 'default', { subject: 'cli', role: 'admin' });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('parkInDlq round-trips all rich metadata fields', async () => {
    const id = await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: '{"action":"opened"}',
      error: 'parse fail',
      bucket: 'parse_error',
      eventName: 'issues',
      deliveryId: 'aaaa-bbbb',
      signature: 'sha256=deadbeef',
      installationId: '12345',
      repoFullName: 'octo/repo',
    });
    expect(id).toBe(1);
    const item = (
      await sqliteStore(root).connectorEvents.deadLetters('github', 'default', {
        id,
      })
    )[0];
    expect(item).toBeDefined();
    expect(item!.tenantId).toBe('default');
    expect(item!.rawPayload).toBe('{"action":"opened"}');
    expect(item!.error).toBe('parse fail');
    expect(item!.eventName).toBe('issues');
    expect(item!.deliveryId).toBe('aaaa-bbbb');
    expect(item!.signature).toBe('sha256=deadbeef');
    expect(item!.installationId).toBe('12345');
    expect(item!.repoFullName).toBe('octo/repo');
    expect(item!.retryCount).toBe(0);
    expect(item!.bucket).toBe('parse_error');
    expect(item!.retriedAt).toBeNull();
    expect(item!.receivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('parkInDlq stores tenantId null as the __unroutable__ sentinel', async () => {
    const id = await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: null,
      rawPayload: '{}',
      error: 'no tenant',
      bucket: 'unroutable',
    });
    const item = (await sqliteStore(root).connectorEvents.deadLetters('github', '__unroutable__', { id }))[0];
    expect(item!.tenantId).toBe('__unroutable__');
    expect(item!.bucket).toBe('unroutable');
    const listed = await listDlq(githubDlq, sqliteStore(root), {
      tenantId: '__unroutable__',
    });
    expect(listed).toHaveLength(1);
  });

  it('parkInDlq round-trips every defined bucket value', async () => {
    const buckets: DlqBucket[] = ['parse_error', 'unroutable', 'signature_failed', 'unhandled'];
    for (const bucket of buckets) {
      await parkInDlq(githubDlq, sqliteStore(root), {
        tenantId: 'default',
        rawPayload: `{"b":"${bucket}"}`,
        error: bucket,
        bucket,
      });
    }
    const items = await listDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
    });
    expect(items).toHaveLength(4);
    const observed = items.map((i) => i.bucket).sort();
    expect(observed).toEqual([...buckets].sort());
  });

  it('parkInDlq lists a host_mismatch row back under its own bucket', async () => {
    await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: '{}',
      error: 'host_mismatch: X-GitHub-Enterprise-Host=(none); GITHUB_ENTERPRISE_URL names ghes.example.com',
      bucket: 'host_mismatch',
    });
    const items = await listDlq(githubDlq, sqliteStore(root), { tenantId: 'default' });
    expect(items.map((i) => i.bucket)).toEqual(['host_mismatch']);
  });

  it('listDlq filters by tenant and orders by received_at ASC', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: '{"i":1}',
      error: 'first',
    });
    // A later clock makes received_at differ without a sleep.
    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: '{"i":2}',
      error: 'second',
    });
    await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'acme',
      rawPayload: '{"i":3}',
      error: 'other tenant',
    });

    const defaults = await listDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
    });
    expect(defaults).toHaveLength(2);
    expect(defaults[0].error).toBe('first');
    expect(defaults[1].error).toBe('second');

    const acme = await listDlq(githubDlq, sqliteStore(root), {
      tenantId: 'acme',
    });
    expect(acme).toHaveLength(1);
    expect(acme[0].error).toBe('other tenant');
  });

  it('listDlq honors limit', async () => {
    for (let i = 0; i < 5; i += 1) {
      await parkInDlq(githubDlq, sqliteStore(root), {
        tenantId: 'default',
        rawPayload: `{"i":${i}}`,
        error: `e${i}`,
      });
    }
    const items = await listDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      limit: 2,
    });
    expect(items).toHaveLength(2);
  });

  it('hippo github dlq list shows the newest rows with their replays, and says that older ones exist', async () => {
    const { base, root: storeRoot } = makeStore('github-dlq-list');
    const store = sqliteStore(storeRoot);
    const list = () =>
      runCliAs(['github', 'dlq', 'list'], {
        cwd: base,
        env: { ...process.env, HIPPO_HOME: storeRoot, HIPPO_TENANT: '' },
      });
    let id = 0;
    for (let i = 1; i <= 100; i += 1) {
      id = await parkInDlq(githubDlq, store, { tenantId: 'default', rawPayload: '{}', error: `failure ${i}.` });
    }
    await store.connectorEvents.markDeadLetterRetried('github', 'default', id);
    const full = await list();
    expect(full.stdout).toMatch(/failure 1\.\n[^]*failure 100\.\treplayed 1x, \d{4}-/);
    expect(full.stderr).not.toContain('older ones exist');

    // Two more than shown, so one more than the command reads: a cut at the wrong end loses the last row.
    for (let i = 101; i <= 102; i += 1) {
      await parkInDlq(githubDlq, store, { tenantId: 'default', rawPayload: '{}', error: `failure ${i}.` });
    }
    const cut = await list();
    const newest = Array.from({ length: 100 }, (_, i) => `failure ${i + 3}.`);
    expect(cut.stdout.match(/failure \d+\./g)).toEqual(newest);
    expect(cut.stderr).toContain('Only the newest 100 entries are shown; older ones exist.');
  });

  it('dlqEntry returns the row by id and null for unknown ids', async () => {
    const id = await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: '{}',
      error: 'boom',
    });
    const found = (
      await sqliteStore(root).connectorEvents.deadLetters('github', 'default', {
        id,
      })
    )[0];
    expect(found).toBeDefined();
    expect(found!.id).toBe(id);
    expect(
      await sqliteStore(root).connectorEvents.deadLetters('github', 'default', {
        id: 9999,
      }),
    ).toEqual([]);
  });

  it("reads and counts a retry on the caller's own rows only, so another tenant's id answers absent and stays unmarked", async () => {
    const events = sqliteStore(root).connectorEvents;
    const id = await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: '{}',
      error: 'boom',
    });
    expect(await events.deadLetters('github', 'other-tenant', { id })).toEqual([]);
    await events.markDeadLetterRetried('github', 'other-tenant', id);
    expect((await events.deadLetters('github', 'default', { id }))[0]?.retryCount).toBe(0);
  });

  it('answers and counts a retry on a parked row for its own tenant only, for any rows and callers', async () => {
    const events = sqliteStore(root).connectorEvents;
    const tenants = ['default', 'acme', 'globex'];
    await forAll(0x1015, 20, arr(both(pick(tenants), pick(tenants)), 1, 4), async (list) => {
      for (const [holder, caller] of list) {
        const id = await parkInDlq(githubDlq, sqliteStore(root), { tenantId: holder, rawPayload: '{}', error: 'boom' });
        const own = holder === caller;
        expect((await events.deadLetters('github', caller, { id })).map((row) => row.id)).toEqual(own ? [id] : []);
        await events.markDeadLetterRetried('github', caller, id);
        expect((await events.deadLetters('github', holder, { id })).map((row) => row.retryCount)).toEqual([
          own ? 1 : 0,
        ]);
      }
    });
  });

  it('replayGithubDlqEntry returns not_found for unknown ids', async () => {
    const result = await replayGithubDlqEntry(ctx, 9999);
    expect(result.ok).toBe(false);
    expect(result.status).toBe('not_found');
    expect(result.memoryId).toBeNull();
    expect(result.retryCount).toBe(0);
  });

  it('replayGithubDlqEntry on parse-error payload bumps retry_count and reports parse_error', async () => {
    const id = await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: 'not-json{{{',
      error: 'original parse fail',
      bucket: 'parse_error',
    });

    const result = await replayGithubDlqEntry(ctx, id);
    expect(result.ok).toBe(false);
    expect(result.status).toBe('parse_error');
    expect(result.retryCount).toBe(1);

    const after = (
      await sqliteStore(root).connectorEvents.deadLetters('github', 'default', {
        id,
      })
    )[0];
    expect(after!.retryCount).toBe(1);
    expect(after!.retriedAt).not.toBeNull();
  });

  it("replayGithubDlqEntry finds an unroutable row and counts the retry on it, but answers not_found for another tenant's row", async () => {
    const store = sqliteStore(root);
    const unroutable = await parkInDlq(githubDlq, store, {
      tenantId: null,
      rawPayload: 'x{',
      error: 'no tenant',
    });
    const acmes = await parkInDlq(githubDlq, store, {
      tenantId: 'acme',
      rawPayload: 'x{',
      error: 'acme row',
    });

    expect(await replayGithubDlqEntry(ctx, unroutable)).toMatchObject({
      status: 'parse_error',
      retryCount: 1,
    });
    expect(
      (
        await store.connectorEvents.deadLetters('github', '__unroutable__', {
          id: unroutable,
        })
      )[0]?.retryCount,
    ).toBe(1);
    expect(await replayGithubDlqEntry(ctx, acmes)).toMatchObject({
      status: 'not_found',
      retryCount: 0,
    });
    expect((await store.connectorEvents.deadLetters('github', 'acme', { id: acmes }))[0]?.retryCount).toBe(0);
  });

  const envelope = (installationId: number, repo: string): string =>
    JSON.stringify({
      action: 'opened',
      repository: { full_name: repo },
      installation: { id: installationId },
    });

  function parkEnvelope(
    body: string,
    columns: { installationId: string | null; repoFullName: string | null },
  ): Promise<number> {
    return parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: body,
      error: 'unroutable',
      bucket: 'unroutable',
      eventName: 'issues',
      deliveryId: 'd-1',
      ...columns,
    });
  }

  function recordingHook() {
    const seen: ConnectorContext[] = [];
    const ingestHook: IngestHook = async (hookCtx) => {
      seen.push(hookCtx);
      return { memoryId: parseMemoryId('mem-1') };
    };
    return { ingestHook, seen };
  }

  function routedBy(answer: TenantRoute) {
    const asked: RouteQuery[] = [];
    const route = async (query: RouteQuery): Promise<TenantRoute> => {
      asked.push(query);
      return answer;
    };
    const store = { ...ctx.store, connectorEvents: { ...ctx.store.connectorEvents, route } };
    return { routed: { ...ctx, store }, asked };
  }

  const ACME: TenantRoute = { tenantId: 'acme' };
  const OTHER_INSTALLATION_ONLY: TenantRoute = { tenantId: null, routes: 1 };

  const retryCountOf = async (id: number): Promise<number | undefined> =>
    (await sqliteStore(root).connectorEvents.deadLetters('github', 'default', { id }))[0]?.retryCount;

  it("replays into the tenant today's routes name for the payload's installation, under the caller's actor", async () => {
    const { routed, asked } = routedBy(ACME);
    const id = await parkEnvelope(envelope(42, 'octo/repo'), { installationId: '42', repoFullName: 'octo/repo' });
    const { ingestHook, seen } = recordingHook();

    const result = await replayGithubDlqEntry(routed, id, { ingestHook });

    expect(result).toMatchObject({ ok: true, status: 'replayed', memoryId: 'mem-1' });
    expect(asked).toEqual([{ connector: 'github', installationId: '42', repoFullName: 'octo/repo' }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.tenantId).toBe('acme');
    expect(seen[0]?.actor).toBe(ctx.actor);
  });

  it('routes from the payload, not from the columns a raw park took by regex', async () => {
    const { routed, asked } = routedBy(ACME);
    const id = await parkEnvelope(envelope(42, 'octo/repo'), { installationId: '7', repoFullName: 'fork/repo' });
    const { ingestHook, seen } = recordingHook();

    await replayGithubDlqEntry(routed, id, { ingestHook });

    expect(asked).toEqual([{ connector: 'github', installationId: '42', repoFullName: 'octo/repo' }]);
    expect(seen.map((c) => c.tenantId)).toEqual(['acme']);
  });

  it("leaves a row unroutable when routes exist and none match, naming the payload's installation and repository", async () => {
    const { routed } = routedBy(OTHER_INSTALLATION_ONLY);
    const id = await parkEnvelope(envelope(42, 'octo/repo'), { installationId: '42', repoFullName: 'octo/repo' });
    const { ingestHook, seen } = recordingHook();

    const result = await replayGithubDlqEntry(routed, id, { ingestHook });

    expect(result).toMatchObject({ ok: false, status: 'unroutable', retryCount: 1 });
    expect(result.reason).toContain('42');
    expect(result.reason).toContain('octo/repo');
    expect(seen).toEqual([]);
    expect(await retryCountOf(id)).toBe(1);
  });

  it("replays an unmatched row into the caller's tenant when the unknown-installation fallback is set", async () => {
    const { routed } = routedBy(OTHER_INSTALLATION_ONLY);
    const id = await parkEnvelope(envelope(42, 'octo/repo'), { installationId: '42', repoFullName: 'octo/repo' });
    const { ingestHook, seen } = recordingHook();

    const result = await replayGithubDlqEntry(routed, id, { ingestHook, allowUnknownInstallationFallback: true });

    expect(result).toMatchObject({ ok: true, status: 'replayed' });
    expect(seen.map((c) => c.tenantId)).toEqual(['default']);
  });

  it('answers unroutable on a dry run, not replayed, for a row no route matches', async () => {
    const { routed } = routedBy(OTHER_INSTALLATION_ONLY);
    const id = await parkEnvelope(envelope(42, 'octo/repo'), { installationId: '42', repoFullName: 'octo/repo' });

    const result = await replayGithubDlqEntry(routed, id);

    expect(result).toMatchObject({ ok: false, status: 'unroutable' });
  });

  it.each([
    ['a boolean repository name', { repository: { full_name: true } }],
    ['an empty repository name', { repository: { full_name: '' } }],
    ['an installation id that is an object', { installation: { id: {} } }],
    ['an empty installation id', { installation: { id: '' } }],
  ] as const)(
    'counts a replay of a payload with %s as unhandled, asks the store for no route and ingests nothing',
    async (_label, part) => {
      const { routed, asked } = routedBy(ACME);
      const id = await parkEnvelope(JSON.stringify({ action: 'opened', ...part }), {
        installationId: null,
        repoFullName: null,
      });
      const { ingestHook, seen } = recordingHook();

      const result = await replayGithubDlqEntry(routed, id, { ingestHook });

      expect(result).toMatchObject({ ok: false, status: 'unhandled', retryCount: 1 });
      expect(asked).toEqual([]);
      expect(seen).toEqual([]);
      expect(await retryCountOf(id)).toBe(1);
    },
  );

  it('counts a replay of a payload with a non-string repository name as unhandled on the real store, and ingests nothing', async () => {
    const id = await parkEnvelope(JSON.stringify({ action: 'opened', repository: { full_name: true } }), {
      installationId: null,
      repoFullName: null,
    });
    const { ingestHook, seen } = recordingHook();

    const result = await replayGithubDlqEntry(ctx, id, { ingestHook });

    expect(result).toMatchObject({ ok: false, status: 'unhandled', retryCount: 1 });
    expect(seen).toEqual([]);
    expect(await retryCountOf(id)).toBe(1);
  });
});
