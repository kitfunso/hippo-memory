/** A GitHub reply chooses the `Link` next URL, and an echo of the token in it once reached the error, the log and stderr.
 * A loopback server sends page 1 with such a link; the fetcher must refuse it whole, so page 2 is never asked for
 * and no 8-character window of the token reaches the error, a log line or the CLI output. */

import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  noRedirectGitHubFetcher,
  realGitHubCommitFetcher,
  realGitHubFetcher,
} from '../../src/surface/connectors/github/octokit-client.js';
import type { RateLimitInfo } from '../../src/surface/connectors/github/ratelimit.js';
import { chainText, tokenWindows } from '../_helpers/github-token-leak.js';
import { makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

const WINDOW = 8;
const { privateKey: APP_KEY } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PAT = 'ghp_LINKECHOCANARYABCDEFGHIJKLMNOPQRSTUVWX';
const MINTED = 'ghs_LINKMINTEDCANARYABCDEFGHIJKLMNOPQRSTUV';
const ISSUES_PATH = '/api/v3/repos/acme/demo/issues';
const COMMITS_PATH = '/api/v3/repos/acme/demo/commits';
const REFUSAL = 'returned a next-page link that carries the token';

type Page2 = (res: ServerResponse) => void;

const PAGE2: ReadonlyArray<readonly [string, Page2]> = [
  ['a 404', (res) => res.writeHead(404).end('not found')],
  ['a 200 that is not JSON', (res) => res.writeHead(200).end('not json at all')],
  ['a dropped socket', (res) => res.socket?.destroy()],
  ['a 503', (res) => res.writeHead(503).end('unavailable')],
];

interface LinkServer {
  readonly url: string;
  readonly page2Requests: string[];
  readonly bearers: string[];
  close(): Promise<void>;
}

async function serveLinks(
  next: (origin: string) => string,
  page2: Page2,
  options: { readonly body?: string; readonly linkOnly?: string } = {},
): Promise<LinkServer> {
  const page2Requests: string[] = [];
  const bearers: string[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    bearers.push(req.headers.authorization?.replace('Bearer ', '') ?? '');
    if (req.method === 'POST' && path.endsWith('/access_tokens')) {
      const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
      res.writeHead(201).end(JSON.stringify({ token: MINTED, expires_at: expiresAt }));
    } else if (path.endsWith('/installation')) {
      res.writeHead(200).end(JSON.stringify({ id: 42 }));
    } else if (path.includes('/echo/')) {
      page2Requests.push(path);
      page2(res);
    } else if (options.linkOnly !== undefined && !path.endsWith(options.linkOnly)) {
      res.writeHead(200).end('[]');
    } else {
      // SAFETY: a server listening on TCP has an AddressInfo.
      const { port } = server.address() as AddressInfo;
      res.writeHead(200, { link: `<${next(`http://127.0.0.1:${port}`)}>; rel="next"` }).end(options.body ?? '[]');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // SAFETY: as above.
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    page2Requests,
    bearers,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const withTabs = (token: string): string => token.replace(/.{4}/g, '$&\t');
const percentEncoded = (token: string): string => Array.from(token, (c) => `%${c.charCodeAt(0).toString(16)}`).join('');

const samePath = (token: string) => (origin: string) => `${origin}${ISSUES_PATH}/echo/${token}/x?page=2`;
const otherHost = (token: string) => () => `http://${token}.example.test${ISSUES_PATH}?page=2`;
const lowerCaseHost = (token: string) => () => `http://${token.toLowerCase()}.example.test${ISSUES_PATH}?page=2`;
const normalizedPath = (token: string) => (origin: string) =>
  `${origin}${ISSUES_PATH}/echo/${withTabs(token)}/x?page=2`;
const encodedPath = (token: string) => (origin: string) =>
  `${origin}${ISSUES_PATH}/echo/${percentEncoded(token)}/x?page=2`;

type LinkFor = (token: string) => (origin: string) => string;

const EXTRA_LINKS: ReadonlyArray<readonly [string, LinkFor]> = [
  ['other-origin host in lower case', lowerCaseHost],
  ['same-origin path that the URL parser normalizes into the token', normalizedPath],
  ['same-origin path with the percent-encoded token', encodedPath],
];
const FETCHER_LINKS: ReadonlyArray<readonly [string, LinkFor]> = [
  ['same-origin path', samePath],
  ['other-origin host', otherHost],
  ...EXTRA_LINKS,
];

type PageFetcher = (args: {
  url: string;
  token: string;
  listUrl?: string;
}) => Promise<{ readonly rateLimit: RateLimitInfo }>;

const FETCHERS: ReadonlyArray<readonly [string, PageFetcher, string]> = [
  ['realGitHubFetcher', realGitHubFetcher, '[]'],
  ['noRedirectGitHubFetcher', noRedirectGitHubFetcher, '[]'],
  ['realGitHubCommitFetcher', realGitHubCommitFetcher, '{}'],
];

async function failureOf(run: Promise<unknown>): Promise<Error> {
  try {
    await run;
  } catch (err) {
    if (err instanceof Error) return err;
    throw err;
  }
  throw new Error('the fetch did not fail');
}

const leaked = (text: string, secret: string): string[] =>
  tokenWindows(secret.toLowerCase(), WINDOW).filter((w) => text.toLowerCase().includes(w));

describe('a Link next URL that echoes the token', () => {
  let server: LinkServer | undefined;

  beforeEach(() => {
    vi.stubEnv('HIPPO_LOG', 'debug');
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function backfill(
    auth: 'pat' | 'app',
    url: string,
    ...flags: string[]
  ): Promise<{ stdout: string; stderr: string; status: number }> {
    const { base, root } = makeStore('gh-link-echo');
    const env: NodeJS.ProcessEnv = { ...process.env, HIPPO_HOME: root, HIPPO_LOG: 'debug', GITHUB_ENTERPRISE_URL: url };
    if (auth === 'pat') {
      env.GITHUB_TOKEN = PAT;
    } else {
      const pem = join(base, 'app.pem');
      writeFileSync(pem, APP_KEY.export({ type: 'pkcs8', format: 'pem' }));
      Object.assign(env, { GITHUB_APP_ID: '123', GITHUB_APP_PRIVATE_KEY_FILE: pem });
      delete env.GITHUB_TOKEN;
    }
    const r = await runCliAs(['github', 'backfill', '--repo', 'acme/demo', ...flags], { cwd: base, env });
    return { stdout: r.stdout, stderr: r.stderr, status: r.status };
  }

  const cases = (['pat', 'app'] as const).flatMap((auth) => [
    ...PAGE2.map(([name, page2]) => ({ auth, where: `same-origin path, page 2 is ${name}`, page2, link: samePath })),
    { auth, where: 'other-origin host', page2: PAGE2[0]![1], link: otherHost },
    ...EXTRA_LINKS.map(([where, link]) => ({ auth, where, page2: PAGE2[0]![1], link })),
  ]);

  it.each(cases)('for $auth auth refuses a link with the token in its $where', async ({ auth, page2, link }) => {
    const token = auth === 'pat' ? PAT : MINTED;
    server = await serveLinks(link(token), page2);

    const r = await backfill(auth, server.url);
    const shown = `${r.stdout}\n${r.stderr}`;
    const jwts = server.bearers.filter((b) => b !== PAT && b !== MINTED);

    expect(r.status).toBe(3);
    expect(r.stderr).toContain('backfill failed:');
    expect(r.stderr).toContain(REFUSAL);
    expect(server.page2Requests).toEqual([]);
    expect(leaked(shown, token)).toEqual([]);
    for (const jwt of jwts) expect(leaked(shown, jwt)).toEqual([]);
  });

  describe.each(FETCHERS)('%s', (_name, fetcher, body) => {
    it.each(FETCHER_LINKS)(
      'names only the request host and path in the fetcher error for an %s echo',
      async (_where, link) => {
        server = await serveLinks(link(PAT), PAGE2[0]![1], { body });
        const url = `${server.url}${ISSUES_PATH}?page=1`;

        const err = await failureOf(fetcher({ url, token: PAT }));

        expect(err.message).toBe(`GitHub request to ${server.url}${ISSUES_PATH} ${REFUSAL}`);
        expect(server.page2Requests).toEqual([]);
        expect(leaked(chainText(err), PAT)).toEqual([]);
      },
    );

    it('names the first page, not the current one, when a later page fails', async () => {
      server = await serveLinks(samePath('clean'), PAGE2[0]![1], { body });
      const url = `${server.url}${ISSUES_PATH}/echo/clean/x?page=2`;

      const err = await failureOf(fetcher({ url, token: PAT, listUrl: `${server.url}${ISSUES_PATH}?page=1` }));

      expect(err.message).toContain(`GitHub 404 on ${server.url}${ISSUES_PATH}:`);
      expect(err.message).not.toContain('/echo/');
    });
  });

  it('refuses a commit list link with the token on a --lessons backfill', async () => {
    const link = (origin: string) => `${origin}${COMMITS_PATH}/echo/${PAT}/x?page=2`;
    server = await serveLinks(link, PAGE2[0]![1], { linkOnly: '/commits' });

    const r = await backfill('pat', server.url, '--lessons');
    const shown = `${r.stdout}\n${r.stderr}`;

    expect(r.status).toBe(3);
    expect(r.stderr).toContain('backfill failed:');
    expect(r.stderr).toContain(`GitHub request to ${server.url}${COMMITS_PATH} ${REFUSAL}`);
    expect(server.page2Requests).toEqual([]);
    expect(leaked(shown, PAT)).toEqual([]);
  });

  it('names the first page, not the next link, when a later page fails', async () => {
    server = await serveLinks(samePath('clean'), PAGE2[0]![1]);

    const r = await backfill('pat', server.url);

    expect(r.status).toBe(3);
    expect(r.stderr).toContain(`backfill failed: GitHub 404 on ${server.url}${ISSUES_PATH}: not found`);
    expect(server.page2Requests).toEqual([`${ISSUES_PATH}/echo/clean/x`]);
  });
});
