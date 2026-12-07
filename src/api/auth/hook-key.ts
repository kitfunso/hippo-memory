import { HOOK_AUDIENCE } from '../../base/scope/api-key.js';
import { StoreNotPortedError } from '../../base/util/store-blocked.js';
import type { Context } from '../types.js';
import {
  adminKeyMint,
  assertKeyMinter,
  createResult,
  type AuthCreateOptions,
  type AuthCreateResult,
} from './auth.js';

export type AuthCreateHookKeyOptions = Omit<AuthCreateOptions, 'role'>;

export async function authCreateHookKey(
  ctx: Context,
  opts: AuthCreateHookKeyOptions,
): Promise<AuthCreateResult> {
  const memberKey = { ...opts, role: 'member' } as const;
  assertKeyMinter(ctx, memberKey);
  const { keyWrites } = ctx.store;
  if (keyWrites.createAudienceKey === undefined) {
    throw new StoreNotPortedError(ctx.store.kind, 'keyWrites.createAudienceKey');
  }
  const { plaintext, mint } = adminKeyMint(ctx, memberKey);
  const audienceMint = {
    ...mint,
    scopes: [HOOK_AUDIENCE] as const,
    metadata: { ...mint.metadata, scopes: [HOOK_AUDIENCE] },
  };
  await keyWrites.createAudienceKey(audienceMint);
  return createResult(audienceMint, plaintext);
}
