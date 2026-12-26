import { githubAuthFromEnv } from './github-auth.js';
import { githubRepoAccessReader, type GitHubRepoAccess } from '../connectors/github/access.js';
import { githubSiteFromEnv } from '../connectors/github/webhook.js';

/** Reads who can see one repository, with the site and the credential that `hippo github backfill`
 * takes from the environment. */
export function githubRepoAccessFromEnv(
  repoFullName: string,
  signal?: AbortSignal,
): () => Promise<GitHubRepoAccess> {
  const site = githubSiteFromEnv();
  const { source } = githubAuthFromEnv({ site, repoFullName, signal });
  return githubRepoAccessReader({ repoFullName, site, tokenSource: source, signal });
}
