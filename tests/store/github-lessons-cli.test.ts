import { createHmac, generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import { parkInDlq } from '../../src/surface/connectors/dlq.js';
import { githubDlq } from '../../src/surface/connectors/github/dlq.js';
import { ingestEvent } from '../../src/surface/connectors/github/ingest.js';
import type { GitHubIssueEvent } from '../../src/surface/connectors/github/types.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { SECRET, issueBody, issueCommentBody, sign } from '../_helpers/github-webhook-route.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import {
  startFakeGitHub,
  type FakeCommits,
  type FakeGitHub,
  type FakeStreams,
} from '../_helpers/fake-github-server.js';
import { makeStore } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

const REPO = 'acme/demo';
const SINCE = '2026-11-01T00:00:00.000Z';
const R = '1'.repeat(40);
const S = 'a'.repeat(40);
const REVERT_MESSAGE = `Revert "Add cache layer"\n\nThis reverts commit ${S}.`;
const REVERT_ITEM: JsonValue = {
  sha: R,
  commit: { message: REVERT_MESSAGE },
  parents: [{ sha: 'c'.repeat(40) }],
  author: { login: 'alice', id: 1 },
};

describe('hippo github backfill --lessons', () => {
  let base: string;
  let root: string;
  let fake: FakeGitHub | undefined;

  beforeEach(() => {
    ({ base, root } = makeStore('gh-lessons-cli'));
  });
  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });

  async function backfill(commits: FakeCommits | undefined, ...flags: string[]) {
    fake = await startFakeGitHub(commits === undefined ? {} : { commits });
    return runCliAs(['github', 'backfill', '--repo', REPO, '--since', SINCE, ...flags], {
      cwd: base,
      env: { ...process.env, HIPPO_HOME: root, GITHUB_ENTERPRISE_URL: fake.url, GITHUB_TOKEN: 'ghp_tok' },
    });
  }

  it('i. with the flag, prints the lesson counts beside the three streams', async () => {
    const r = await backfill({ lists: { '|': [REVERT_ITEM] } }, '--lessons');

    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ lessons: { reverts: 1, codeowners: 0 } });
    expect(loadAllEntries(root, 'default').filter((e) => e.tags.includes('event:revert'))).toHaveLength(1);
  });

  it('S10. a lesson pass that fails prints the streams with lessons null, then exits 3', async () => {
    const r = await backfill(undefined, '--lessons');

    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout)).toMatchObject({ lessons: null, ingested: { issues: 1 } });
    expect(r.stderr.split('the token needs Contents read on this repository')).toHaveLength(2);
    expect(r.stderr).not.toContain('stack=');
  });

  it('waits out a secondary rate limit that answers 403 with Retry-After', async () => {
    const refuse = { route: 'list', status: 403, headers: { 'retry-after': '0' }, times: 1 } as const;
    const r = await backfill({ lists: { '|': [REVERT_ITEM] }, refuse }, '--lessons');

    expect([r.status, r.stderr.includes('GitHub 403')]).toEqual([0, false]);
    expect(JSON.parse(r.stdout)).toMatchObject({ lessons: { reverts: 1 } });
  });

  it.each([
    ['a token', () => ({ GITHUB_TOKEN: 'ghp_tok' })],
    [
      'an App',
      () => {
        const file = join(base, 'app.pem');
        const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }));
        return { GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY_FILE: file };
      },
    ],
  ])('names the cause when GitHub does not answer the call with %s', async (_name, signIn) => {
    const gone = await startFakeGitHub({});
    await gone.close();
    const { GITHUB_TOKEN: _unused, ...rest } = process.env;
    const env = { ...rest, HIPPO_HOME: root, GITHUB_ENTERPRISE_URL: gone.url, ...signIn() };
    const r = await runCliAs(['github', 'backfill', '--repo', REPO, '--since', SINCE], { cwd: base, env });

    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/^backfill failed: GitHub .* failed: fetch failed \(.*ECONNREFUSED.*\)$/m);
  });
});

