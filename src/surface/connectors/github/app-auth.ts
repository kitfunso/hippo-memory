/** GitHub App auth for the backfill: signs the App JWT and trades it for installation tokens, which
 * live one hour. It never reads env, and no key, JWT, token or reply body reaches an error or a log.
 */

import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import {
  hostAndPath,
  isGitHubTokenText,
  scrubFailure,
  tokenScrub,
  GITHUB_TIMEOUT_MS,
  type GitHubTokenSource,
} from './octokit-client.js';
import type { GitHubSite } from './site.js';
import { fetchWithRetry } from '../../../infra/http-retry.js';
import { readCappedJson } from '../../../base/util/capped-json.js';
import {
  isJsonNumber,
  isJsonObject,
  isJsonString,
  type JsonValue,
} from '../../../base/util/json.js';
import { errorFields, errorMessage, fetchErrorMessage, log } from '../../../base/util/log.js';
import { safeCause } from '../../../base/util/safe-cause.js';
import { MINUTE_MS } from '../../../base/util/time.js';

const REMINT_MARGIN_MS = 5 * MINUTE_MS;
const MAX_TOKEN_TTL_MS = 60 * MINUTE_MS;
const MAX_REPLY_BYTES = 1024 * 1024;
const JWT_BACKDATE_S = 60;
const JWT_LIFETIME_S = 540;
const INSTALLATION_HINT =
  "; set GITHUB_APP_INSTALLATION_ID, use the repository's current name, " +
  'or check that the App is installed on it.';
const UNAUTHORIZED_HINT = "; check GITHUB_APP_ID, the key file and this machine's clock.";
const RETRY_HINT = '; GitHub is unavailable or rate limited, so try again later.';

export function parseAppPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error('GITHUB_APP_PRIVATE_KEY_FILE is not a PEM private key.');
  }
  if (key.asymmetricKeyType !== 'rsa') {
    throw new Error(
      'GITHUB_APP_PRIVATE_KEY_FILE is not an RSA private key; GitHub App keys are RSA.',
    );
  }
  return key;
}

const base64url = (input: string): string => Buffer.from(input).toString('base64url');

export interface AppJwtInput {
  readonly appId: string;
  readonly privateKey: KeyObject;
  readonly nowMs: number;
}

export function signAppJwt({ appId, privateKey, nowMs }: AppJwtInput): string {
  const nowS = Math.floor(nowMs / 1000);
  const iss = /^[0-9]+$/.test(appId) ? Number(appId) : appId;
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = {
    iat: nowS - JWT_BACKDATE_S,
    exp: nowS + JWT_LIFETIME_S,
    iss,
  };
  const payload = base64url(JSON.stringify(claims));
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), privateKey);
  return `${header}.${payload}.${signature.toString('base64url')}`;
}

function installationTokenUrl(site: GitHubSite, installationId: string): string {
  return `${site.apiBase}/app/installations/${installationId}/access_tokens`;
}

function repoInstallationUrl(site: GitHubSite, repoFullName: string): string {
  return `${site.apiBase}/repos/${repoFullName}/installation`;
}

// SHORTCUT: the scrubs on the sites below repeat the exit scrub in appTokenSource as defence in depth.
const scrubJwt = (jwt: string): ((text: string) => string) => tokenScrub(jwt);

const tokenRequestAt = (url: string): string => `GitHub App token request to ${hostAndPath(url)}`;
const lookupAt = (url: string): string => `GitHub App installation lookup at ${hostAndPath(url)}`;

