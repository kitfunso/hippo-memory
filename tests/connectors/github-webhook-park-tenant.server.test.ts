import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { serve, type ServerHandle } from '../../src/server.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { listDlq } from '../../src/surface/connectors/dlq.js';
import { githubDlq, replayGithubDlqEntry } from '../../src/surface/connectors/github/dlq.js';
import type { ConnectorContext } from '../../src/surface/connectors/ingest.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { makeRoot } from '../_helpers/make-root.js';
import { jsonAs } from '../_helpers/http-objects-server.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { SECRET, defaultHeaders, issueBody, postWebhook, sign } from '../_helpers/github-webhook-route.js';
import { parseMemoryId, type MemoryId } from '../../src/base/memory/memory-id.js';

describe('POST /v1/connectors/github/events parks in the tenant the delivery routes to', () => {
  let root: string;
  let handle: ServerHandle;

  beforeEach(async () => {
    root = makeRoot('gh-park-tenant');
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', SECRET);
    vi.stubEnv('HIPPO_TENANT', 'host-tenant');
    handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0 });
  });

  afterEach(async () => {
    await handle.stop();
  });

  const rows = (tenantId: string) => listDlq(githubDlq, sqliteStore(root), { tenantId });

  function routeRepo(repoFullName: string, tenantId: string): void {
    const db = openHippoDb(root);
    try {
      db.prepare(`INSERT INTO github_repositories (repo_full_name, tenant_id, added_at) VALUES (?, ?, ?)`).run(
        repoFullName,
        tenantId,
        new Date().toISOString(),
      );
    } finally {
      closeHippoDb(db);
    }
  }

  function routeInstallation(installationId: string, tenantId: string): void {
    const db = openHippoDb(root);
    try {
      db.prepare(`INSERT INTO github_installations (installation_id, tenant_id, added_at) VALUES (?, ?, ?)`).run(
        installationId,
        tenantId,
        new Date().toISOString(),
      );
    } finally {
      closeHippoDb(db);
    }
  }

  function discussionBody(opts: { repoFullName: string; installationId?: number }): string {
    const event: JsonObject = {
      action: 'created',
      discussion: { number: 3, title: 'Idea', body: 'what if', user: { login: 'alice', id: 1 } },
      repository: { full_name: opts.repoFullName, private: false, owner: { login: 'acme' }, name: 'repo' },
      sender: { login: 'alice', id: 1 },
    };
    if (opts.installationId !== undefined) event.installation = { id: opts.installationId };
    return JSON.stringify(event);
  }

  const malformedIssueBody = (): string =>
    JSON.stringify({ ...JSON.parse(issueBody({ installationId: null })), installation: { id: {} } });

  async function parked(body: string, eventName: string, deliveryId: string): Promise<void> {
    const res = await postWebhook(handle.port, body, defaultHeaders(body, eventName, deliveryId));
    expect(res.status).toBe(200);
    expect(await jsonAs<{ ok: boolean; status: string }>(res)).toEqual({ ok: true, status: 'dlq' });
  }

  it('P1. an unhandled event from a routed repository parks in that tenant, which lists and replays it; the host gets nothing', async () => {
    routeRepo('acme/repo', 'tenant-b');

    await parked(discussionBody({ repoFullName: 'acme/repo' }), 'discussion', 'p1');

    const [row, ...rest] = await rows('tenant-b');
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ bucket: 'unhandled', repoFullName: 'acme/repo' });
    expect(await rows('host-tenant')).toEqual([]);

    const seen: string[] = [];
    const ingestHook = async (ctx: ConnectorContext): Promise<{ memoryId: MemoryId }> => {
      seen.push(ctx.tenantId);
      return { memoryId: parseMemoryId('m1') };
    };
    const id = row?.id ?? -1;
    expect(await replayGithubDlqEntry(apiCtx(root, 'host-tenant'), id, { ingestHook })).toMatchObject({
      ok: false,
      status: 'not_found',
    });
    expect(await replayGithubDlqEntry(apiCtx(root, 'tenant-b'), id, { ingestHook })).toMatchObject({
      ok: true,
      status: 'replayed',
      retryCount: 1,
    });
    expect(seen).toEqual(['tenant-b']);
  });

  it('P2. an unhandled event from a routed installation parks in that tenant', async () => {
    routeInstallation('77', 'tenant-b');

    await parked(discussionBody({ repoFullName: 'other/repo', installationId: 77 }), 'discussion', 'p2');

    expect(await rows('tenant-b')).toMatchObject([{ bucket: 'unhandled', installationId: '77' }]);
    expect(await rows('host-tenant')).toEqual([]);
  });

  it('P3. a malformed envelope from a routed repository parks in that tenant; its replay counts one failure there and the host cannot reach it', async () => {
    routeRepo('acme/repo', 'tenant-b');

    await parked(malformedIssueBody(), 'issues', 'p3');

    const [row, ...rest] = await rows('tenant-b');
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ bucket: 'parse_error', error: 'not a GitHub webhook envelope' });
    expect(await rows('host-tenant')).toEqual([]);

    const id = row?.id ?? -1;
    expect(await replayGithubDlqEntry(apiCtx(root, 'host-tenant'), id)).toMatchObject({
      ok: false,
      status: 'not_found',
      retryCount: 0,
    });
    expect(await replayGithubDlqEntry(apiCtx(root, 'tenant-b'), id)).toMatchObject({
      ok: false,
      status: 'unhandled',
      retryCount: 1,
    });
  });

  it('P4. a delivery with no X-GitHub-Delivery header from a routed repository parks in that tenant', async () => {
    routeRepo('acme/repo', 'tenant-b');

    const body = issueBody({ installationId: null });
    const res = await postWebhook(handle.port, body, {
      'x-hub-signature-256': sign(body),
      'x-github-event': 'issues',
    });
    expect(await jsonAs<{ ok: boolean; status: string }>(res)).toEqual({ ok: true, status: 'dlq' });

    expect(await rows('tenant-b')).toMatchObject([{ error: 'missing X-GitHub-Delivery header' }]);
    expect(await rows('host-tenant')).toEqual([]);
  });

  it('P5. an unhandled event that routes nowhere parks unassigned on an install with route rows; no tenant lists it', async () => {
    routeRepo('globex/other', 'tenant-b');

    await parked(discussionBody({ repoFullName: 'acme/repo' }), 'discussion', 'p5');

    expect(await rows('__unroutable__')).toHaveLength(1);
    expect(await rows('tenant-b')).toEqual([]);
    expect(await rows('host-tenant')).toEqual([]);
  });

  it('P8. an unhandled event that routes nowhere parks in the host tenant when GITHUB_ALLOW_UNKNOWN_INSTALLATION_FALLBACK is set', async () => {
    routeRepo('globex/other', 'tenant-b');
    vi.stubEnv('GITHUB_ALLOW_UNKNOWN_INSTALLATION_FALLBACK', 'true');

    await parked(discussionBody({ repoFullName: 'acme/repo' }), 'discussion', 'p8');

    expect(await rows('host-tenant')).toHaveLength(1);
    expect(await rows('__unroutable__')).toEqual([]);
    expect(await rows('tenant-b')).toEqual([]);
  });

  it('P9. the top-level repository routes a parked delivery, not a nested full_name that comes first in the text', async () => {
    routeRepo('globex/fork', 'tenant-c');
    routeRepo('acme/repo', 'tenant-b');
    const body = JSON.stringify({
      action: 'created',
      forkee: { full_name: 'globex/fork' },
      repository: { full_name: 'acme/repo', private: false, owner: { login: 'acme' }, name: 'repo' },
      sender: { login: 'alice', id: 1 },
    });

    await parked(body, 'fork', 'p9');

    expect(await rows('tenant-b')).toHaveLength(1);
    expect(await rows('tenant-c')).toEqual([]);
    expect(await rows('host-tenant')).toEqual([]);
  });

  it('P6. a body that is not JSON parks unassigned on an install with route rows, even when its text names a routed repository, and keeps that name for triage', async () => {
    routeRepo('acme/repo', 'tenant-b');

    await parked('{"repository":{"full_name":"acme/repo"', 'issues', 'p6');

    expect(await rows('__unroutable__')).toMatchObject([{ error: 'invalid JSON', repoFullName: 'acme/repo' }]);
    expect(await rows('tenant-b')).toEqual([]);
    expect(await rows('host-tenant')).toEqual([]);
  });

  it('P7. a body that is not JSON on an install with no route rows parks in the host tenant', async () => {
    await parked('{"repository":{"full_name":"acme/repo"', 'issues', 'p7');

    expect(await rows('host-tenant')).toMatchObject([{ error: 'invalid JSON' }]);
    expect(await rows('__unroutable__')).toEqual([]);
  });
});