describe('hippo github backfill', () => {
  let base: string;
  let root: string;
  let fake: FakeGitHub | undefined;

  beforeEach(() => {
    ({ base, root } = makeStore('gh-streams-cli'));
  });
  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });

  const user = { login: 'alice', id: 1 };
  const comment = (id: number, body: string) => ({
    id,
    body,
    user,
    author_association: 'OWNER',
    created_at: '2026-11-20T10:00:00Z',
    updated_at: '2026-11-22T11:00:00Z',
    issue_url: 'https://ghes.example.com/issues/1',
    pull_request_url: 'https://ghes.example.com/pulls/1',
  });

  async function backfill(streams: Partial<FakeStreams>, ...flags: string[]) {
    fake = await startFakeGitHub({ streams: { issues: [], issueComments: [], prComments: [], ...streams } });
    return runCliAs(['github', 'backfill', '--repo', REPO, ...flags], {
      cwd: base,
      env: { ...process.env, HIPPO_HOME: root, GITHUB_ENTERPRISE_URL: fake.url, GITHUB_TOKEN: 'ghp_tok' },
    });
  }

  it('skips a comment too short to store and brings every later one', async () => {
    const r = await backfill({
      issueComments: [comment(1, 'ok'), comment(2, 'roll back after the canary')],
      prComments: [comment(3, '+1'), comment(4, 'rename the helper')],
    });

    expect(r.status).toBe(0);
    const stored = loadAllEntries(root, 'default').map((e) => e.content);
    expect(stored.sort()).toEqual(['rename the helper', 'roll back after the canary']);
  });

  it('names the scope the import went to, with which a recall finds it', async () => {
    const r = await backfill({ issueComments: [comment(1, 'roll back after the canary')] });

    const scope = `github:private:127.0.0.1/${REPO}`;
    expect(r.stderr).toContain(`Stored under ${scope}. Read it: hippo recall "<words>" --scope ${scope}`);
    expect(loadAllEntries(root, 'default').map((e) => e.scope)).toEqual([scope]);
  });

  it('dates an item as GitHub does, so an old comment does not read as new', async () => {
    const future = { ...comment(2, 'pin the runner image'), created_at: '2999-01-01T00:00:00Z' };
    await backfill({ issueComments: [comment(1, 'roll back after the canary'), future] });

    const rows = loadAllEntries(root, 'default');
    const old = rows.find((e) => e.content === 'roll back after the canary');
    expect([old?.created, old?.validFrom]).toEqual(['2026-11-20T10:00:00.000Z', '2026-11-22T11:00:00.000Z']);
    expect(Date.parse(rows.find((e) => e !== old)?.created ?? '')).toBeLessThanOrEqual(Date.now());
  });

  it('reads back to an earlier --since after a first run that started later', async () => {
    await backfill({ issueComments: [comment(1, 'roll back after the canary')] }, '--since', '2026-11-01');
    await fake?.close();
    const requests: string[] = [];
    fake = await startFakeGitHub({ onRequest: (_method, path) => requests.push(path) });
    await runCliAs(['github', 'backfill', '--repo', REPO, '--since', '2025-01-01'], {
      cwd: base,
      env: { ...process.env, TZ: 'UTC', HIPPO_HOME: root, GITHUB_ENTERPRISE_URL: fake.url, GITHUB_TOKEN: 'ghp_tok' },
    });

    const asked = requests.filter((path) => path.includes('since='));
    expect(asked).toHaveLength(3);
    for (const path of asked) expect(decodeURIComponent(path)).toContain('since=2025-01-01T00:00:00Z');
  });

  // Each row is a morning or an evening, when UTC is on another day than the person or on the same one.
  it.each([
    ['Pacific/Auckland', '2026-12-23T20:00:00Z', '2026-12-23T11:00:00Z'],
    ['Asia/Tokyo', '2026-12-23T23:00:00Z', '2026-12-23T15:00:00Z'],
    ['UTC', '2026-12-24T09:00:00Z', '2026-12-24T00:00:00Z'],
    ['America/Los_Angeles', '2026-12-25T04:00:00Z', '2026-12-24T08:00:00Z'],
  ])('reads --since <today> in %s at %s from the start of that day there', async (TZ, now, start) => {
    const requests: string[] = [];
    fake = await startFakeGitHub({ onRequest: (_method, path) => requests.push(path) });
    const env = { ...process.env, HIPPO_HOME: root, GITHUB_ENTERPRISE_URL: fake.url, GITHUB_TOKEN: 'ghp_tok', TZ };
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(now) });
    try {
      const run = (since: string) =>
        runCliAs(['github', 'backfill', '--repo', REPO, '--since', since], { cwd: base, env });
      expect((await run('2026-12-25')).stderr).toContain('is in the future');
      expect(requests).toEqual([]);

      const today = await run('2026-12-24');
      expect(today.status, today.stderr).toBe(0);
      const asked = requests.filter((path) => path.includes('since='));
      expect(asked).toHaveLength(3);
      for (const path of asked) expect(decodeURIComponent(path)).toContain(`since=${start}`);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['yesterday', 'expected an ISO timestamp'],
    ['2026-02-30', 'expected an ISO timestamp'],
    ['2999-01-01', 'is in the future'],
  ])('refuses --since %s and saves no mark from it', async (since, why) => {
    const refused = await backfill({ issueComments: [comment(1, 'roll back after the canary')] }, '--since', since);

    expect([refused.status, refused.stderr.includes(why)]).toEqual([1, true]);
    expect(loadAllEntries(root, 'default')).toEqual([]);
  });
});