async function appRequest(
  url: string,
  jwt: string,
  where: string,
  { body, signal }: { body?: string; signal: AbortSignal | undefined },
): Promise<Response> {
  const headers = new Headers({
    Authorization: `Bearer ${jwt}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  });
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  return fetchWithRetry(
    url,
    {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body,
      redirect: 'manual',
      signal,
    },
    { timeoutMs: GITHUB_TIMEOUT_MS, retryTransport: true },
  ).catch((err) => {
    const scrub = scrubJwt(jwt);
    throw new Error(`${where} failed: ${scrub(fetchErrorMessage(err))}`, {
      cause: safeCause(err, scrub),
    });
  });
}

async function cancelBody(res: Response, jwt: string): Promise<void> {
  const scrub = scrubJwt(jwt);
  try {
    await res.body?.cancel();
  } catch (err) {
    log.debug(
      scrub(`github app: could not cancel the reply body: ${errorMessage(err)}`),
      errorFields(err, scrub),
    );
  }
}

async function readJsonReply(res: Response, failure: string, jwt: string): Promise<JsonValue> {
  try {
    return await readCappedJson(res, MAX_REPLY_BYTES);
  } catch (err) {
    throw new Error(failure, { cause: safeCause(err, scrubJwt(jwt)) });
  }
}

function mintHint(status: number): string {
  if (status === 401) return UNAUTHORIZED_HINT;
  if (status === 404 || status === 422) return INSTALLATION_HINT;
  return status === 429 || status >= 500 ? RETRY_HINT : '';
}

function lookupHint(status: number): string {
  if (status === 401) return UNAUTHORIZED_HINT;
  if (status === 301 || status === 302 || status === 404) return INSTALLATION_HINT;
  return status === 429 || status >= 500 ? RETRY_HINT : '';
}

async function lookupInstallation(
  { site, repoFullName, signal }: AppTokenSourceOptions,
  jwt: string,
): Promise<string> {
  const url = repoInstallationUrl(site, repoFullName);
  const res = await appRequest(url, jwt, lookupAt(url), { signal });
  if (res.status !== 200) {
    await cancelBody(res, jwt);
    throw new Error(`${lookupAt(url)} failed: HTTP ${res.status}${lookupHint(res.status)}`);
  }
  const failure = `GitHub App installation reply from ${hostAndPath(url)} has no installation id`;
  const body = await readJsonReply(res, failure, jwt);
  const id = isJsonObject(body) ? body.id : undefined;
  if (!isJsonNumber(id) || !Number.isSafeInteger(id) || id <= 0) throw new Error(failure);
  return String(id);
}

interface MintedToken {
  readonly token: string;
  readonly ttlMs: number;
}

async function readMintReply(
  res: Response,
  url: string,
  wallAtMintStart: number,
  jwt: string,
): Promise<MintedToken> {
  const failure = `GitHub App token reply from ${hostAndPath(url)} has no token or expiry`;
  const body = await readJsonReply(res, failure, jwt);
  const token = isJsonObject(body) ? body.token : undefined;
  const expiresAt = isJsonObject(body) ? body.expires_at : undefined;
  if (!isJsonString(token) || !isJsonString(expiresAt) || !isGitHubTokenText(token)) {
    throw new Error(failure);
  }
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) throw new Error(failure);
  const ttlMs = Math.min(expiresMs - wallAtMintStart, MAX_TOKEN_TTL_MS);
  if (ttlMs <= 0) throw new Error(failure);
  return { token, ttlMs };
}

async function mintInstallationToken(
  { site, repoFullName, signal }: AppTokenSourceOptions,
  installationId: string,
  jwt: string,
  wallAtMintStart: number,
): Promise<MintedToken> {
  const repoName = repoFullName.slice(repoFullName.indexOf('/') + 1);
  const url = installationTokenUrl(site, installationId);
  const body = JSON.stringify({ repositories: [repoName] });
  const res = await appRequest(url, jwt, tokenRequestAt(url), { body, signal });
  if (res.status !== 201) {
    await cancelBody(res, jwt);
    throw new Error(`${tokenRequestAt(url)} failed: HTTP ${res.status}${mintHint(res.status)}`);
  }
  return readMintReply(res, url, wallAtMintStart, jwt);
}

export interface AppTokenSourceOptions {
  readonly appId: string;
  readonly privateKey: KeyObject;
  readonly installationId?: string;
  readonly site: GitHubSite;
  readonly repoFullName: string;
  readonly signal?: AbortSignal;
  readonly wall?: () => number;
  readonly mono?: () => number;
}

interface CachedToken {
  readonly token: string;
  readonly deadlineMono: number;
  readonly deadlineWall: number;
}

export function appTokenSource(opts: AppTokenSourceOptions): GitHubTokenSource {
  const { appId, privateKey } = opts;
  const wall = opts.wall ?? Date.now;
  const mono = opts.mono ?? (() => performance.now());
  let installationId = opts.installationId;
  let cached: CachedToken | undefined;
  return async () => {
    if (
      cached !== undefined &&
      Math.min(cached.deadlineMono - mono(), cached.deadlineWall - wall()) > REMINT_MARGIN_MS
    ) {
      return cached.token;
    }
    const wallAtMintStart = wall();
    const monoAtMintStart = mono();
    const jwt = signAppJwt({ appId, privateKey, nowMs: wallAtMintStart });
    let minted: MintedToken;
    try {
      installationId ??= await lookupInstallation(opts, jwt);
      minted = await mintInstallationToken(opts, installationId, jwt, wallAtMintStart);
    } catch (err) {
      throw scrubFailure(err, scrubJwt(jwt));
    }
    const { token, ttlMs } = minted;
    cached = {
      token,
      deadlineMono: monoAtMintStart + ttlMs,
      deadlineWall: wallAtMintStart + ttlMs,
    };
    return token;
  };
}
