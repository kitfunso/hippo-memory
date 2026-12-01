import { BadRequestError } from '../errors/api-errors.js';

export const HOOK_AUDIENCE = 'route:context-prompt';

/** The one audience a key can be minted for: the prompt hook route. */
export type HookAudience = typeof HOOK_AUDIENCE;

/** Refuses any audience list but the prompt hook's, so a mint meant to open one route cannot make
 * an ordinary key. */
export function assertHookAudience(scopes: readonly string[]): void {
  if (scopes.length === 1 && scopes[0] === HOOK_AUDIENCE) return;
  throw new BadRequestError(
    `an audience key opens only ${HOOK_AUDIENCE}, so its scopes must be exactly that, not ${JSON.stringify(scopes)}`,
  );
}

const API_KEY_SUBJECT = 'api_key:';

export interface AudienceIdentity {
  readonly subject: string;
  readonly scopes?: readonly string[];
}

export function withoutHookAudience(scopes: readonly string[]): readonly string[] {
  return scopes.filter((scope) => scope !== HOOK_AUDIENCE);
}

export function isHookAudienceKey({ subject, scopes }: AudienceIdentity): boolean {
  return subject.startsWith(API_KEY_SUBJECT) && scopes?.includes(HOOK_AUDIENCE) === true;
}
