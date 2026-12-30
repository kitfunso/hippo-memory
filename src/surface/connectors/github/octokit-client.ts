/** Octokit-shaped HTTP fetcher for the GitHub backfill; tests inject a fake `GitHubFetcher`. Any
 * non-200 that is not a recognised rate-limit pause MUST throw `GitHubFetchError`, since an empty
 * page would be a silent empty backfill.
 */

import { truncateCodePointSafe } from '../../../base/util/code-point-cut.js';
import { parseRateLimit, type RateLimitInfo } from './ratelimit.js';
import { fetchWithRetry } from '../../../infra/http-retry.js';
import { isJsonObject, type JsonValue } from '../../../base/util/json.js';
import { readCappedJson, readCappedText } from '../../../base/util/capped-json.js';
import { errorFields, errorMessage, fetchErrorMessage, log } from '../../../base/util/log.js';
import { tryParseUrl } from '../../../base/util/net.js';
import { safeCause } from '../../../base/util/safe-cause.js';

export class GitHubFetchError extends Error {
  constructor(
    readonly status: number,
    readonly bodyExcerpt: string,
    readonly url: string,
    options?: ErrorOptions,
  ) {
    super(`GitHub ${status} on ${url}: ${bodyExcerpt}`, options);
    this.name = 'GitHubFetchError';
  }
}

export interface GitHubBackfillPage {
  readonly items: ReadonlyArray<JsonValue>;
  readonly next: string | null;
  readonly rateLimit: RateLimitInfo;
}

export type GitHubFetcher = (args: {
  url: string;
  token: string;
  listUrl?: string;
  signal?: AbortSignal;
}) => Promise<GitHubBackfillPage>;

export type GitHubTokenSource = () => Promise<string>;

type Scrub = (text: string) => string;

export function staticTokenSource(token: string): GitHubTokenSource {
  return () => Promise.resolve(token);
}

const GITHUB_TOKEN_TEXT = /^[A-Za-z0-9_.-]+$/;

export function isGitHubTokenText(token: string): boolean {
  return GITHUB_TOKEN_TEXT.test(token);
}

const TOKEN_WINDOW_CHARS = 8;
const TOKEN_MARK = '[token]';

function redactTokenWindows(text: string, token: string): string {
  if (/[[\]]/.test(token)) throw new Error('a token to redact must not hold [ or ]');
  const windows = new Set<string>();
  for (let i = 0; i + TOKEN_WINDOW_CHARS <= token.length; i++) {
    windows.add(token.slice(i, i + TOKEN_WINDOW_CHARS));
  }
  if (windows.size === 0) return text;
  const covered = new Uint8Array(text.length);
  for (let i = 0; i + TOKEN_WINDOW_CHARS <= text.length; i++) {
    const end = i + TOKEN_WINDOW_CHARS;
    if (windows.has(text.slice(i, end))) covered.fill(1, i, end);
  }
  let out = '';
  for (let i = 0; i < text.length; i++) {
    if (covered[i] === 0) out += text[i];
    else if (i === 0 || covered[i - 1] === 0) out += TOKEN_MARK;
  }
  return out;
}

export function tokenScrub(...tokens: readonly string[]): Scrub {
  return (text) => tokens.reduce((acc, token) => redactTokenWindows(acc, token), text);
}

export function scrubFailure<E>(err: E, scrub: Scrub): Error {
  if (!(err instanceof Error)) return safeCause(err, scrub);
  try {
    err.message = scrub(err.message);
    if (err.stack !== undefined) err.stack = scrub(err.stack);
  } catch {
    return safeCause(err, scrub);
  }
  if (err.cause !== undefined) err.cause = safeCause(err.cause, scrub);
  if (err instanceof GitHubFetchError) {
    Object.assign(err, {
      bodyExcerpt: scrub(err.bodyExcerpt),
      url: scrub(err.url),
    });
  }
  return err;
}

/** Parse the rel="next" URL from an RFC 5988 `Link` header, or null. */
export function parseNextLink(linkHeader: string): string | null {
  if (!linkHeader) return null;
  const re = /<([^>]+)>\s*;\s*rel="next"/;
  const m = linkHeader.match(re);
  return m ? m[1] : null;
}

