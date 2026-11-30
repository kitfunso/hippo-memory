// Runs the real GitHub fetcher on a fake reply and reads what it throws, for tests that look for token text in an error.
import { inspect } from 'node:util';
import { vi } from 'vitest';
import { realGitHubFetcher, type GitHubBackfillPage } from '../../src/surface/connectors/github/octokit-client.js';

export function tokenWindows(token: string, size: number): string[] {
  return Array.from({ length: Math.max(0, token.length - size + 1) }, (_, i) => token.slice(i, i + size));
}

export function chainText(err: Error): string {
  const parts: string[] = [];
  for (let e: unknown = err; e instanceof Error; e = e.cause) parts.push(e.message, e.stack ?? '');
  parts.push(inspect(err, { depth: null }));
  return parts.join('\n');
}

export async function failureFor(body: string, status: number, token: string): Promise<Error> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status })),
  );
  try {
    await realGitHubFetcher({
      url: 'https://api.github.com/repos/acme/app/issues',
      token,
    });
  } catch (caught) {
    if (caught instanceof Error) return caught;
  }
  throw new Error('expected an error');
}

export interface FetchOutcome {
  readonly err?: Error;
  readonly page?: GitHubBackfillPage;
}

export async function outcomeFor(reply: () => Response, url: string, token: string): Promise<FetchOutcome> {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => reply()),
  );
  try {
    return { page: await realGitHubFetcher({ url, token }) };
  } catch (caught) {
    if (caught instanceof Error) return { err: caught };
    throw caught;
  }
}

export function outcomeText({ err, page }: FetchOutcome): string {
  return err === undefined ? JSON.stringify(page) : chainText(err);
}
