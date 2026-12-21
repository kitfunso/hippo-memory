// The 'dashboard-session' auth kind: a one-time URL ticket, then a session cookie that only
// dashboard rows read, so a cookie never reaches a /v1 route.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TLSSocket } from 'node:tls';
import { HttpError } from '../../base/errors/http-errors.js';
import { DAY_MS, MINUTE_MS } from '../../base/util/time.js';
import { isLoopbackAddress } from '../../base/util/net.js';
import { log } from '../../base/util/log.js';
import { isCrossSite, isHeaderString } from '../http/http-util.js';
import { isForeignPage } from './auth.js';
import { parseRequest } from './request.js';

/** The one tailnet name and login `hippo dashboard --tailscale-host --tailscale-login` trusts. */
export interface TailscaleTrust {
  /** The machine's MagicDNS name, lower case, such as `box.tail1234.ts.net`. */
  readonly host: string;
  /** The `Tailscale-User-Login` that `tailscale serve` sets for the one person let in, lower case. */
  readonly login: string;
  /** The 32 hex chars `tailscale serve` puts first in every path it forwards; only that path proves a request came through serve. */
  readonly secret: string;
}

// Requests whose first path segment was the serve secret, which the listener strips before routing.
const viaServe = new WeakSet<IncomingMessage>();

