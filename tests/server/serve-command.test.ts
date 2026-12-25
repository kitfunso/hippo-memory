// `hippo serve` in process on port 0: process.on/once and exit are stubbed, so its SIGTERM handler stops it without ending the worker.
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { handleServe } from '../../src/surface/cli/serve.js';
import { pickWrites, type RememberRequest } from '../../src/surface/cli/memory-writes.js';
import { PACKAGE_VERSION } from '../../src/base/util/version.js';
import {
  claimPidfile,
  detectServer,
  ServerAlreadyRunningError,
  writePidfile,
} from '../../src/surface/server/server-detect.js';
import { fire, recordListeners, stubExit, type Listener } from '../_helpers/process-stubs.js';
import { boundPort } from '../_helpers/listen.js';
import { makeRoot } from '../_helpers/make-root.js';

interface Pidfile {
  readonly url: string;
}

const NOTE: RememberRequest = {
  content: 'the build server is atlas',
  tags: [],
  fitTags: [],
  kind: undefined,
  scope: undefined,
  owner: undefined,
  artifactRef: undefined,
  leadIn: undefined,
  pinned: false,
  confidence: 'verified',
  force: false,
  extract: false,
  source: 'cli',
};

let dir: string;
let listeners: Map<string, Listener[]>;
let exit: MockInstance;
let printed: string[];

beforeEach(() => {
  dir = makeRoot('serve-cmd');
  listeners = recordListeners(process, 'on', 'once');
  exit = stubExit();
  printed = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    printed.push(line);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

describe('hippo serve, in process', () => {
  it('prints its start lines, answers /health, writes the pidfile, and on SIGTERM closes and removes it', async () => {
    void handleServe({ hippoRoot: dir, tenantId: 'default', args: [], flags: { port: '0' } });
    await vi.waitFor(() => expect(printed).toContain('press Ctrl+C to stop'), { timeout: 15_000 });

    const started = /listening on (\S+) \(pid (\d+)\)/.exec(printed[0]);
    expect(started?.[2]).toBe(String(process.pid));
    const url = started?.[1] ?? '';
    expect(printed[1]).toContain('API key');
    expect(printed[2]).toBe(`pidfile: ${join(dir, 'server.pid')}`);
    const pidfile: Pidfile = JSON.parse(readFileSync(join(dir, 'server.pid'), 'utf8'));
    expect(pidfile.url).toBe(url);

    const health = await fetch(`${url}/health`);
    expect(health.status).toBe(200);
    const body: { ok: boolean } = await health.json();
    expect(body.ok).toBe(true);

    fire(listeners, 'SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 15_000 });
    expect(existsSync(join(dir, 'server.pid'))).toBe(false);
    await expect(fetch(`${url}/health`)).rejects.toThrow();
  });

  it('names the port and the way out when another program holds it', async () => {
    const other = createServer();
    const port = await boundPort(other.listen(0, '127.0.0.1'));
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await handleServe({ hippoRoot: dir, tenantId: 'default', args: [], flags: { port: String(port) } });
    } finally {
      other.close();
    }

    expect(said.mock.calls.join()).toContain(`hippo serve: port ${port} is already in use.`);
    expect([process.exitCode, existsSync(join(dir, 'server.pid'))]).toEqual([1, false]);
  });

  it('is found on this machine when it listens on every address, and keeps its pidfile', async () => {
    const flags = { port: '0', host: '0.0.0.0', 'allow-cleartext': true };
    void handleServe({ hippoRoot: dir, tenantId: 'default', args: [], flags });
    await vi.waitFor(() => expect(printed).toContain('press Ctrl+C to stop'), { timeout: 15_000 });

    expect((await detectServer(dir))?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(existsSync(join(dir, 'server.pid'))).toBe(true);
    await expect(claimPidfile(dir, 'later')).rejects.toThrow(ServerAlreadyRunningError);

    fire(listeners, 'SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 15_000 });
  });

  it('tells a write that HIPPO_API_KEY holds a key of another server', async () => {
    void handleServe({ hippoRoot: dir, tenantId: 'default', args: [], flags: { port: '0' } });
    await vi.waitFor(() => expect(printed).toContain('press Ctrl+C to stop'), { timeout: 15_000 });
    vi.stubEnv('HIPPO_API_KEY', 'hk_from_another_server');

    const writes = await pickWrites(dir, 'default');
    const refused = writes.remember(NOTE);
    await expect(refused).rejects.toThrow(/^invalid api key\. .*does not know the key in HIPPO_API_KEY: unset it/);

    fire(listeners, 'SIGTERM');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 15_000 });
  });

  it.each([
    ['another version', '3.0.0', [expect.stringContaining('runs hippo 3.0.0 and this command is')]],
    ['this version', PACKAGE_VERSION, []],
    ['no version', undefined, []],
  ])('tells a write when the running server is of %s', async (_name, version, said) => {
    const startedAt = '2026-01-01T00:00:00.000Z';
    const old = createServer((_req, res) => res.end(JSON.stringify({ started_at: startedAt, version })));
    const port = await boundPort(old.listen(0, '127.0.0.1'));
    writePidfile(dir, { port, url: `http://127.0.0.1:${port}`, startedAt });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await pickWrites(dir, 'default');
    } finally {
      old.closeAllConnections();
      old.close();
    }

    expect(errors.mock.calls.map((line) => line.join(' '))).toEqual(said);
  });
});
