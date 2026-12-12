import nodeFs, { type Mode, readdirSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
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

const SRC = fileURLToPath(new URL('../../src', import.meta.url));

const NOT_A_STORE_FOLDER = {
  'host/atomic-write.ts': 'the parent of any file a caller names',
  'host/key-gitignore.ts': 'the store root, which its callers have made',
  'surface/cli/eval.ts': 'a path the user names for the corpus or the baseline',
  'surface/hooks-install/codex-wrapper.ts': 'the folder of an agent config, outside the store',
  'surface/hooks-install/hermes.ts': 'the plugin folder of the hermes agent, outside the store',
  'surface/hooks-install/json-hooks.ts': 'the folder of an agent settings file, outside the store',
} satisfies Record<string, string>;

function mkdirOptionsAt(text: string, from: number): string {
  let depth = 1;
  let last = from;
  let options = '';
  for (let at = from; at < text.length && depth > 0; at++) {
    const char = text[at];
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === ',' && depth === 1) {
      options = '';
      last = at + 1;
    }
    if (depth === 0) options = text.slice(last, at).trim();
  }
  return options;
}

function mkdirSitesWithoutPrivateMode(): string[] {
  const sites: string[] = [];
  for (const file of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
    const name = file.replaceAll(sep, '/');
    if (!name.endsWith('.ts') || name in NOT_A_STORE_FOLDER) continue;
    const text = readFileSync(join(SRC, file), 'utf8');
    for (const call of text.matchAll(/\.mkdirSync\(/g)) {
      const at = call.index + call[0].length;
      if (mkdirOptionsAt(text, at) !== 'PRIVATE_DIR') {
        sites.push(`${name.split('/').pop()}:${text.slice(0, at).split('\n').length}`);
      }
    }
  }
  return sites;
}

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
    const failed = [...mkdirSitesWithoutPrivateMode(), ...failures.map((failure) => failure.split(':')[0])].join(' ');
    expect(failed === '' ? '0 mode warnings, 0 wide folders' : 'wide folders', failed).toBe(
      '0 mode warnings, 0 wide folders',
    );
  });
});
