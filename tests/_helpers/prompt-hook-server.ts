import { vi } from 'vitest';
import { request as httpRequest } from 'node:http';
import { adminActor } from '../../src/api/index.js';
import { authCreateHookKey } from '../../src/api/auth/hook-key.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import type { ServerHandle } from '../../src/server.js';
import { apiCtx } from './api-ctx.js';
import { createMemory } from './default-half-life-memory.js';
import { makeStore, type MakeRootOptions } from './make-root.js';
import { writeEntry } from './root-forms.js';
import { newRoot, start } from './store-worker-server.js';

export interface PromptHookSeed {
  readonly config: MakeRootOptions['config'];
  readonly pin: string;
  readonly recalled: string;
}

export async function promptHookServer(label: string, { config, pin, recalled }: PromptHookSeed) {
  const home = newRoot(`${label}-home`);
  vi.stubEnv('HIPPO_HOME', home);
  const proj = makeStore(`${label}-proj`, { config });
  writeEntry(proj.root, { ...createMemory(pin), pinned: true });
  writeEntry(proj.root, createMemory(recalled));
  registerWorkspace(home, proj.base);
  const homeCtx = apiCtx(home, 'default', adminActor('test'));
  let hookKey: string;
  try {
    hookKey = (await authCreateHookKey(homeCtx, { label: 'prompt-hook' })).plaintext;
  } finally {
    await homeCtx.store.close();
  }
  const server = await start(home);
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${hookKey}` };
  const postPrompt = (sessionId: string, extra: Record<string, string> = {}, signal?: AbortSignal): Promise<Response> =>
    fetch(`${server.url}/v1/context/prompt`, {
      method: 'POST',
      headers: { ...headers, ...extra },
      body: JSON.stringify({
        session_id: sessionId,
        prompt: 'what does the deploy need first',
        cwd: proj.base,
        hook_event_name: 'UserPromptSubmit',
      }),
      signal,
    });
  return { home, root: proj.root, cwd: proj.base, hookKey, headers, server, postPrompt };
}

export async function hookHealth(server: ServerHandle) {
  // SAFETY: the loopback /health body carries these counts as numbers; the assertions on them would fail on anything else.
  return (await (await fetch(`${server.url}/health`)).json()) as {
    store_jobs_expired: number;
    store_workers_replaced: number;
    handler_deadlines: number;
  };
}

export function isRecallArgs(args: readonly unknown[]): boolean {
  const [, request] = args;
  return request instanceof Object && 'recall' in request && request.recall !== undefined;
}

export async function promptWithDeadline(
  route: Pick<Awaited<ReturnType<typeof promptHookServer>>, 'server' | 'postPrompt'> & { readonly release: () => void },
  sessionId: string,
  deadlineMs: number,
  headers: Record<string, string> = {},
) {
  const before = await hookHealth(route.server);
  vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', String(deadlineMs));
  try {
    const res = await route.postPrompt(sessionId, headers);
    return { status: res.status, body: await res.text(), requestId: res.headers.get('x-request-id'), before };
  } finally {
    vi.stubEnv('HIPPO_REQUEST_DEADLINE_MS', '0');
    route.release();
  }
}

export function startRawPrompt(serverUrl: string, target: string, hookKey: string, bodyJson: string) {
  const endpoint = new URL(serverUrl);
  const req = httpRequest({
    host: endpoint.hostname,
    port: Number(endpoint.port),
    method: 'POST',
    path: target,
    agent: false,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${hookKey}`,
      'x-claude-hippo-dedupe': 'off',
    },
  });
  let earlyOutcome: string | undefined;
  const settled = new Promise<void>((resolve) => {
    req.once('error', () => undefined);
    req.once('response', (res) => {
      earlyOutcome = `unexpected status ${res.statusCode}`;
      res.resume();
    });
    req.once('close', resolve);
  });
  req.end(bodyJson);
  return {
    req,
    settled,
    earlyOutcome: () => earlyOutcome,
  };
}