function headersToRecord(h: Headers): Record<string, string | undefined> {
  const entries: Array<[string, string]> = [];
  h.forEach((v, k) => {
    entries.push([k.toLowerCase(), v]);
  });
  return Object.fromEntries(entries);
}

export function hostAndPath(url: string): string {
  const { origin, pathname } = new URL(url);
  return origin + pathname;
}

export const GITHUB_TIMEOUT_MS = 30_000;
const ERROR_BODY_SNIPPET_CHARS = 256;
const UTF8_MAX_BYTES_PER_CHAR = 4;
// A page is at most 100 items (per_page=100), each with a body of up to 65,536 characters at 4
// bytes, plus its fields.
const GITHUB_MAX_REPLY_BYTES = 32 * 1024 * 1024;

async function readItems(res: Response, listUrl: string, scrub: Scrub): Promise<JsonValue[]> {
  const path = new URL(listUrl).pathname;
  let body: JsonValue;
  try {
    body = await readCappedJson(res, GITHUB_MAX_REPLY_BYTES);
  } catch (err) {
    throw new GitHubFetchError(res.status, scrub(errorMessage(err)), path, {
      cause: safeCause(err, scrub),
    });
  }
  if (!Array.isArray(body)) {
    throw new GitHubFetchError(res.status, 'the reply is not a JSON array', path);
  }
  return body;
}

async function errorExcerpt(res: Response, scrub: Scrub): Promise<string> {
  const body = await readCappedText(res, ERROR_BODY_SNIPPET_CHARS * UTF8_MAX_BYTES_PER_CHAR).catch(
    (err) => {
      log.debug(
        scrub(`github: could not read the ${res.status} error body: ${errorMessage(err)}`),
        errorFields(err, scrub),
      );
      return '';
    },
  );
  return truncateCodePointSafe(scrub(body), ERROR_BODY_SNIPPET_CHARS);
}

function linkHoldsToken(raw: string, href: string, token: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(href);
  } catch {
    return true;
  }
  const lowered = token.toLowerCase();
  return [raw, href, decoded].some((form) => {
    const text = form.toLowerCase();
    return redactTokenWindows(text, lowered) !== text;
  });
}

function checkedNext(raw: string | null, token: string, named: string): string | null {
  if (raw === null) return null;
  const href = tryParseUrl(raw)?.href ?? raw;
  if (linkHoldsToken(raw, href, token)) {
    throw new Error(`GitHub request to ${named} returned a next-page link that carries the token`);
  }
  return href;
}

function scrubFor(token: string): Scrub {
  if (!isGitHubTokenText(token)) {
    throw new Error("the GitHub token must use only letters, digits, '_', '.' and '-'");
  }
  return tokenScrub(token);
}

async function githubRequest(
  url: string,
  auth: { token: string; redirect: RequestRedirect; signal: AbortSignal | undefined },
  scrub: Scrub,
  named: string,
): Promise<Response> {
  const { token, redirect, signal } = auth;
  return fetchWithRetry(
    url,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      redirect,
      signal,
    },
    { timeoutMs: GITHUB_TIMEOUT_MS },
  ).catch((err) => {
    throw new Error(`GitHub request to ${named} failed: ${scrub(fetchErrorMessage(err))}`, {
      cause: safeCause(err, scrub),
    });
  });
}

// SHORTCUT: the scrubs inside fetchPage repeat the exit scrub in realGitHubFetcher as defence in depth.
async function fetchPage(
  url: string,
  token: string,
  scrub: Scrub,
  { listUrl, signal }: { listUrl: string; signal: AbortSignal | undefined },
): Promise<GitHubBackfillPage> {
  const named = hostAndPath(listUrl);
  const res = await githubRequest(url, { token, redirect: 'follow', signal }, scrub, named);
  const finalOrigin = res.url ? tryParseUrl(res.url)?.origin : undefined;
  if (finalOrigin !== undefined && finalOrigin !== new URL(url).origin) {
    throw new Error(`GitHub request to ${named} was redirected to ${finalOrigin}`);
  }
  const headers = headersToRecord(res.headers);
  const rateLimit = parseRateLimit(headers, res.status);

  if (res.status !== 200 && rateLimit.reason === 'none') {
    throw new GitHubFetchError(res.status, await errorExcerpt(res, scrub), named);
  }

  const items = res.status === 200 ? await readItems(res, listUrl, scrub) : [];
  const next = checkedNext(parseNextLink(res.headers.get('link') ?? ''), token, named);
  return { items, next, rateLimit };
}

