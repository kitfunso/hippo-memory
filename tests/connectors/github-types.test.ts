import { describe, it, expect } from 'vitest';
import {
  isGitHubWebhookEnvelope,
  isGitHubIssueEvent,
  isGitHubIssueCommentEvent,
  isGitHubPullRequestEvent,
  isGitHubPullRequestReviewCommentEvent,
  isGitHubPushEvent,
  type GitHubIssueEvent,
  type GitHubIssueCommentEvent,
  type GitHubPullRequestEvent,
  type GitHubPullRequestReviewCommentEvent,
} from '../../src/surface/connectors/github/types.js';
import type { JsonObject } from '../../src/base/util/json.js';

const repo = {
  full_name: 'octo/hello',
  private: false,
  owner: { login: 'octo' },
  name: 'hello',
  id: 1296269,
};
const sender = { login: 'octo', id: 1 };

describe('github envelope', () => {
  it('accepts a payload with action + repository', () => {
    expect(isGitHubWebhookEnvelope({ action: 'opened', repository: repo, sender })).toBe(true);
  });

  it('rejects null and primitives', () => {
    expect(isGitHubWebhookEnvelope(null)).toBe(false);
    expect(isGitHubWebhookEnvelope('opened')).toBe(false);
    expect(isGitHubWebhookEnvelope({})).toBe(false);
  });

  const withRouting = (part: JsonObject): JsonObject => ({ action: 'opened', ...part });

  it.each<[string, JsonObject]>([
    ['no installation and no repository', {}],
    ['a null installation', { installation: null }],
    ['an installation with no id', { installation: {} }],
    ['an installation with a null id', { installation: { id: null } }],
    ['a numeric installation id', { installation: { id: 42 } }],
    ['a string installation id', { installation: { id: '42' } }],
    ['a repository with a name', { repository: repo, installation: { id: 42 } }],
  ])('accepts an action with %s', (_label, part) => {
    expect(isGitHubWebhookEnvelope(withRouting(part))).toBe(true);
  });

  it.each<[string, JsonObject]>([
    ['an installation that is a string', { installation: 'x' }],
    ['an installation that is an array', { installation: [] }],
    ['an installation id that is an object', { installation: { id: {} } }],
    ['an installation id that is an array', { installation: { id: [] } }],
    ['an installation id that is a boolean', { installation: { id: true } }],
    ['an empty installation id', { installation: { id: '' } }],
    ['a repository that is a string', { repository: 'octo/hello' }],
    ['a null repository', { repository: null }],
    ['a repository that is an array', { repository: [] }],
    ['a repository with no name', { repository: {} }],
    ['a repository name that is a boolean', { repository: { full_name: true } }],
    ['an empty repository name', { repository: { full_name: '' } }],
  ])('rejects an action with %s', (_label, part) => {
    expect(isGitHubWebhookEnvelope(withRouting(part))).toBe(false);
  });
});

describe('isGitHubIssueEvent', () => {
  const fixture = {
    action: 'opened',
    repository: repo,
    sender,
    issue: {
      number: 42,
      title: 'Spelling typo',
      body: 'There is a typo in README.',
      user: sender,
      updated_at: '2026-05-04T10:00:00Z',
    },
  } satisfies GitHubIssueEvent;

  it('accepts a valid issues payload', () => {
    expect(isGitHubIssueEvent(fixture, 'issues')).toBe(true);
  });

  it('rejects a malformed shape (missing issue.user)', () => {
    const bad = { ...fixture, issue: { number: 42, title: 't', body: null } };
    expect(isGitHubIssueEvent(bad, 'issues')).toBe(false);
  });

  it('rejects with the wrong X-GitHub-Event header', () => {
    expect(isGitHubIssueEvent(fixture, 'pull_request')).toBe(false);
  });

  it('rejects when issue.number is missing', () => {
    const bad = { ...fixture, issue: { title: 't', body: null, user: sender } };
    expect(isGitHubIssueEvent(bad, 'issues')).toBe(false);
  });
});

