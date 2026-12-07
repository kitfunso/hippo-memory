import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spool } from '../../src/infra/compaction-spool.js';
import { printDashboardBanner } from '../../src/surface/cli/dashboard-banner.js';
import { appendSessionEndCloseLog } from '../../src/surface/cli/hook-runtime.js';
import { makeStore } from '../_helpers/make-root.js';
import { arr, forAll, pick } from '../_helpers/property.js';
import { initTestStore } from '../_helpers/store-template.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const WRITERS = {
  spool: (root: string) =>
    spool({
      hippoRoot: root,
      tenantId: 'default',
      payload: { sessionId: 's1', trigger: null, cwd: null, transcriptPath: null, compactSummary: null },
      text: { summary: 'kept', items: [] },
      at: new Date(),
    }),
  dashboardUrl: (root: string) =>
    printDashboardBanner({ hippoRoot: root, port: 4321, ticket: 'ticket', staticRoot: null, platform: 'linux' }),
  sessionEndLog: (root: string) => appendSessionEndCloseLog(join(root, 'logs', 'session-end.log'), 'closed'),
} satisfies Record<string, (root: string) => void>;

describe('store folders a writer makes before the first open', () => {
  it('makes the store folder owner-only from any writer that runs before the first open, so no open warns about its mode', async () => {
    vi.stubEnv('HIPPO_LOG', 'warn');
    vi.stubEnv('HIPPO_LOG_FORMAT', undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      lines.push(String(chunk));
      return true;
    });
    await forAll(0x0207, 8, arr(pick(Object.values(WRITERS)), 1, 4), (writers) => {
      const { root } = makeStore('private-folders', { init: false });
      for (const write of writers) write(root);
      const before = lines.length;
      initTestStore(root);
      const wide = lines.slice(before).filter((line) => line.includes('wider than'));
      expect(`${wide.length} wide-mode warnings`).toBe('0 wide-mode warnings');
    });
  });
});