export const realGitHubFetcher: GitHubFetcher = async ({ url, token, listUrl, signal }) => {
  const scrub = scrubFor(token);
  try {
    return await fetchPage(url, token, scrub, { listUrl: listUrl ?? url, signal });
  } catch (err) {
    throw scrubFailure(err, scrub);
  }
};

const REDIRECT_REFUSED =
  'the redirect was refused; if the repository was renamed, pass its new name to --repo';
const NEEDS_CONTENTS_READ =
  "the token needs Contents read on this repository, or GitHub's secondary rate limit refused " +
  'the request; check the token, then retry later';

function strictStatusError(status: number, named: string): GitHubFetchError {
  let text = 'the request failed';
  if (status >= 300 && status < 400) text = REDIRECT_REFUSED;
  else if (status === 403 || status === 404) text = NEEDS_CONTENTS_READ;
  return new GitHubFetchError(status, text, named);
}

async function strictReply(
  url: string,
  token: string,
  scrub: Scrub,
  { named, signal }: { named: string; signal: AbortSignal | undefined },
): Promise<{ res: Response | null; rateLimit: RateLimitInfo }> {
  const res = await githubRequest(url, { token, redirect: 'manual', signal }, scrub, named);
  const rateLimit = parseRateLimit(headersToRecord(res.headers), res.status);
  if (res.status === 200) return { res, rateLimit };
  await res.body?.cancel().catch((err) => {
    log.debug(`github: could not cancel the ${res.status} reply body`, errorFields(err, scrub));
  });
  if (rateLimit.reason !== 'none') return { res: null, rateLimit };
  throw strictStatusError(res.status, named);
}

async function readStrictJson(res: Response, named: string, scrub: Scrub): Promise<JsonValue> {
  try {
    return await readCappedJson(res, GITHUB_MAX_REPLY_BYTES);
  } catch (err) {
    throw new GitHubFetchError(res.status, scrub(errorMessage(err)), named);
  }
}

export const noRedirectGitHubFetcher: GitHubFetcher = async ({ url, token, listUrl, signal }) => {
  const scrub = scrubFor(token);
  const named = hostAndPath(listUrl ?? url);
  try {
    const { res, rateLimit } = await strictReply(url, token, scrub, { named, signal });
    if (res === null) return { items: [], next: null, rateLimit };
    const body = await readStrictJson(res, named, scrub);
    if (!Array.isArray(body)) {
      throw new GitHubFetchError(res.status, 'the reply is not a JSON array', named);
    }
    const next = checkedNext(parseNextLink(res.headers.get('link') ?? ''), token, named);
    return { items: body, next, rateLimit };
  } catch (err) {
    throw scrubFailure(err, scrub);
  }
};

export interface GitHubCommitReply {
  readonly commit: Record<string, JsonValue> | null;
  readonly next: string | null;
  readonly rateLimit: RateLimitInfo;
}

export type GitHubCommitFetcher = (args: {
  url: string;
  token: string;
  listUrl?: string;
  signal?: AbortSignal;
}) => Promise<GitHubCommitReply>;

export const realGitHubCommitFetcher: GitHubCommitFetcher = async ({
  url,
  token,
  listUrl,
  signal,
}) => {
  const scrub = scrubFor(token);
  const named = hostAndPath(listUrl ?? url);
  try {
    const { res, rateLimit } = await strictReply(url, token, scrub, { named, signal });
    if (res === null) return { commit: null, next: null, rateLimit };
    const body = await readStrictJson(res, named, scrub);
    if (!isJsonObject(body)) {
      throw new GitHubFetchError(res.status, 'the reply is not a JSON object', named);
    }
    const next = checkedNext(parseNextLink(res.headers.get('link') ?? ''), token, named);
    return { commit: body, next, rateLimit };
  } catch (err) {
    throw scrubFailure(err, scrub);
  }
};
