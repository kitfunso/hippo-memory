import { describe, it, expect, beforeEach } from 'vitest';
import { join } from 'node:path';
import { parkInDlq } from '../../src/surface/connectors/dlq.js';
import { githubDlq } from '../../src/surface/connectors/github/dlq.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeStore } from '../_helpers/make-root.js';
import { runCliAs } from '../_helpers/run-cli-as.js';

describe('hippo github dlq list for rows no tenant owns', () => {
  let root: string;
  let hippoRoot: string;

  beforeEach(() => {
    ({ base: root, root: hippoRoot } = makeStore('github-cli-unroutable'));
  });

  it('C1. dlq list with HIPPO_TENANT=__unroutable__ prints the rows no tenant owns, and no tenant own rows', async () => {
    for (const [tenantId, error] of [
      [null, 'err-none'],
      ['default', 'err-default'],
    ] as const) {
      await parkInDlq(githubDlq, sqliteStore(hippoRoot), {
        tenantId,
        rawPayload: '{}',
        error,
        bucket: 'unhandled',
      });
    }

    const r = await runCliAs(['github', 'dlq', 'list'], {
      cwd: root,
      env: { ...process.env, HIPPO_HOME: join(root, '.hippo'), HIPPO_TENANT: '__unroutable__' },
    });

    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/err-none/);
    expect(r.stdout).toMatch(/__unroutable__/);
    expect(r.stdout).not.toMatch(/err-default/);
  });
});
