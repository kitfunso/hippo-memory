// A request is checked again once its body is in, so a key revoked while the body came does not count.
import type { IncomingMessage } from 'node:http';
import { HttpError } from '../../base/errors/http-errors.js';

type Stands = () => Promise<boolean>;

// A body that came within this leaves no real window for a revoke, so a sign-in resolver is asked once.
const SLOW_BODY_MS = 1_000;

const admitted = new WeakMap<IncomingMessage, { stands: Stands; at: number }>();

/** Keeps how to ask again whether the caller that auth let in still has the same rights. */
export function noteAdmission(req: IncomingMessage, stands: Stands): void {
  admitted.set(req, { stands, at: performance.now() });
}

/** Call once the body is in and before the request acts. */
export async function recheckAfterBody(req: IncomingMessage): Promise<void> {
  const first = admitted.get(req);
  if (first === undefined || performance.now() - first.at <= SLOW_BODY_MS) return;
  if (await first.stands()) return;
  throw new HttpError(401, 'your access changed while this request was open; send it again');
}
