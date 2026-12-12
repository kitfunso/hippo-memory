import nodeFs, { type Mode } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withBackup } from '../../src/db/backup.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { spool } from '../../src/infra/compaction-spool.js';
import { runCapture } from '../../src/surface/capture/command.js';
import { runSessionWorker } from '../../src/surface/capture/session-worker.js';
import { printDashboardBanner } from '../../src/surface/cli/dashboard-banner.js';
import { appendSessionEndCloseLog } from '../../src/surface/cli/hook-runtime.js';
import { captureTarget } from '../_helpers/cli-stores.js';
import { makeStore } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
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
  captureLog: (root: string) =>
    runCapture(captureTarget(root), {
      source: 'stdin',
      stdinText: '',
      logFile: join(root, 'logs', 'session-end.log'),
      dryRun: true,
      global: false,
      tenantId: 'default',
    }),
  sessionQueue: () => runSessionWorker('s1', 'turn', async () => undefined),
  backup: (root: string) => {
    const db = new DatabaseSync(':memory:');
    try {
      withBackup(db, root, 'check', () => undefined);
    } finally {
      db.close();
    }
  },
} satisfies Record<string, (root: string) => void | Promise<void>>;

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
    const realMkdir = nodeFs.mkdirSync;
    const asked: { dir: string; mode: Mode | null | undefined }[] = [];
    vi.spyOn(nodeFs, 'mkdirSync').mockImplementation((dir, options) => {
      asked.push({ dir: String(dir), mode: options instanceof Object ? options.mode : options });
      return realMkdir(dir, options);
    });
    syncBuiltinESMExports();
    const failures: string[] = [];
    for (const [name, write] of Object.entries(WRITERS)) {
      const { base, root } = makeStore('private-folders', { init: false });
      vi.stubEnv('HOME', base);
      vi.stubEnv('USERPROFILE', base);
      const from = asked.length;
      await write(root);
      const loose = asked.slice(from).filter(({ dir, mode }) => dir.startsWith(root) && mode !== 0o700);
      const before = lines.length;
      initTestStore(root);
      const wide = lines.slice(before).filter((line) => line.includes('wider than'));
      if (wide.length > 0 || loose.length > 0) {
        failures.push(`${name}: ${wide.length} mode warnings, ${loose.length} wide folders`);
      }
    }
    expect(failures.length === 0 ? '0 mode warnings, 0 wide folders' : failures.join('; ')).toBe(
      '0 mode warnings, 0 wide folders',
    );
  });
});