describe('isGitHubIssueCommentEvent', () => {
  const fixture = {
    action: 'created',
    repository: repo,
    sender,
    issue: { number: 42 },
    comment: {
      id: 99001,
      body: 'Looks good to me.',
      user: sender,
      updated_at: '2026-05-04T10:01:00Z',
    },
  } satisfies GitHubIssueCommentEvent;

  it('accepts a valid issue_comment payload', () => {
    expect(isGitHubIssueCommentEvent(fixture, 'issue_comment')).toBe(true);
  });

  it('rejects a malformed shape (comment.id not a number)', () => {
    const bad = { ...fixture, comment: { ...fixture.comment, id: 'nope' } };
    expect(isGitHubIssueCommentEvent(bad, 'issue_comment')).toBe(false);
  });

  it('rejects with the wrong X-GitHub-Event header', () => {
    expect(isGitHubIssueCommentEvent(fixture, 'issues')).toBe(false);
  });

  it('rejects when comment.user is missing', () => {
    const bad = { ...fixture, comment: { id: 99001, body: 'x' } };
    expect(isGitHubIssueCommentEvent(bad, 'issue_comment')).toBe(false);
  });
});

describe('isGitHubPullRequestEvent', () => {
  const fixture = {
    action: 'opened',
    repository: repo,
    sender,
    pull_request: {
      number: 7,
      title: 'Add feature',
      body: 'Implements the new endpoint.',
      user: sender,
      updated_at: '2026-05-04T10:02:00Z',
    },
  } satisfies GitHubPullRequestEvent;

  it('accepts a valid pull_request payload', () => {
    expect(isGitHubPullRequestEvent(fixture, 'pull_request')).toBe(true);
  });

  it('rejects a malformed shape (pull_request.number missing)', () => {
    const bad = { ...fixture, pull_request: { title: 't', body: null, user: sender } };
    expect(isGitHubPullRequestEvent(bad, 'pull_request')).toBe(false);
  });

  it('rejects with the wrong X-GitHub-Event header', () => {
    expect(isGitHubPullRequestEvent(fixture, 'issues')).toBe(false);
  });

  it('rejects when pull_request.user is missing', () => {
    const bad = { ...fixture, pull_request: { number: 7, title: 't', body: null } };
    expect(isGitHubPullRequestEvent(bad, 'pull_request')).toBe(false);
  });
});

describe('isGitHubPullRequestReviewCommentEvent', () => {
  const fixture = {
    action: 'created',
    repository: repo,
    sender,
    pull_request: { number: 7 },
    comment: {
      id: 88001,
      body: 'nit: rename this var',
      user: sender,
      updated_at: '2026-05-04T10:03:00Z',
    },
  } satisfies GitHubPullRequestReviewCommentEvent;

  it('accepts a valid pull_request_review_comment payload', () => {
    expect(isGitHubPullRequestReviewCommentEvent(fixture, 'pull_request_review_comment')).toBe(true);
  });

  it('rejects a malformed shape (comment missing user)', () => {
    const bad = { ...fixture, comment: { id: 88001, body: 'x' } };
    expect(isGitHubPullRequestReviewCommentEvent(bad, 'pull_request_review_comment')).toBe(false);
  });

  it('rejects with the wrong X-GitHub-Event header', () => {
    expect(isGitHubPullRequestReviewCommentEvent(fixture, 'pull_request')).toBe(false);
  });

  it('rejects when pull_request.number is missing', () => {
    const bad = { ...fixture, pull_request: {} };
    expect(isGitHubPullRequestReviewCommentEvent(bad, 'pull_request_review_comment')).toBe(false);
  });
});

describe('github push event', () => {
  const push = {
    ref: 'refs/heads/main',
    after: 'a'.repeat(40),
    deleted: false,
    repository: { ...repo, default_branch: 'main', html_url: 'https://github.com/octo/hello' },
    commits: [],
  };

  it('accepts a push with the field types the shape names', () => {
    expect(isGitHubPushEvent(push, 'push')).toBe(true);
  });

  it('accepts a push with no after, deleted or html_url', () => {
    const bare = { ref: push.ref, repository: { ...repo, default_branch: 'main' }, commits: [] };
    expect(isGitHubPushEvent(bare, 'push')).toBe(true);
  });

  it.each([
    ['after is not text', { ...push, after: 5 }],
    ['deleted is not a boolean', { ...push, deleted: 'yes' }],
    ['html_url is not text', { ...push, repository: { ...push.repository, html_url: 5 } }],
  ])('rejects a push whose %s', (_name, bad) => {
    expect(isGitHubPushEvent(bad, 'push')).toBe(false);
  });

  it('rejects with the wrong X-GitHub-Event header', () => {
    expect(isGitHubPushEvent(push, 'issues')).toBe(false);
  });
});
