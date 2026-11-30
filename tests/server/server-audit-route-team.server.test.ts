import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { rmSync } from 'node:fs';
import type { ServerHandle } from '../../src/server.js';
import { sqliteStore } from '../../src/store/sqlite/store.js';
import { makeStore } from '../_helpers/make-root.js';
import { serveAsAdmin } from '../_helpers/admin-server.js';
import { runCliOut } from '../_helpers/run-cli-as.js';

const TEAM_OPS = ['team_grant', 'team_ungrant'] as const;
const ACTOR = 'cli';
const SCOPE = 'slack:private:c1';

interface Row {
  op: string;
  actor: string;
  targetId?: string;
  metadata?: unknown;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('team grant ops through the audit readers', () => {
  let base: string;
  let home: string;
  let handle: ServerHandle;

  beforeEach(async () => {
    ({ base, root: home } = makeStore('audit-route-team'));
    vi.stubEnv('HIPPO_HOME', home);
    handle = await serveAsAdmin({ hippoRoot: home, port: 0 });
    await sqliteStore(home).appendAuditEvents(
      TEAM_OPS.map((op, i) => ({
        tenantId: 'default',
        actor: ACTOR,
        op,
        targetId: `group-${i}`,
        metadata: { event: `ev-${i}`, scope: SCOPE },
      })),
    );
  });

  afterEach(async () => {
    await handle.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('GET /v1/audit?op=team_grant returns exactly its row', async () => {
    const res = await fetch(`${handle.url}/v1/audit?op=team_grant`);
    expect(res.status).toBe(200);
    // SAFETY: the route serializes AuditEvent[]; the assertions below check each field used.
    const body = (await res.json()) as Row[];
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({
      op: 'team_grant',
      actor: ACTOR,
      targetId: 'group-0',
      metadata: { event: 'ev-0', scope: SCOPE },
    });
  });

  it('hippo audit list --op team_ungrant --json returns exactly its row', async () => {
    const env = { ...process.env, HIPPO_HOME: home };
    const out = await runCliOut(['audit', 'list', '--op', 'team_ungrant', '--json'], { env, cwd: base });
    // SAFETY: --json prints the AuditEvent[]; the assertions below check each field used.
    const rows = JSON.parse(out) as Row[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ op: 'team_ungrant', actor: ACTOR, targetId: 'group-1' });
  });
});