describe('hippo github dlq replay', () => {
  let base: string;
  let root: string;

  beforeEach(() => {
    ({ base, root } = makeStore('gh-lessons-replay'));
  });

  it('i. a parked push gives one lesson and a second replay gives none', async () => {
    const body = JSON.stringify({
      ref: 'refs/heads/main',
      repository: {
        full_name: 'acme/repo',
        private: false,
        owner: { login: 'acme' },
        name: 'repo',
        default_branch: 'main',
      },
      commits: [{ id: R, message: REVERT_MESSAGE, author: { username: 'alice' } }],
      installation: { id: 99 },
    });
    const id = await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: body,
      error: 'unroutable: installation_id=99 repo=acme/repo',
      bucket: 'unroutable',
      eventName: 'push',
      deliveryId: 'delivery-push',
      signature: `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
      installationId: '99',
      repoFullName: 'acme/repo',
    });
    const replay = () =>
      runCliAs(['github', 'dlq', 'replay', String(id)], {
        cwd: base,
        env: { ...process.env, HIPPO_HOME: root, GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_WEBHOOK_SECRET_PREVIOUS: '' },
      });
    const lessons = () => loadAllEntries(root, 'default').filter((e) => e.tags.includes('event:revert'));

    const first = await replay();
    expect(first.status).toBe(0);
    expect(lessons()).toHaveLength(1);
    expect(first.stdout).toContain(`memory_id=${lessons()[0].id}`);

    expect((await replay()).status).toBe(0);
    expect(lessons()).toHaveLength(1);
  });

  it('puts a deleted issue away, and does not store its text again', async () => {
    const live = () => loadAllEntries(root, 'default').filter((e) => e.kind === 'raw');
    const opened: GitHubIssueEvent = JSON.parse(issueBody());
    await ingestEvent(apiCtx(root, 'default', { subject: 'connector:github', role: 'admin' }), {
      event: { eventName: 'issues', payload: opened },
      rawBody: issueBody(),
      deliveryId: 'd-open',
    });
    await ingestEvent(apiCtx(root, 'default', { subject: 'connector:github', role: 'admin' }), {
      event: { eventName: 'issue_comment', payload: JSON.parse(issueCommentBody()) },
      rawBody: issueCommentBody(),
      deliveryId: 'd-comment',
    });
    expect(live()).toHaveLength(2);
    const body = issueBody({ action: 'deleted' });
    const id = await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: body,
      error: 'issues.deleted requires manual review',
      bucket: 'unhandled',
      eventName: 'issues',
      deliveryId: 'd-deleted',
      signature: sign(body),
    });
    const r = await runCliAs(['github', 'dlq', 'replay', String(id)], {
      cwd: base,
      env: { ...process.env, HIPPO_HOME: root, GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_WEBHOOK_SECRET_PREVIOUS: '' },
    });

    expect([r.status, r.stdout.includes('status=archived')]).toEqual([0, true]);
    expect(live()).toEqual([]);
  });
});

describe('hippo github dlq list', () => {
  it('dlq list prints a parked error on one line, with no control character', async () => {
    const { base, root } = makeStore('gh-dlq-list');
    await parkInDlq(githubDlq, sqliteStore(root), {
      tenantId: 'default',
      rawPayload: '{"x":1}',
      error: 'bad \u001b[2Jenvelope\nsecond line',
      bucket: 'unhandled',
      eventName: 'iss\u0007ues',
    });
    const r = await runCliAs(['github', 'dlq', 'list'], {
      cwd: base,
      env: { ...process.env, HIPPO_HOME: root },
    });
    expect(r.stdout).toContain('\tissues\t');
    expect(r.stdout.trimEnd()).toMatch(/\tbad \[2Jenvelope second line$/);
  });
});
