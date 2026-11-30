export const HOOK_AUDIENCE = 'route:context-prompt';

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
