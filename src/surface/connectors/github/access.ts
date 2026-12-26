import {
  GitHubFetchError,
  noRedirectGitHubFetcher,
  realGitHubCommitFetcher,
  type GitHubTokenSource,
} from './octokit-client.js';
import { sameOriginNext, syntheticRepository } from './backfill.js';
import { isGitHubRepoFullName } from './ref.js';
import { scopeFromRepository } from './scope.js';
import type { RateLimitInfo } from './ratelimit.js';
import type { GitHubSite } from './site.js';
import {
  isJsonNumber,
  isJsonObject,
  isJsonString,
  type JsonValue,
} from '../../../base/util/json.js';

/** A person who can read a repository. */
export interface GitHubCollaborator {
  readonly id: number;
  readonly login: string;
}

/** Who can read one repository. */
export interface GitHubRepoAccess {
  readonly repoId: number;
  /** owner/name as GitHub writes it now. */
  readonly repoFullName: string;
  /** The private scope that the webhook gives this repository. A backfill keeps the letters as typed. */
  readonly scope: string;
  readonly people: readonly GitHubCollaborator[];
}

/** The repository to read, the site it is on and the credential that reads it. */
export interface GitHubAccessInput {
  readonly repoFullName: string;
  readonly site: GitHubSite;
  readonly tokenSource: GitHubTokenSource;
  readonly signal?: AbortSignal;
}

function checkRate({ reason }: RateLimitInfo): void {
  if (reason !== 'none') throw new Error('github: rate limit reached');
}

// Only an entry that says it is no person, or cannot read, is left out; one that does not say ends the read.
function personOf(entry: JsonValue): GitHubCollaborator[] {
  const { id, login, type, permissions } = isJsonObject(entry) ? entry : {};
  const pull = isJsonObject(permissions) ? permissions.pull : undefined;
  if (!isJsonNumber(id) || !Number.isInteger(id) || !isJsonString(login) || !isJsonString(type)) {
    throw new Error('github: a collaborator has no id, login or type');
  }
  if (type !== 'User' || pull === false) return [];
  if (pull !== true) throw new Error('github: a collaborator has no read permission field');
  return [{ id, login }];
}

async function collaborators(
  first: string,
  input: GitHubAccessInput,
): Promise<GitHubCollaborator[]> {
  const { tokenSource, signal } = input;
  const origin = new URL(first).origin;
  const people: GitHubCollaborator[] = [];
  const seen = new Set<string>();
  let url: string | null = first;
  while (url !== null) {
    if (seen.has(url)) throw new Error('github: collaborators gave the same page twice');
    seen.add(url);
    const token = await tokenSource();
    const page = await noRedirectGitHubFetcher({ url, token, listUrl: first, signal });
    checkRate(page.rateLimit);
    people.push(...page.items.flatMap(personOf));
    url = sameOriginNext(page.next, origin);
  }
  return people;
}

async function readAccess(input: GitHubAccessInput): Promise<GitHubRepoAccess> {
  const { repoFullName, site, tokenSource, signal } = input;
  const url = `${site.apiBase}/repos/${repoFullName}`;
  const people = await collaborators(`${url}/collaborators?affiliation=all&per_page=100`, input);
  // The repository comes last, so a name that moved while the pages came in is seen.
  const reply = await realGitHubCommitFetcher({ url, token: await tokenSource(), signal });
  checkRate(reply.rateLimit);
  const { id, full_name: name } = reply.commit ?? {};
  if (!isJsonNumber(id) || !isJsonString(name)) {
    throw new Error('github: the repository reply has no id or full_name');
  }
  const scope = scopeFromRepository({ ...syntheticRepository(name), private: true }, site.host);
  return { repoId: id, repoFullName: name, scope, people };
}

function explained(err: GitHubFetchError, name: string): Error {
  if (err.status >= 300 && err.status < 400) {
    return new Error(`github: ${name} was renamed or moved`, { cause: err });
  }
  if (err.status !== 403 && err.status !== 404) return err;
  return new Error(
    `github: cannot read who sees ${name}; install the app on it with Metadata read, or use a ` +
      'token of an organization member with write access and, for a classic token, the scopes ' +
      "repo and read:org; GitHub's secondary rate limit gives the same answer",
    { cause: err },
  );
}

/** A read of who can see one repository. It gives the whole list or rejects. */
export function githubRepoAccessReader(input: GitHubAccessInput): () => Promise<GitHubRepoAccess> {
  const { repoFullName } = input;
  if (!isGitHubRepoFullName(repoFullName)) throw new Error(`"${repoFullName}" is not owner/name`);
  return async () => {
    try {
      return await readAccess(input);
    } catch (err) {
      throw err instanceof GitHubFetchError ? explained(err, repoFullName) : err;
    }
  };
}
