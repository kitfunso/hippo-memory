import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { serve, type ServerHandle } from '../../src/server.js';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { jsonAs } from '../_helpers/http-objects-server.js';
import {
  SECRET,
  defaultHeaders,
  issueBody,
  issueCommentBody,
  postWebhook,
  prReviewCommentBody,
  pullRequestBody,
  queryOne,
  sign,
} from '../_helpers/github-webhook-route.js';
import { githubTrustedUserIds } from '../../src/surface/connectors/github/webhook.js';
import { replayGithubDlqEntry } from '../../src/surface/connectors/github/dlq.js';
import { shareToGlobal } from '../../src/api/index.js';
import type { JsonObject } from '../../src/base/util/json.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import {
  breakWritesAndFreeing,
  holdCount,
  mendWritesAndFreeing,
  plantHold,
  rowCount,
} from '../_helpers/delivery-hold-triggers.js';
import { parseMemoryId, type MemoryId } from '../../src/base/memory/memory-id.js';
import { both, forAll, int, pick } from '../_helpers/property.js';

describe('POST /v1/connectors/github/events', () => {
  let root: string;
  let home: string;
  let handle: ServerHandle;

  beforeEach(async () => {
    root = makeRoot('gh-route');
    home = makeRoot('gh-route-global');
    vi.stubEnv('HIPPO_HOME', home);
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', SECRET);
    handle = await serve({ hippoRoot: root, host: '127.0.0.1', port: 0 });
  });

  afterEach(async () => {
    await handle.stop();
  });

  it('1. valid signature + issues.opened → 200, memory ingested', async () => {
    const body = issueBody();
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-1'));
    expect(res.status).toBe(200);
    const json = await jsonAs<{ ok: boolean; status: string; memoryId: string }>(res);
    expect(json.ok).toBe(true);
    expect(json.status).toBe('ingested');

    const entries = loadAllEntries(root, 'default');
    const ghRow = entries.find((e) => e.tags.includes('source:github') && e.kind === 'raw');
    expect(ghRow?.artifactRef).toBe('github://acme/repo/issue/42');
  });

  it('2. valid signature + issue_comment.created → 200, memory ingested', async () => {
    const body = issueCommentBody('created');
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'issue_comment', 'd-2'));
    expect(res.status).toBe(200);
    const entries = loadAllEntries(root, 'default');
    const ghRow = entries.find((e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/issue/42/comment/999');
    expect(ghRow?.artifactRef).toBe('github://acme/repo/issue/42/comment/999');
  });

  it('3. valid signature + pull_request.opened → 200, memory ingested', async () => {
    const body = pullRequestBody();
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'pull_request', 'd-3'));
    expect(res.status).toBe(200);
    const entries = loadAllEntries(root, 'default');
    const ghRow = entries.find((e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/pull/7');
    expect(ghRow?.artifactRef).toBe('github://acme/repo/pull/7');
  });

  it('4. valid signature + pull_request_review_comment.created → 200, memory ingested', async () => {
    const body = prReviewCommentBody('created');
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'pull_request_review_comment', 'd-4'));
    expect(res.status).toBe(200);
    const entries = loadAllEntries(root, 'default');
    const ghRow = entries.find(
      (e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/pull/7/review_comment/12345',
    );
    expect(ghRow?.artifactRef).toBe('github://acme/repo/pull/7/review_comment/12345');
  });

  it('5. bad signature → 401', async () => {
    const body = issueBody();
    const res = await postWebhook(handle.port, body, {
      'x-hub-signature-256': 'sha256=deadbeef',
      'x-github-event': 'issues',
      'x-github-delivery': 'd-5',
    });
    expect(res.status).toBe(401);
  });

  it('6. missing x-hub-signature-256 header → 401', async () => {
    const body = issueBody();
    const res = await postWebhook(handle.port, body, {
      'x-github-event': 'issues',
      'x-github-delivery': 'd-6',
    });
    expect(res.status).toBe(401);
  });

  it('7. missing GITHUB_WEBHOOK_SECRET env → 404', async () => {
    vi.stubEnv('GITHUB_WEBHOOK_SECRET', undefined);
    try {
      const body = '{}';
      const res = await postWebhook(handle.port, body, {
        'x-hub-signature-256': 'sha256=anything',
        'x-github-event': 'ping',
        'x-github-delivery': 'd-7',
      });
      expect(res.status).toBe(404);
    } finally {
      vi.stubEnv('GITHUB_WEBHOOK_SECRET', SECRET);
    }
  });

  it('8. ping event → 200 with {pong: true}, no memory', async () => {
    const body = JSON.stringify({ zen: 'Speak like a human.', hook_id: 1 });
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'ping', 'd-8'));
    expect(res.status).toBe(200);
    const json = await jsonAs<{ pong: boolean }>(res);
    expect(json.pong).toBe(true);
    const entries = loadAllEntries(root, 'default');
    expect(entries.filter((e) => e.tags.includes('source:github')).length).toBe(0);
  });

  it('9. issue_comment.deleted → archives previously-ingested comment', async () => {
    // First, ingest a comment.
    const createBody = issueCommentBody('created');
    const createRes = await postWebhook(handle.port, createBody, defaultHeaders(createBody, 'issue_comment', 'd-9a'));
    expect(createRes.status).toBe(200);
    const beforeRaws = loadAllEntries(root, 'default').filter(
      (e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/issue/42/comment/999',
    );
    expect(beforeRaws.length).toBe(1);

    // Now delete it.
    const delBody = issueCommentBody('deleted');
    const delRes = await postWebhook(handle.port, delBody, defaultHeaders(delBody, 'issue_comment', 'd-9b'));
    expect(delRes.status).toBe(200);
    const json = await jsonAs<{ ok: boolean; status: string; archivedCount: number }>(delRes);
    expect(json.status).toBe('archived');
    expect(json.archivedCount).toBe(1);

    const afterRaws = loadAllEntries(root, 'default').filter(
      (e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/issue/42/comment/999',
    );
    expect(afterRaws.length).toBe(0);
  });

  it('9b. issue_comment.deleted and an issue edit take the copies in the global store', async () => {
    const send = async (event: string, body: string, delivery: string) =>
      jsonAs<{ status: string }>(await postWebhook(handle.port, body, defaultHeaders(body, event, delivery)));
    await send('issue_comment', issueCommentBody('created'), 'd-9c');
    await send('issues', issueBody(), 'd-9d');
    const ctx = apiCtx(root);
    for (const row of loadAllEntries(root, 'default')) await shareToGlobal(ctx, parseMemoryId(row.id), { force: true });
    expect(loadAllEntries(home, 'default')).toHaveLength(2);

    expect(await send('issue_comment', issueCommentBody('deleted'), 'd-9e')).toMatchObject({ status: 'archived' });
    expect(loadAllEntries(home, 'default').map((row) => row.content)).toEqual(['Bug\n\nbroken']);

    const edited = issueBody({ action: 'edited' }).replace('"broken"', '"works","updated_at":"2030-01-01T00:00:00Z"');
    expect(await send('issues', edited, 'd-9f')).toMatchObject({ status: 'ingested' });
    expect(loadAllEntries(home, 'default')).toEqual([]);
  });

  it.each([
    ['installation', `INSERT INTO github_installations (installation_id, tenant_id, added_at) VALUES (?, ?, ?)`, '77'],
    [
      'repository',
      `INSERT INTO github_repositories (repo_full_name, tenant_id, added_at) VALUES (?, ?, ?)`,
      'acme/repo',
    ],
  ])(
    '10. unknown installation in an install routed by %s rows alone → DLQ unroutable + 200',
    async (_kind, insert, key) => {
      const db = openHippoDb(root);
      try {
        db.prepare(insert).run(key, 'tenant-other', new Date().toISOString());
      } finally {
        closeHippoDb(db);
      }

      const body = issueBody({ installationId: 12345 }); // unknown
      const res = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-10'));
      expect(res.status).toBe(200);
      const json = await jsonAs<{ status: string }>(res);
      expect(json.status).toBe('dlq');

      const db2 = openHippoDb(root);
      try {
        const row = queryOne<{ bucket: string; tenant_id: string }>(
          db2,
          `SELECT bucket, tenant_id FROM github_dlq ORDER BY id DESC LIMIT 1`,
        );
        expect(row).toEqual({ bucket: 'unroutable', tenant_id: '__unroutable__' });
      } finally {
        closeHippoDb(db2);
      }
    },
  );

  it('11. PAT-mode webhook with no repo mapping → DLQ unroutable + 200', async () => {
    // Seed github_installations non-empty so PAT-mode falls through to repo lookup.
    const db = openHippoDb(root);
    try {
      db.prepare(`INSERT INTO github_installations (installation_id, tenant_id, added_at) VALUES (?, ?, ?)`).run(
        '77',
        'tenant-other',
        new Date().toISOString(),
      );
    } finally {
      closeHippoDb(db);
    }

    const body = issueBody({ installationId: null, repoFullName: 'unknown/repo' });
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-11'));
    expect(res.status).toBe(200);
    const json = await jsonAs<{ status: string }>(res);
    expect(json.status).toBe('dlq');

    const db2 = openHippoDb(root);
    try {
      const row = queryOne<{ bucket: string }>(db2, `SELECT bucket FROM github_dlq ORDER BY id DESC LIMIT 1`);
      expect(row.bucket).toBe('unroutable');
    } finally {
      closeHippoDb(db2);
    }
  });

  it('12. PAT-mode webhook with repo mapping → ingested under mapped tenant', async () => {
    // Seed both routing tables: installations is non-empty (forces multi-tenant
    // mode) and repositories has a mapping for the inbound repo.
    const db = openHippoDb(root);
    try {
      db.prepare(`INSERT INTO github_installations (installation_id, tenant_id, added_at) VALUES (?, ?, ?)`).run(
        '77',
        'tenant-other',
        new Date().toISOString(),
      );
      db.prepare(`INSERT INTO github_repositories (repo_full_name, tenant_id, added_at) VALUES (?, ?, ?)`).run(
        'acme/repo',
        'tenant-a',
        new Date().toISOString(),
      );
    } finally {
      closeHippoDb(db);
    }

    const body = issueBody({ installationId: null });
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-12'));
    expect(res.status).toBe(200);
    const json = await jsonAs<{ status: string }>(res);
    expect(json.status).toBe('ingested');

    const db2 = openHippoDb(root);
    try {
      const row = queryOne<{ tenant_id: string }>(
        db2,
        `SELECT tenant_id FROM memories WHERE artifact_ref = 'github://acme/repo/issue/42' AND kind = 'raw'`,
      );
      expect(row.tenant_id).toBe('tenant-a');
    } finally {
      closeHippoDb(db2);
    }
  });

  it('13. JSON parse error with valid signature → DLQ parse_error + 200', async () => {
    const body = 'not-json';
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-13'));
    expect(res.status).toBe(200);
    const json = await jsonAs<{ status: string }>(res);
    expect(json.status).toBe('dlq');

    const db = openHippoDb(root);
    try {
      const row = queryOne<{ bucket: string }>(db, `SELECT bucket FROM github_dlq ORDER BY id DESC LIMIT 1`);
      expect(row.bucket).toBe('parse_error');
    } finally {
      closeHippoDb(db);
    }
  });

  const issueEventWith = (part: JsonObject): string =>
    JSON.stringify({
      action: 'opened',
      issue: {
        number: 42,
        title: 'Bug',
        body: 'broken',
        user: { login: 'alice', id: 1 },
        author_association: 'MEMBER',
      },
      repository: { full_name: 'acme/repo', private: false, owner: { login: 'acme' }, name: 'repo' },
      sender: { login: 'alice', id: 1 },
      ...part,
    });

  const githubRefs = (): (string | null)[] =>
    ['default', 'tenant-a'].flatMap((tenant) =>
      loadAllEntries(root, tenant)
        .filter((e) => e.tags.includes('source:github'))
        .map((e) => e.artifactRef),
    );

  async function parkedAsNotAnEnvelope(part: JsonObject, deliveryId: string): Promise<number> {
    const body = issueEventWith(part);
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', deliveryId));
    expect(res.status).toBe(200);
    expect(await jsonAs<{ ok: boolean; status: string }>(res)).toEqual({ ok: true, status: 'dlq' });
    const db = openHippoDb(root);
    try {
      const row = queryOne<{ id: number; bucket: string; error: string; retry_count: number }>(
        db,
        `SELECT id, bucket, error, retry_count FROM github_dlq ORDER BY id DESC LIMIT 1`,
      );
      expect(row).toMatchObject({ bucket: 'parse_error', error: 'not a GitHub webhook envelope', retry_count: 0 });
      return row.id;
    } finally {
      closeHippoDb(db);
    }
  }

  async function replayCountsOneFailure(id: number, tenant = 'default'): Promise<void> {
    const ingested: string[] = [];
    const ingestHook = async (): Promise<{ memoryId: MemoryId }> => {
      ingested.push('ran');
      return { memoryId: parseMemoryId('m1') };
    };

    const result = await replayGithubDlqEntry(apiCtx(root, tenant), id, { ingestHook });

    expect(result).toMatchObject({ ok: false, status: 'unhandled', retryCount: 1 });
    expect(ingested).toEqual([]);
    expect(githubRefs()).toEqual([]);
  }

  it('13b. an installation id that is an object parks as parse_error on an install that routes the repository, ingests nothing, and a replay counts one failure', async () => {
    const db = openHippoDb(root);
    try {
      db.prepare(`INSERT INTO github_repositories (repo_full_name, tenant_id, added_at) VALUES (?, ?, ?)`).run(
        'acme/repo',
        'tenant-a',
        new Date().toISOString(),
      );
    } finally {
      closeHippoDb(db);
    }

    const id = await parkedAsNotAnEnvelope({ installation: { id: {} } }, 'd-13b');

    expect(githubRefs()).toEqual([]);
    await replayCountsOneFailure(id, 'tenant-a');
  });

  it('13c. a repository name that is not a string parks as parse_error on a store with no routes, stores no github://true/ ref, and a replay counts one failure', async () => {
    const id = await parkedAsNotAnEnvelope(
      { repository: { full_name: true, private: false, owner: { login: 'acme' }, name: 'repo' } },
      'd-13c',
    );

    expect(githubRefs().filter((ref) => ref?.startsWith('github://true/'))).toEqual([]);
    expect(githubRefs()).toEqual([]);
    await replayCountsOneFailure(id);
  });

  it('14. the same signed body resent under a fresh delivery id is refused with 409 and adds no row', async () => {
    const body = issueBody();
    const res1 = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-14a'));
    expect(res1.status).toBe(200);
    expect((await jsonAs<{ status: string }>(res1)).status).toBe('ingested');

    const res2 = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-14b-DIFFERENT-UUID'));
    expect({ status: res2.status, body: await res2.json() }).toEqual({
      status: 409,
      body: { error: 'duplicate X-GitHub-Delivery' },
    });

    const rows = loadAllEntries(root, 'default').filter(
      (e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/issue/42',
    );
    expect(rows.length).toBe(1);
  });

  it('14b. a signed body is accepted once however many delivery ids carry it; a different signed body passes', async () => {
    const issueRows = () =>
      loadAllEntries(root, 'default').filter(
        (e) => e.kind === 'raw' && e.artifactRef?.startsWith('github://acme/repo/issue/'),
      );
    const first = issueBody({ number: 50 });
    expect((await postWebhook(handle.port, first, defaultHeaders(first, 'issues', 'd-replay'))).status).toBe(200);

    for (const id of ['d-replay', 'd-replay-2']) {
      const replay = await postWebhook(handle.port, first, defaultHeaders(first, 'issues', id));
      expect({ status: replay.status, body: await replay.json() }).toEqual({
        status: 409,
        body: { error: 'duplicate X-GitHub-Delivery' },
      });
    }
    expect(issueRows().map((e) => e.artifactRef)).toEqual(['github://acme/repo/issue/50']);

    const other = issueBody({ number: 51 });
    const fresh = await postWebhook(handle.port, other, defaultHeaders(other, 'issues', 'd-replay'));
    expect({ status: fresh.status, status_field: (await jsonAs<{ status: string }>(fresh)).status }).toEqual({
      status: 200,
      status_field: 'ingested',
    });
    expect(
      issueRows()
        .map((e) => e.artifactRef)
        .sort(),
    ).toEqual(['github://acme/repo/issue/50', 'github://acme/repo/issue/51']);
  });

  it('14c. holds a signature past any time the event log could drop its idempotency key, which it never does', async () => {
    const body = issueBody({ number: 52 });
    expect((await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-14c'))).status).toBe(200);
    const db = openHippoDb(root);
    try {
      const hold = queryOne<{ value: string }>(
        db,
        `SELECT value FROM meta WHERE key = 'delivery_hold:github:${sign(body)}'`,
      );
      expect(Number(hold.value) - Date.now()).toBeGreaterThan(99 * 365 * 24 * 60 * 60 * 1000);
    } finally {
      closeHippoDb(db);
    }
  });

  it('14d.the same delivery replayed after a restart is refused with 409, since the hold lives in the store, and adds no rows', async () => {
    const issueRows = () =>
      loadAllEntries(root, 'default').filter(
        (e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/issue/53',
      );
    const body = issueBody({ number: 53 });
    expect(
      (
        await jsonAs<{ status: string }>(
          await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-restart')),
        )
      ).status,
    ).toBe('ingested');
    await handle.stop();
    // A fresh module graph is a fresh process's memory; only the store's hold can still know d-restart.
    vi.resetModules();
    const restarted: typeof import('../../src/server.js') = await import('../../src/server.js');
    handle = await restarted.serve({ hippoRoot: root, host: '127.0.0.1', port: 0 });
    const replay = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-restart'));
    expect({ status: replay.status, body: await replay.json() }).toEqual({
      status: 409,
      body: { error: 'duplicate X-GitHub-Delivery' },
    });
    expect(issueRows()).toHaveLength(1);
  });

  it('14e. a failed write holds nothing, even when the hold could not be freed, so a redelivery lands', async () => {
    const body = issueBody({ number: 54 });
    const rows = () =>
      loadAllEntries(root, 'default').filter(
        (e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/issue/54',
      );
    breakWritesAndFreeing(root, 'github_event_log');
    expect((await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-14e-a'))).status).toBe(500);
    expect(holdCount(root, `github:${sign(body)}`)).toBe(0);
    expect(rows()).toHaveLength(0);

    mendWritesAndFreeing(root, 'github_event_log');
    const again = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-14e-b'));
    expect((await jsonAs<{ status: string }>(again)).status).toBe('ingested');
    expect(rows()).toHaveLength(1);
    expect(holdCount(root, `github:${sign(body)}`)).toBe(1);
  });

  it('14f. a ping holds its signature, so the same ping body under a new delivery id is refused with 409', async () => {
    const body = JSON.stringify({ zen: 'Speak like a human.', hook_id: 1 });
    expect((await postWebhook(handle.port, body, defaultHeaders(body, 'ping', 'd-14f-a'))).status).toBe(200);
    const again = await postWebhook(handle.port, body, defaultHeaders(body, 'ping', 'd-14f-b'));
    expect({ status: again.status, body: await again.json() }).toEqual({
      status: 409,
      body: { error: 'duplicate X-GitHub-Delivery' },
    });
  });

  it('14g. a body whose hold is taken is refused with 409 and writes no row and no log row', async () => {
    const body = issueBody({ number: 56 });
    plantHold(root, `github:${sign(body)}`, Date.now() + 60_000);
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-14g'));
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 409,
      body: { error: 'duplicate X-GitHub-Delivery' },
    });
    const rows = loadAllEntries(root, 'default').filter(
      (e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/issue/56',
    );
    expect([rows.length, rowCount(root, 'github_event_log')]).toEqual([0, 0]);
  });

  it('14h. a failed comment deletion holds nothing and keeps the comment, so the redelivery archives it', async () => {
    const comments = () =>
      loadAllEntries(root, 'default').filter(
        (e) => e.kind === 'raw' && e.artifactRef === 'github://acme/repo/issue/42/comment/999',
      );
    const created = issueCommentBody('created');
    expect((await postWebhook(handle.port, created, defaultHeaders(created, 'issue_comment', 'd-14h-a'))).status).toBe(
      200,
    );

    const deleted = issueCommentBody('deleted');
    breakWritesAndFreeing(root, 'github_event_log');
    expect((await postWebhook(handle.port, deleted, defaultHeaders(deleted, 'issue_comment', 'd-14h-b'))).status).toBe(
      500,
    );
    expect(holdCount(root, `github:${sign(deleted)}`)).toBe(0);
    expect(comments()).toHaveLength(1);

    mendWritesAndFreeing(root, 'github_event_log');
    const again = await postWebhook(handle.port, deleted, defaultHeaders(deleted, 'issue_comment', 'd-14h-c'));
    expect(await again.json()).toEqual({ ok: true, status: 'archived', archivedCount: 1 });
    expect(comments()).toHaveLength(0);
    expect(holdCount(root, `github:${sign(deleted)}`)).toBe(1);
  });

  it('14i. a delivery whose write fails holds nothing, whichever write fails and however often, so the redelivery lands once', async () => {
    const kinds = [
      { table: 'github_event_log', body: (n: number) => issueBody({ number: 600 + n }) },
      { table: 'memories', body: (n: number) => issueBody({ number: 600 + n }) },
      { table: 'github_dlq', body: (n: number) => `not-json-${n}` },
    ];
    let next = 0;
    await forAll(0xd1001, 6, both(pick(kinds), int(1, 3)), async ([kind, failures]) => {
      const n = next++;
      const body = kind.body(n);
      const send = async (delivery: string): Promise<string> => {
        const res = await postWebhook(handle.port, body, defaultHeaders(body, 'issues', delivery));
        const reply = await jsonAs<{ status?: string }>(res);
        return `${res.status} ${reply.status ?? 'refused'} with ${holdCount(root, `github:${sign(body)}`)} holds`;
      };
      const tries: string[] = [];
      breakWritesAndFreeing(root, kind.table);
      try {
        for (let i = 0; i < failures; i++) tries.push(await send(`d-14i-${n}-${i}`));
      } finally {
        mendWritesAndFreeing(root, kind.table);
      }
      const landed = await send(`d-14i-${n}-again`);
      expect([...tries, landed.replace(/ (ingested|dlq) /, ' stored ')].join(', ')).toBe(
        [...Array<string>(failures).fill('500 refused with 0 holds'), '200 stored with 1 holds'].join(', '),
      );
    });
  });

  it('14c. a bad signature never claims a delivery id, so the signed delivery under that id still lands', async () => {
    const body = issueBody({ number: 52 });
    const forged = await postWebhook(handle.port, body, {
      ...defaultHeaders(body, 'issues', 'd-forged-first'),
      'x-hub-signature-256': 'sha256=deadbeef',
    });
    expect(forged.status).toBe(401);
    expect((await postWebhook(handle.port, body, defaultHeaders(body, 'issues', 'd-forged-first'))).status).toBe(200);
  });

  it('15. unhandled event type with valid signature → DLQ unhandled + 200', async () => {
    const body = JSON.stringify({
      action: 'created',
      discussion: { number: 1 },
      repository: { full_name: 'acme/repo', owner: { login: 'acme' }, name: 'repo' },
    });
    const res = await postWebhook(handle.port, body, defaultHeaders(body, 'discussion', 'd-15'));
    expect(res.status).toBe(200);
    const json = await jsonAs<{ status: string }>(res);
    expect(json.status).toBe('dlq');

    const db = openHippoDb(root);
    try {
      const row = queryOne<{ bucket: string }>(db, `SELECT bucket FROM github_dlq ORDER BY id DESC LIMIT 1`);
      expect(row.bucket).toBe('unhandled');
    } finally {
      closeHippoDb(db);
    }
  });

  const liveRefs = (): string[] =>
    loadAllEntries(root, 'default')
      .flatMap((e) => (e.kind === 'raw' && e.artifactRef ? [e.artifactRef] : []))
      .sort();
  const deliver = async (body: string, event: string, id: string, extra: Record<string, string> = {}) => {
    const res = await postWebhook(handle.port, body, { ...defaultHeaders(body, event, id), ...extra });
    expect(res.status).toBe(200);
    return res;
  };
  const commentOn = (issue: number, comment: number): string =>
    issueCommentBody('created').replace('"number":42', `"number":${issue}`).replace('"id":999', `"id":${comment}`);

  it('16. issues.deleted → the issue and its comments go, and no other issue', async () => {
    // 420 starts with 42, so a match on the text alone would take it too.
    await deliver(issueBody(), 'issues', 'd-16a');
    await deliver(issueBody({ number: 420 }), 'issues', 'd-16b');
    await deliver(commentOn(42, 1), 'issue_comment', 'd-16c');
    await deliver(commentOn(420, 2), 'issue_comment', 'd-16d');
    const res = await deliver(issueBody({ action: 'deleted' }), 'issues', 'd-16e');
    expect(await jsonAs<object>(res)).toEqual({ ok: true, status: 'archived', archivedCount: 2 });
    expect(liveRefs()).toEqual(['github://acme/repo/issue/420', 'github://acme/repo/issue/420/comment/2']);
  });

  it('16b. a deleted GHES issue takes its comment that was stored with no host in its address', async () => {
    await deliver(commentOn(42, 1), 'issue_comment', 'd-16f');
    vi.stubEnv('GITHUB_ENTERPRISE_URL', 'https://ghes.example.com');
    vi.stubEnv('GITHUB_ENTERPRISE_BARE_REFS_HOST', 'ghes.example.com');
    const host = { 'x-github-enterprise-host': 'ghes.example.com' };
    await deliver(issueBody({ action: 'deleted' }), 'issues', 'd-16g', host);
    expect(liveRefs()).toEqual([]);
  });

  it('16c. a delivery from the wrong server parks with no tenant', async () => {
    vi.stubEnv('GITHUB_ENTERPRISE_URL', 'https://ghes.example.com');
    await deliver(issueBody(), 'issues', 'd-16h', { 'x-github-enterprise-host': 'other.example.com' });
    const db = openHippoDb(root);
    try {
      const row = queryOne<Record<string, string>>(db, 'SELECT bucket, tenant_id FROM github_dlq');
      expect({ ...row }).toEqual({ bucket: 'host_mismatch', tenant_id: '__unroutable__' });
    } finally {
      closeHippoDb(db);
    }
  });

  it('17. pull_request_review_comment.deleted → archives the previously-ingested review comment', async () => {
    const artifactRef = 'github://acme/repo/pull/7/review_comment/12345';
    const liveRaws = () =>
      loadAllEntries(root, 'default').filter((e) => e.kind === 'raw' && e.artifactRef === artifactRef);
    const createBody = prReviewCommentBody('created');
    const createRes = await postWebhook(
      handle.port,
      createBody,
      defaultHeaders(createBody, 'pull_request_review_comment', 'd-17a'),
    );
    expect(createRes.status).toBe(200);
    expect(liveRaws().length).toBe(1);

    const delBody = prReviewCommentBody('deleted');
    const delRes = await postWebhook(
      handle.port,
      delBody,
      defaultHeaders(delBody, 'pull_request_review_comment', 'd-17b'),
    );
    expect(delRes.status).toBe(200);
    expect(await jsonAs<{ ok: boolean; status: string; archivedCount: number }>(delRes)).toEqual({
      ok: true,
      status: 'archived',
      archivedCount: 1,
    });
    expect(liveRaws().length).toBe(0);

    // Nothing was parked: the delete was handled, not left for an operator.
    const db = openHippoDb(root);
    try {
      expect(queryOne<{ n: number }>(db, `SELECT COUNT(*) AS n FROM github_dlq`).n).toBe(0);
    } finally {
      closeHippoDb(db);
    }
  });

  it('18. an X-GitHub-Enterprise-Host header with GITHUB_ENTERPRISE_URL unset still ingests under github.com keys', async () => {
    const body = issueBody();
    const res = await postWebhook(handle.port, body, {
      ...defaultHeaders(body, 'issues', 'd-18'),
      'x-github-enterprise-host': 'ghes.example.com',
    });
    expect(await jsonAs<{ status: string }>(res)).toMatchObject({ status: 'ingested' });

    const row = loadAllEntries(root, 'default').find((e) => e.tags.includes('source:github') && e.kind === 'raw');
    expect(row?.artifactRef).toBe('github://acme/repo/issue/42');
    expect(row?.tags).toContain('repo:acme/repo');
    const db = openHippoDb(root);
    try {
      expect(queryOne<{ n: number }>(db, `SELECT COUNT(*) AS n FROM github_dlq`).n).toBe(0);
    } finally {
      closeHippoDb(db);
    }
  });
  it('19. a comment from a listed user id is kept live; once the id leaves the list the same author is held', async () => {
    const commentBody = (id: number, text: string): string =>
      JSON.stringify({
        action: 'created',
        issue: { number: 42 },
        comment: {
          id,
          body: text,
          user: { login: 'erin', id: 5 },
          author_association: 'CONTRIBUTOR',
        },
        repository: {
          full_name: 'acme/repo',
          html_url: 'https://github.com/acme/repo',
          private: false,
          owner: { login: 'acme' },
          name: 'repo',
        },
        sender: { login: 'erin', id: 5 },
        installation: { id: 99 },
      });
    const scopeOf = (commentId: number) =>
      loadAllEntries(root, 'default').find(
        (e) => e.artifactRef === `github://acme/repo/issue/42/comment/${String(commentId)}`,
      )?.scope;

    vi.stubEnv('GITHUB_TRUSTED_USER_IDS', ' 5 , ,6 ');
    const first = commentBody(2001, 'I can repro on arm64');
    expect((await postWebhook(handle.port, first, defaultHeaders(first, 'issue_comment', 'd-18a'))).status).toBe(200);
    expect(scopeOf(2001)).toBe('github:public:acme/repo');

    vi.stubEnv('GITHUB_TRUSTED_USER_IDS', '6');
    const second = commentBody(2002, 'Still repros on arm64');
    expect((await postWebhook(handle.port, second, defaultHeaders(second, 'issue_comment', 'd-18b'))).status).toBe(200);
    expect(scopeOf(2002)).toBe('quarantine:private:github:public:acme/repo');
  });
});

describe('githubTrustedUserIds', () => {
  it('reads numeric ids, trims them and drops blank entries; unset is an empty list', () => {
    vi.stubEnv('GITHUB_TRUSTED_USER_IDS', ' 5, ,1234567 ');
    expect([...githubTrustedUserIds()].sort((x, y) => x - y)).toEqual([5, 1234567]);

    vi.stubEnv('GITHUB_TRUSTED_USER_IDS', undefined);
    expect(githubTrustedUserIds().size).toBe(0);
  });

  it('refuses a login, or a login:id pair, and names the command that gets an id', () => {
    vi.stubEnv('GITHUB_TRUSTED_USER_IDS', '5,alice');
    expect(() => githubTrustedUserIds()).toThrow(/entry 2/);
    expect(() => githubTrustedUserIds()).toThrow(/gh api users\/<login> --jq \.id/);

    vi.stubEnv('GITHUB_TRUSTED_USER_IDS', 'alice:5');
    expect(() => githubTrustedUserIds()).toThrow(/GITHUB_TRUSTED_USER_IDS/);
  });

  it('never prints an entry, such as a token pasted into the wrong variable', () => {
    const pasted = `ghp_${'x'.repeat(36)}`;
    vi.stubEnv('GITHUB_TRUSTED_USER_IDS', `5,${pasted}`);

    expect(pasted).toHaveLength(40);
    let message = '';
    try {
      githubTrustedUserIds();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('not numeric GitHub user ids: entry 2;');
    expect(message).not.toContain(pasted);
  });

  it('counts entry positions before blank entries are dropped and never prints a hex secret', () => {
    const secret = '0123456789abcdef0123456789abcdef';
    vi.stubEnv('GITHUB_TRUSTED_USER_IDS', `5,,${secret}`);

    let message = '';
    try {
      githubTrustedUserIds();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('entry 3');
    expect(message).not.toContain(secret);
  });

  it('keeps hippo serve from starting on a bad entry', async () => {
    vi.stubEnv('GITHUB_TRUSTED_USER_IDS', 'alice');

    const started = await serve({
      hippoRoot: makeRoot('trusted-ids-bad'),
      host: '127.0.0.1',
      port: 0,
    }).then(
      async (handle) => {
        await handle.stop();
        return true;
      },
      (err: Error) => err,
    );

    expect(started).toBeInstanceOf(Error);
    expect(String(started)).toMatch(/GITHUB_TRUSTED_USER_IDS/);
  });
});
