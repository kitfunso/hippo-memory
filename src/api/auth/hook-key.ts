import { HOOK_AUDIENCE } from '../../base/scope/api-key.js';
import { StoreNotPortedError } from '../../base/util/store-blocked.js';
import type { Context } from '../types.js';
import {
  adminKeyMint,
  createResult,
  type AuthCreateOptions,
  type AuthCreateResult,
} from './auth.js';

export type AuthCreateHookKeyOptions = Omit<AuthCreateOptions, 'role'>;

export async function authCreateHookKey(
  ctx: Context,
  opts: AuthCreateHookKeyOptions,
): Promise<AuthCreateResult> {
  const { plaintext, mint } = adminKeyMint(ctx, { ...opts, role: 'member' });
  const { keyWrites } = ctx.store;
  if (keyWrites.createAudienceKey === undefined) {
    throw new StoreNotPortedError(ctx.store.kind, 'keyWrites.createAudienceKey');
  }
  const audienceMint = {
    ...mint,
    scopes: [HOOK_AUDIENCE] as const,
    metadata: { ...mint.metadata, scopes: [HOOK_AUDIENCE] },
  };
  await keyWrites.createAudienceKey(audienceMint);
  return createResult(audienceMint, plaintext);
}
