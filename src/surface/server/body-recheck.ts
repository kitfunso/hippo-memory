// A request is checked again once its body is in, so a key revoked while the body came does not count.
import type { IncomingMessage } from 'node:http';
import { HttpError } from '../../base/errors/http-errors.js';

type Stands = () => Promise<boolean>;

const admitted = new WeakMap<IncomingMessage, Stands>();

/** Keeps how to ask again whether the caller that auth let in still has the same rights. */
export function noteAdmission(req: IncomingMessage, stands: Stands): void {
  admitted.set(req, stands);
}

/** Call once the body is in and before the request acts. */
export async function recheckAfterBody(req: IncomingMessage): Promise<void> {
  const stands = admitted.get(req);
  if (stands === undefined || (await stands())) return;
  throw new HttpError(401, 'your access changed while this request was open; send it again');
}
