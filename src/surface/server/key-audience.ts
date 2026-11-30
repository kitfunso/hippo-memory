import { HttpError } from '../../base/errors/http-errors.js';
import { isHookAudienceKey, type AudienceIdentity } from '../../base/scope/hook-audience.js';

export type KeyAudience = 'api' | 'prompt-hook';

const HOOK_KEY_ONLY = 'this key opens only POST /v1/context/prompt';
const HOOK_ROUTE_ONLY =
  'POST /v1/context/prompt takes only a prompt hook key; mint one with `hippo auth create --hook`';

export function assertKeyAudience(id: AudienceIdentity, audience: KeyAudience): void {
  if (isHookAudienceKey(id) === (audience === 'prompt-hook')) return;
  throw new HttpError(403, audience === 'api' ? HOOK_KEY_ONLY : HOOK_ROUTE_ONLY);
}
