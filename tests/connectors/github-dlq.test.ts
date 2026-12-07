import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parkInDlq } from '../../src/surface/connectors/dlq.js';
import { githubDlq, replayGithubDlqEntry } from '../../src/surface/connectors/github/dlq.js';
import type { RouteQuery, TenantRoute } from '../../src/base/ports/store/connectors.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, pick } from '../_helpers/property.js';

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

  function routedBy(answer: TenantRoute) {
    const asked: RouteQuery[] = [];
    const route = async (query: RouteQuery): Promise<TenantRoute> => {
      asked.push(query);
      return answer;
    };
    const store = { ...ctx.store, connectorEvents: { ...ctx.store.connectorEvents, route } };
    return { routed: { ...ctx, store }, asked };
  }
  const OTHER_INSTALLATION_ONLY: TenantRoute = { tenantId: null, routes: 1 };

  it('answers unroutable on a dry run, not replayed, for a row no route matches', async () => {
    const { routed } = routedBy(OTHER_INSTALLATION_ONLY);
    const id = await parkEnvelope(envelope(42, 'octo/repo'), { installationId: '42', repoFullName: 'octo/repo' });

    const result = await replayGithubDlqEntry(routed, id);

    expect(result).toMatchObject({ ok: false, status: 'unroutable' });
  });
});
