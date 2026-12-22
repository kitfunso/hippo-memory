import type { Actor } from './types.js';

/** A frozen copy with its own frozen scope lists, so a JS hook that mutates its argument cannot change
 * the request's actor. */
export function frozenActor(actor: Actor): Readonly<Actor> {
  const { scopes, reviewScopes } = actor;
  return Object.freeze({
    ...actor,
    ...(scopes !== undefined && { scopes: Object.freeze([...scopes]) }),
    ...(reviewScopes !== undefined && { reviewScopes: Object.freeze([...reviewScopes]) }),
  });
}
