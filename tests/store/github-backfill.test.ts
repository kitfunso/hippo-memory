/**
 * Tests for the paginated GitHub backfill (Task 11).
 *
 * Strategy: real DB + real ingestEvent + a fake `GitHubFetcher`. Network is
 * the boundary, so HTTP mocking is fine; everything below the fetcher is
 * exercised end-to-end.
 *
 * Crash-safety case (test 5) is the load-bearing one: stream 2 throws
 * after stream 1 drained. We assert stream 1's HWM is written and stream
 * 2's HWM stays NULL — so a rerun resumes correctly.
 */

import type { FullContext } from '../_helpers/api-ctx.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import { backfillRepo } from '../../src/surface/connectors/github/backfill.js';
import { ingestEvent, type IngestEvent } from '../../src/surface/connectors/github/ingest.js';
import {
  GitHubFetchError,
  realGitHubFetcher,
  staticTokenSource,
  type GitHubFetcher,
  type GitHubBackfillPage,
} from '../../src/surface/connectors/github/octokit-client.js';
import { parseGitHubEnterpriseUrl } from '../../src/surface/connectors/github/site.js';
import { githubSiteFromEnv } from '../../src/surface/connectors/github/webhook.js';
import { makeRoot } from '../_helpers/make-root.js';
import { loadAllEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { arr, both, forAll, int, pick } from '../_helpers/property.js';

const { apiCtx } = sessionPerTest();

const REPO = 'acme/demo';
const TENANT = 'default';
const GHES_SITE = parseGitHubEnterpriseUrl('https://ghes.example.com');

const ctx = (root: string): FullContext => apiCtx(root, TENANT, { subject: 'connector:github', role: 'admin' });

interface CursorRow {
  issues_hwm: string | null;
  issue_comments_hwm: string | null;
  pr_review_comments_hwm: string | null;
}

function readCursorRow(root: string): CursorRow | undefined {
  const db = openHippoDb(root);
  try {
    // SAFETY: sql is a literal SELECT of exactly CursorRow's three columns
    // from the known github_cursors schema.
    return db
      .prepare(
        `SELECT issues_hwm, issue_comments_hwm, pr_review_comments_hwm
         FROM github_cursors WHERE tenant_id = ? AND repo_full_name = ?`,
      )
      .get(TENANT, REPO) as CursorRow | undefined;
  } finally {
    closeHippoDb(db);
  }
}

function readCursorRows(root: string): Array<{ repo_full_name: string; issues_hwm: string | null }> {
  const db = openHippoDb(root);
  try {
    // SAFETY: sql is a literal SELECT of the two columns the return type names.
    const rows = db
      .prepare(`SELECT repo_full_name, issues_hwm FROM github_cursors WHERE tenant_id = ? ORDER BY repo_full_name`)
      .all(TENANT) as Array<{ repo_full_name: string; issues_hwm: string | null }>;
    return rows.map((r) => ({ ...r }));
  } finally {
    closeHippoDb(db);
  }
}

const NO_RATE = { sleepSeconds: 0, reason: 'none' as const };

/** Build an empty terminal page (no items, no next link). */
function emptyPage(): GitHubBackfillPage {
  return { items: [], next: null, rateLimit: NO_RATE };
}

interface FakePlan {
  /** map from "stream tag" to ordered pages. Stream is matched by URL prefix. */
  issues?: GitHubBackfillPage[];
  issueComments?: GitHubBackfillPage[];
  prReviewComments?: GitHubBackfillPage[];
}

interface CallCapture {
  calls: Array<{ url: string }>;
}

function streamOf(url: string): keyof FakePlan {
  if (url.includes('/issues/comments')) return 'issueComments';
  if (url.includes('/pulls/comments')) return 'prReviewComments';
  return 'issues';
}

/**
 * A fake `GitHubFetcher` that returns canned pages keyed by stream. Each
 * stream walks its array of pages in order; if exhausted, returns an
 * empty terminal page. This lets tests express "stream 1 has these 2
 * pages, stream 2 throws, stream 3 is empty" cleanly.
 */
function makeFakeFetcher(plan: FakePlan, capture?: CallCapture): GitHubFetcher {
  const cursors = {
    issues: 0,
    issueComments: 0,
    prReviewComments: 0,
  } satisfies Record<keyof FakePlan, number>;
  return async ({ url }) => {
    capture?.calls.push({ url });
    const stream = streamOf(url);
    const pages = plan[stream] ?? [];
    const idx = cursors[stream]++;
    if (idx < pages.length) return pages[idx];
    return emptyPage();
  };
}

type GitHubIssueItem = {
  number: number;
  title: string;
  body: string;
  user: { login: string; id: number };
  author_association?: string;
  updated_at: string;
  pull_request?: { url: string };
};

type GitHubIssueCommentItem = {
  id: number;
  body: string;
  user: { login: string; id: number };
  author_association?: string;
  updated_at: string;
  issue_url: string;
};

type GitHubPrReviewCommentItem = {
  id: number;
  body: string;
  user: { login: string; id: number };
  author_association?: string;
  updated_at: string;
  pull_request_url: string;
};

/** Build a stream-1 (issues) item. */
function issueItem(
  number: number,
  updatedAt: string,
  isPr = false,
  association: string | undefined = 'MEMBER',
): GitHubIssueItem {
  const item: GitHubIssueItem = {
    number,
    title: `issue ${number}`,
    body: `body for ${number}`,
    user: { login: 'alice', id: 1 },
    author_association: association,
    updated_at: updatedAt,
  };
  if (isPr) item.pull_request = { url: `https://api.github.com/repos/${REPO}/pulls/${number}` };
  return item;
}

function issueCommentItem(id: number, issueNumber: number, updatedAt: string): GitHubIssueCommentItem {
  return {
    id,
    body: `comment ${id}`,
    user: { login: 'bob', id: 2 },
    author_association: 'MEMBER',
    updated_at: updatedAt,
    issue_url: `https://api.github.com/repos/${REPO}/issues/${issueNumber}`,
  };
}

function prReviewCommentItem(id: number, prNumber: number, updatedAt: string): GitHubPrReviewCommentItem {
  return {
    id,
    body: `review comment ${id}`,
    user: { login: 'carol', id: 3 },
    author_association: 'MEMBER',
    updated_at: updatedAt,
    pull_request_url: `https://api.github.com/repos/${REPO}/pulls/${prNumber}`,
  };
}

// -- Tests -----------------------------------------------------------------

describe('backfillRepo', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('gh-bf');
  });

  it('1. fresh backfill ingests all three streams and advances all HWMs', async () => {
    const plan: FakePlan = {
      issues: [
        {
          items: [
            issueItem(1, '2026-05-01T10:00:00Z'),
            issueItem(2, '2026-05-02T10:00:00Z'),
            issueItem(3, '2026-05-03T10:00:00Z'),
          ],
          next: null,
          rateLimit: NO_RATE,
        },
      ],
      issueComments: [
        {
          items: [issueCommentItem(101, 1, '2026-05-01T11:00:00Z'), issueCommentItem(102, 2, '2026-05-02T11:00:00Z')],
          next: null,
          rateLimit: NO_RATE,
        },
      ],
      prReviewComments: [
        {
          items: [prReviewCommentItem(201, 7, '2026-05-04T09:00:00Z')],
          next: null,
          rateLimit: NO_RATE,
        },
      ],
    };
    const fetcher = makeFakeFetcher(plan);

    const r = await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher,
      tokenSource: staticTokenSource('t'),
    });

    expect(r.ingested.issues).toBe(3);
    expect(r.ingested.issueComments).toBe(2);
    expect(r.ingested.prReviewComments).toBe(1);

    const entries = loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:github'));
    expect(entries).toHaveLength(6);

    const row = readCursorRow(root);
    expect(row?.issues_hwm).toBe('2026-05-03T10:00:00Z');
    expect(row?.issue_comments_hwm).toBe('2026-05-02T11:00:00Z');
    expect(row?.pr_review_comments_hwm).toBe('2026-05-04T09:00:00Z');
  });

  it('2. rerunning the backfill is idempotent (no duplicate memories)', async () => {
    const buildPlan = (): FakePlan => ({
      issues: [
        {
          items: [issueItem(1, '2026-05-01T10:00:00Z')],
          next: null,
          rateLimit: NO_RATE,
        },
      ],
      issueComments: [
        {
          items: [issueCommentItem(101, 1, '2026-05-01T11:00:00Z')],
          next: null,
          rateLimit: NO_RATE,
        },
      ],
      prReviewComments: [
        {
          items: [prReviewCommentItem(201, 7, '2026-05-04T09:00:00Z')],
          next: null,
          rateLimit: NO_RATE,
        },
      ],
    });

    await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher: makeFakeFetcher(buildPlan()),
      tokenSource: staticTokenSource('t'),
    });
    const r2 = await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher: makeFakeFetcher(buildPlan()),
      tokenSource: staticTokenSource('t'),
    });

    expect(r2.ingested.issues).toBe(0);
    expect(r2.ingested.issueComments).toBe(0);
    expect(r2.ingested.prReviewComments).toBe(0);

    const entries = loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:github'));
    expect(entries).toHaveLength(3);
  });

  it('a revision delivered by backfill and by webhook, in any order and any number of times, is stored once', async () => {
    const repository = { full_name: REPO, private: false, owner: { login: 'acme' }, name: 'demo' };
    const kinds = ['issue', 'issue_comment', 'review_comment'] as const;
    const paths = ['backfill', 'webhook'] as const;
    let run = 0;
    await forAll(
      114,
      8,
      both(pick(kinds), both(int(0, 59), arr(pick(paths), 1, 3))),
      async ([kind, [minute, drawn]]) => {
        const n = 500 + run++;
        const at = `2026-05-04T10:${String(minute).padStart(2, '0')}:00Z`;
        const deliveries = [...drawn, drawn[0] === 'backfill' ? 'webhook' : 'backfill'];
        const sender = { login: 'alice', id: 1 };
        const comment = { id: n, body: `comment ${n}`, user: sender, author_association: 'MEMBER', updated_at: at };
        const issue = {
          number: n,
          title: `issue ${n}`,
          body: `body for ${n}`,
          user: sender,
          author_association: 'MEMBER',
        };
        const issuePayload = { action: 'opened' as const, issue: { ...issue, updated_at: at }, repository, sender };
        const commentPayload = { action: 'created' as const, issue: { number: n }, comment, repository, sender };
        const reviewPayload = { action: 'created' as const, pull_request: { number: n }, comment, repository, sender };
        const [plan, event, ref]: [FakePlan, IngestEvent, string] =
          kind === 'issue'
            ? [
                { issues: [{ items: [issueItem(n, at)], next: null, rateLimit: NO_RATE }] },
                { eventName: 'issues', payload: issuePayload },
                `github://${REPO}/issue/${n}`,
              ]
            : kind === 'issue_comment'
              ? [
                  { issueComments: [{ items: [issueCommentItem(n, n, at)], next: null, rateLimit: NO_RATE }] },
                  { eventName: 'issue_comment', payload: commentPayload },
                  `github://${REPO}/issue/${n}/comment/${n}`,
                ]
              : [
                  { prReviewComments: [{ items: [prReviewCommentItem(n, n, at)], next: null, rateLimit: NO_RATE }] },
                  { eventName: 'pull_request_review_comment', payload: reviewPayload },
                  `github://${REPO}/pull/${n}/review_comment/${n}`,
                ];
        for (const [i, path] of deliveries.entries()) {
          if (path === 'backfill') {
            await backfillRepo(ctx(root), {
              repoFullName: REPO,
              fetcher: makeFakeFetcher(plan),
              tokenSource: staticTokenSource('t'),
            });
          } else {
            await ingestEvent(ctx(root), { event, rawBody: JSON.stringify(event.payload), deliveryId: `wh-${n}-${i}` });
          }
        }
        const rows = loadAllEntries(root, TENANT).filter((e) => e.kind === 'raw' && e.artifactRef === ref).length;
        expect(rows === 1 ? 'stored once' : 'not stored once').toBe('stored once');
      },
    );
  });

  it('3. /issues PRs are skipped', async () => {
    const plan: FakePlan = {
      issues: [
        {
          items: [
            issueItem(1, '2026-05-01T10:00:00Z'),
            issueItem(2, '2026-05-02T10:00:00Z', true),
            issueItem(3, '2026-05-03T10:00:00Z'),
            issueItem(4, '2026-05-04T10:00:00Z', true),
            issueItem(5, '2026-05-05T10:00:00Z'),
          ],
          next: null,
          rateLimit: NO_RATE,
        },
      ],
    };
    const fetcher = makeFakeFetcher(plan);

    const r = await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher,
      tokenSource: staticTokenSource('t'),
    });

    expect(r.ingested.issues).toBe(3);
    const entries = loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:github'));
    expect(entries).toHaveLength(3);
    const refs = entries.map((e) => e.artifactRef).sort();
    expect(refs).toEqual([`github://${REPO}/issue/1`, `github://${REPO}/issue/3`, `github://${REPO}/issue/5`]);
  });

  it('4. rate-limit pause: sleeps and retries the same URL', async () => {
    let pageCallCount = 0;
    const fetcher: GitHubFetcher = async ({ url }) => {
      if (!url.includes('/issues') || url.includes('/issues/comments')) {
        return emptyPage();
      }
      pageCallCount++;
      if (pageCallCount === 1) {
        return {
          items: [],
          next: null,
          rateLimit: { sleepSeconds: 1, reason: 'secondary' },
        };
      }
      return {
        items: [issueItem(1, '2026-05-01T10:00:00Z')],
        next: null,
        rateLimit: NO_RATE,
      };
    };

    const sleeps: number[] = [];
    const r = await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher,
      tokenSource: staticTokenSource('t'),
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(sleeps).toEqual([1000]);
    expect(r.ingested.issues).toBe(1);
    const row = readCursorRow(root);
    expect(row?.issues_hwm).toBe('2026-05-01T10:00:00Z');
  });

  it('5. crash mid-stream-2 leaves stream-2 HWM unchanged but stream-1 advances', async () => {
    const fetcher: GitHubFetcher = async ({ url }) => {
      if (url.includes('/issues/comments')) {
        throw new GitHubFetchError(500, 'boom', url);
      }
      if (url.includes('/pulls/comments')) {
        return emptyPage();
      }
      return {
        items: [issueItem(1, '2026-05-01T10:00:00Z')],
        next: null,
        rateLimit: NO_RATE,
      };
    };

    await expect(
      backfillRepo(ctx(root), {
        repoFullName: REPO,
        fetcher,
        tokenSource: staticTokenSource('t'),
      }),
    ).rejects.toThrow(GitHubFetchError);

    const row = readCursorRow(root);
    expect(row?.issues_hwm).toBe('2026-05-01T10:00:00Z');
    expect(row?.issue_comments_hwm).toBeNull();
    expect(row?.pr_review_comments_hwm).toBeNull();
  });

  it('6. maxPerStream caps the issues stream at the limit', async () => {
    const items = [];
    for (let i = 1; i <= 100; i++) {
      items.push(issueItem(i, `2026-05-${String(i).padStart(2, '0')}T10:00:00Z`));
    }
    const plan: FakePlan = {
      issues: [{ items, next: null, rateLimit: NO_RATE }],
    };
    const fetcher = makeFakeFetcher(plan);

    const r = await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher,
      tokenSource: staticTokenSource('t'),
      maxPerStream: 5,
    });

    expect(r.ingested.issues).toBe(5);
    const entries = loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:github'));
    expect(entries).toHaveLength(5);
  });

  it('7. resume: existing HWM appears as ?since= in the issues URL', async () => {
    const seed = openHippoDb(root);
    try {
      seed
        .prepare(
          `INSERT INTO github_cursors (tenant_id, repo_full_name, issues_hwm, updated_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(TENANT, REPO, '2026-01-01T00:00:00Z', new Date().toISOString());
    } finally {
      closeHippoDb(seed);
    }

    const capture: CallCapture = { calls: [] };
    const fetcher = makeFakeFetcher({}, capture);

    await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher,
      tokenSource: staticTokenSource('t'),
    });

    const issuesCall = capture.calls.find((c) => c.url.includes('/issues?') && !c.url.includes('/issues/comments'));
    expect(issuesCall?.url).toContain(`since=${encodeURIComponent('2026-01-01T00:00:00Z')}`);
  });

  it('8. empty repo: zero ingests across all streams, HWMs stay NULL', async () => {
    const fetcher = makeFakeFetcher({});

    const r = await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher,
      tokenSource: staticTokenSource('t'),
    });

    expect(r.ingested.issues).toBe(0);
    expect(r.ingested.issueComments).toBe(0);
    expect(r.ingested.prReviewComments).toBe(0);

    const row = readCursorRow(root);
    if (row) {
      expect(row.issues_hwm).toBeNull();
      expect(row.issue_comments_hwm).toBeNull();
      expect(row.pr_review_comments_hwm).toBeNull();
    }
  });

  it('9. a GHES site sends every call to its API and stores host refs and repo tags', async () => {
    const plan: FakePlan = {
      issues: [{ items: [issueItem(1, '2026-05-01T10:00:00Z')], next: null, rateLimit: NO_RATE }],
      issueComments: [{ items: [issueCommentItem(101, 1, '2026-05-01T11:00:00Z')], next: null, rateLimit: NO_RATE }],
      prReviewComments: [
        { items: [prReviewCommentItem(201, 7, '2026-05-04T09:00:00Z')], next: null, rateLimit: NO_RATE },
      ],
    };
    const capture: CallCapture = { calls: [] };

    await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher: makeFakeFetcher(plan, capture),
      tokenSource: staticTokenSource('t'),
      site: GHES_SITE,
    });

    expect(capture.calls.length).toBeGreaterThanOrEqual(3);
    for (const { url } of capture.calls) {
      expect(url.startsWith('https://ghes.example.com/api/v3/repos/acme/demo/')).toBe(true);
    }
    const rows = loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:github'));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.artifactRef?.startsWith('github://ghes.example.com/acme/demo/')).toBe(true);
      expect(row.tags).toContain('repo:ghes.example.com/acme/demo');
    }
  });

  it('10. two hosts with one owner/name keep separate cursors and rows', async () => {
    const onePage = (updatedAt: string): FakePlan => ({
      issues: [{ items: [issueItem(1, updatedAt)], next: null, rateLimit: NO_RATE }],
    });
    await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher: makeFakeFetcher(onePage('2026-05-01T10:00:00Z')),
      tokenSource: staticTokenSource('t'),
      site: GHES_SITE,
    });
    await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher: makeFakeFetcher(onePage('2026-06-01T10:00:00Z')),
      tokenSource: staticTokenSource('t'),
    });

    expect(readCursorRows(root)).toEqual([
      { repo_full_name: 'acme/demo', issues_hwm: '2026-06-01T10:00:00Z' },
      { repo_full_name: 'ghes.example.com/acme/demo', issues_hwm: '2026-05-01T10:00:00Z' },
    ]);
    const refs = loadAllEntries(root, 'default')
      .filter((e) => e.tags.includes('source:github'))
      .map((e) => e.artifactRef)
      .sort();
    expect(refs).toEqual(['github://acme/demo/issue/1', 'github://ghes.example.com/acme/demo/issue/1']);

    const capture: CallCapture = { calls: [] };
    await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher: makeFakeFetcher({}, capture),
      tokenSource: staticTokenSource('t'),
      site: GHES_SITE,
    });
    const issuesCall = capture.calls.find((c) => c.url.includes('/issues?') && !c.url.includes('/issues/comments'));
    expect(issuesCall?.url).toContain(`since=${encodeURIComponent('2026-05-01T10:00:00Z')}`);
  });

  it('11. no site keeps github.com URLs and the bare cursor, and a rerun adds no row', async () => {
    const plan = (): FakePlan => ({
      issues: [{ items: [issueItem(1, '2026-05-01T10:00:00Z')], next: null, rateLimit: NO_RATE }],
    });
    const capture: CallCapture = { calls: [] };
    await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher: makeFakeFetcher(plan(), capture),
      tokenSource: staticTokenSource('t'),
    });
    for (const { url } of capture.calls) {
      expect(url.startsWith('https://api.github.com/repos/acme/demo/')).toBe(true);
    }
    expect(readCursorRows(root).map((r) => r.repo_full_name)).toEqual(['acme/demo']);

    await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher: makeFakeFetcher(plan()),
      tokenSource: staticTokenSource('t'),
      sinceIso: '2026-01-01T00:00:00Z',
    });
    expect(loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:github'))).toHaveLength(1);
  });

  it('12. a next-page link to another origin stops the backfill before any fetch of it', async () => {
    const capture: CallCapture = { calls: [] };
    const plan: FakePlan = {
      issues: [
        {
          items: [issueItem(1, '2026-05-01T10:00:00Z')],
          next: 'https://evil.example.net/api/v3/repos/acme/demo/issues?page=2',
          rateLimit: NO_RATE,
        },
      ],
    };

    await expect(
      backfillRepo(ctx(root), {
        repoFullName: REPO,
        fetcher: makeFakeFetcher(plan, capture),
        tokenSource: staticTokenSource('t'),
        site: GHES_SITE,
      }),
    ).rejects.toThrow(/leaves https:\/\/ghes\.example\.com for https:\/\/evil\.example\.net/);

    expect(capture.calls.some((c) => c.url.startsWith('https://evil.example.net'))).toBe(false);
    expect(readCursorRows(root).filter((r) => r.issues_hwm !== null)).toEqual([]);
  });

  it('13. a next-page link with credentials stops the backfill and the error prints none', async () => {
    const plan: FakePlan = {
      issues: [
        {
          items: [issueItem(1, '2026-05-01T10:00:00Z')],
          next: 'https://bob:sekrit@ghes.example.com/api/v3/repos/acme/demo/issues?page=2',
          rateLimit: NO_RATE,
        },
      ],
    };
    const capture: CallCapture = { calls: [] };

    const failure = await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher: makeFakeFetcher(plan, capture),
      tokenSource: staticTokenSource('t'),
      site: GHES_SITE,
    }).then(
      () => null,
      (e: Error) => e,
    );

    expect(failure?.message).toMatch(/credentials/);
    expect(failure?.message).not.toMatch(/sekrit|bob/);
    expect(capture.calls).toHaveLength(1);
    expect(readCursorRows(root).filter((r) => r.issues_hwm !== null)).toEqual([]);
  });

  describe('with GITHUB_ENTERPRISE_BARE_REFS_HOST set', () => {
    it('16. an item an unset-URL run stored under its bare key is skipped, not stored again', async () => {
      const plan = (): FakePlan => ({
        issues: [{ items: [issueItem(1, '2026-05-01T10:00:00Z')], next: null, rateLimit: NO_RATE }],
      });
      await backfillRepo(ctx(root), {
        repoFullName: REPO,
        fetcher: makeFakeFetcher(plan()),
        tokenSource: staticTokenSource('t'),
      });
      const sources = () => loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:github'));
      expect(sources().map((e) => e.artifactRef)).toEqual(['github://acme/demo/issue/1']);

      vi.stubEnv('GITHUB_ENTERPRISE_URL', 'https://ghes.example.com');
      vi.stubEnv('GITHUB_ENTERPRISE_BARE_REFS_HOST', 'ghes.example.com');
      const r = await backfillRepo(ctx(root), {
        repoFullName: REPO,
        fetcher: makeFakeFetcher(plan()),
        tokenSource: staticTokenSource('t'),
        site: githubSiteFromEnv(),
      });

      expect(r.ingested.issues).toBe(0);
      expect(sources().map((e) => e.artifactRef)).toEqual(['github://acme/demo/issue/1']);
    });
  });

  describe('a cross-origin redirect', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('14. stops the backfill before the other origin body is read, ingested or its cursor saved', async () => {
      const calls: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL) => {
          calls.push(String(url));
          const body = JSON.stringify([issueItem(1, '2026-05-01T10:00:00Z')]);
          const res = new Response(body, { status: 200 });
          Object.defineProperty(res, 'url', { value: 'https://evil.example.net/leak/path?secret=1' });
          return res;
        }),
      );

      const failure = await backfillRepo(ctx(root), {
        repoFullName: REPO,
        fetcher: realGitHubFetcher,
        tokenSource: staticTokenSource('t'),
        site: GHES_SITE,
      }).then(
        () => null,
        (e: Error) => e,
      );

      expect(calls).toHaveLength(1);
      expect(failure?.message).toContain('https://ghes.example.com/api/v3/repos/acme/demo/issues');
      expect(failure?.message).toContain('https://evil.example.net');
      expect(failure?.message).not.toMatch(/leak|secret/);
      expect(loadAllEntries(root, 'default').filter((e) => e.tags.includes('source:github'))).toHaveLength(0);
      expect(readCursorRows(root).filter((r) => r.issues_hwm !== null)).toEqual([]);
    });

    it('15. a same-origin redirect, such as a renamed repo, still reads', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL) => {
          const res = new Response(
            JSON.stringify(String(url).includes('/issues?') ? [issueItem(1, '2026-05-01T10:00:00Z')] : []),
            {
              status: 200,
            },
          );
          Object.defineProperty(res, 'url', {
            value: 'https://ghes.example.com/api/v3/repositories/42/issues?state=all',
          });
          return res;
        }),
      );

      const r = await backfillRepo(ctx(root), {
        repoFullName: REPO,
        fetcher: realGitHubFetcher,
        tokenSource: staticTokenSource('t'),
        site: GHES_SITE,
      });

      expect(r.ingested.issues).toBe(1);
    });
  });

  it('17. carries author_association: an issue from an owner stays live and one from an outsider is held', async () => {
    const fetcher = makeFakeFetcher({
      issues: [
        {
          items: [
            issueItem(1, '2026-05-01T10:00:00Z', false, 'OWNER'),
            issueItem(2, '2026-05-02T10:00:00Z', false, 'NONE'),
          ],
          next: null,
          rateLimit: NO_RATE,
        },
      ],
    });

    await backfillRepo(ctx(root), { repoFullName: REPO, fetcher, tokenSource: staticTokenSource('t') });

    const entries = loadAllEntries(root, 'default');
    const scopeOf = (suffix: string) => entries.find((e) => e.artifactRef?.endsWith(suffix))?.scope;
    expect(scopeOf('/issue/1')).not.toMatch(/^quarantine:private:/);
    expect(scopeOf('/issue/2')).toMatch(/^quarantine:private:/);
  });

  it('18. a GHES backfill holds an outsider and still stores the host ref and repo tag', async () => {
    const fetcher = makeFakeFetcher({
      issues: [{ items: [issueItem(3, '2026-05-03T10:00:00Z', false, 'NONE')], next: null, rateLimit: NO_RATE }],
    });

    await backfillRepo(ctx(root), {
      repoFullName: REPO,
      fetcher,
      tokenSource: staticTokenSource('t'),
      site: GHES_SITE,
    });

    const row = loadAllEntries(root, 'default').find((e) => e.tags.includes('source:github'));
    expect(row?.artifactRef).toBe('github://ghes.example.com/acme/demo/issue/3');
    expect(row?.tags).toContain('repo:ghes.example.com/acme/demo');
    expect(row?.scope).toMatch(/^quarantine:private:/);
  });
});