/** Strips the serve secret off the front of the request path and marks the request as one that came through `tailscale serve`; any other request is left as it is. */
export function takeServePrefix(req: IncomingMessage, secret: string): void {
  const match = /^\/([^/?#]*)(.*)$/s.exec(req.url ?? '');
  if (match === null || !sameSecret(match[1], secret)) return;
  const rest = match[2] ?? '';
  req.url = rest.startsWith('/') ? rest : `/${rest}`;
  viaServe.add(req);
}

/** The secret a dashboard started with, which keys its cookies and never leaves the server, the
 * port it asked for, which names the cookie until the socket says, and the tickets it handed
 * out. */
export interface DashboardAccess {
  readonly token: string;
  readonly port: number;
  readonly tickets: DashboardTickets;
  /** Set only in Tailscale mode, which is off unless the operator names both values. */
  readonly tailscale?: TailscaleTrust;
}

/** How the request proved itself: a ticket in its URL, which the page route then moves it off,
 * the cookie, or the login `tailscale serve` vouched for. */
export type DashboardSession = 'ticket' | 'cookie' | 'tailscale';

/** The one-time tickets a dashboard URL carries in place of the per-start token. */
export interface DashboardTickets {
  /** A fresh ticket for the URL `hippo dashboard` writes. */
  mint(nowMs: number): string;
  /** Spends `given` when it is a live ticket: true once, within ten minutes of its minting. */
  redeem(given: string | undefined, nowMs: number): boolean;
}

const FOREIGN = 'cross-site or non-local request refused';

// Every path outside the JSON API is the app's, routed in the browser, so any of them may be a page load.
export const PAGE_PATH = /^\/(?!api\/).*$/;

const UNAUTHORIZED =
  'Unauthorized: open the dashboard with the URL `hippo dashboard` printed; it carries the access token.';

// The server refuses a cookie older than this too, since a browser that restores its session
// ignores Max-Age.
const COOKIE_MAX_AGE_S = DAY_MS / 1000;

// A URL that history, a bookmark or a copied file still holds then opens nothing.
const TICKET_TTL_MS = 10 * MINUTE_MS;

function sameSecret(given: string | undefined, secret: string): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Tickets held in memory with their mint times; a late one is dropped at the next mint or
 * redeem. */
export function dashboardTickets(): DashboardTickets {
  const minted = new Map<string, number>();
  const dropLate = (nowMs: number): void => {
    for (const [ticket, at] of minted) if (nowMs - at >= TICKET_TTL_MS) minted.delete(ticket);
  };
  return {
    mint(nowMs) {
      dropLate(nowMs);
      const ticket = randomBytes(32).toString('base64url');
      minted.set(ticket, nowMs);
      return ticket;
    },
    redeem(given, nowMs) {
      dropLate(nowMs);
      for (const ticket of minted.keys()) {
        if (sameSecret(given, ticket)) return minted.delete(ticket);
      }
      return false;
    },
  };
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** The session cookie's value: the issue time and a MAC of it with the token, so a read of the
 * browser's cookie store never yields the token and the server can age the cookie out. */
function sessionValue(token: string, port: number, issuedAtMs: number): string {
  const mac = createHmac('sha256', token)
    .update(`hippo-dashboard-session:${port}:${issuedAtMs}`)
    .digest('hex');
  return `${issuedAtMs}.${mac}`;
}

/** Whether `given` is a cookie this token issued for this port, within the cookie's Max-Age. */
function liveSession(
  given: string | undefined,
  token: string,
  port: number,
  nowMs: number,
): boolean {
  const issuedAtMs = Number(given?.split('.', 1)[0]);
  if (
    !Number.isSafeInteger(issuedAtMs) ||
    issuedAtMs > nowMs ||
    nowMs - issuedAtMs >= COOKIE_MAX_AGE_S * 1000
  ) {
    return false;
  }
  return sameSecret(given, sessionValue(token, port, issuedAtMs));
}

export interface PassDashboardSessionOptions {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly query: URLSearchParams;
  readonly access: DashboardAccess;
  readonly now?: () => number;
}

// A link followed from another site only shows the page to its own user, and framing is refused.
function isPageNavigation(req: IncomingMessage): boolean {
  const { headers } = req;
  return (
    req.method === 'GET' &&
    headers['sec-fetch-mode'] === 'navigate' &&
    headers['sec-fetch-dest'] === 'document' &&
    PAGE_PATH.test(parseRequest(req).path)
  );
}

/** A request for the tailnet name: serve strips any client `Tailscale-User-*` header, so only serve sets the login. */
function passTailscale(req: IncomingMessage, trust: TailscaleTrust): 'tailscale' {
  const foreign = isCrossSite(req, 'https:') && !isPageNavigation(req);
  // Serve strips a forged login, but a local process can skip serve and set Host itself; only serve knows the secret path.
  if (!viaServe.has(req) || !isLoopbackAddress(req.socket.remoteAddress) || foreign) {
    throw new HttpError(403, FOREIGN);
  }
  const given = req.headers['tailscale-user-login'];
  const login = isHeaderString(given) ? given : undefined;
  if (login?.toLowerCase() !== trust.login) {
    // The reply names no login; this line does, so a mistyped --tailscale-login shows.
    log.warn('tailscale login refused', { login });
    throw new HttpError(403, 'Tailscale login missing or not the one this dashboard trusts');
  }
  return 'tailscale';
}

/** The dashboard gate: Tailscale login, ticket or cookie; a foreign page is a 403, anything else a 401. */
export function passDashboardSession({
  req,
  res,
  query,
  access,
  now = Date.now,
}: PassDashboardSessionOptions): DashboardSession {
  const { tailscale } = access;
  // Serve on an https port other than 443 keeps the port in Host; isCrossSite still compares the full Host.
  const name = req.headers.host?.toLowerCase().replace(/:\d+$/, '');
  if (tailscale !== undefined && name === tailscale.host) {
    return passTailscale(req, tailscale);
  }
  if (isForeignPage(req)) throw new HttpError(403, FOREIGN);
  const port = req.socket.localPort ?? access.port;
  // Cookies ignore the port, so the name carries it: two dashboards on one host keep separate
  // sessions.
  const cookieName = `hippo_dashboard_${port}`;
  // The ticket rides under the `token` key, so the URL keeps the shape users and scripts know.
  if (access.tickets.redeem(query.get('token') ?? undefined, now())) {
    // A session minted over TLS must never travel over plain HTTP; the plain loopback listener
    // cannot promise Secure.
    const secure = req.socket instanceof TLSSocket ? '; Secure' : '';
    const value = sessionValue(access.token, port, now());
    res.setHeader(
      'Set-Cookie',
      `${cookieName}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_S}${secure}`,
    );
    return 'ticket';
  }
  if (liveSession(cookieValue(req.headers.cookie, cookieName), access.token, port, now())) {
    return 'cookie';
  }
  throw new HttpError(401, UNAUTHORIZED);
}
