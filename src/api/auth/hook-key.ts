import { HOOK_AUDIENCE } from '../../base/scope/hook-audience.js';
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
  const scopes = [HOOK_AUDIENCE];
  const audienceMint = { ...mint, scopes, metadata: { ...mint.metadata, scopes } };
  await ctx.store.keyWrites.changeApiKey('create', audienceMint);
  return createResult(audienceMint, plaintext);
}
