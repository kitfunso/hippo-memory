import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  utimesSync,
} from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { Server as NetServer, type AddressInfo } from 'node:net';
import { detectServer, writePidfile, ServerUnresponsiveError } from '../../src/surface/server/server-detect.js';
import { boundPort } from '../_helpers/listen.js';
import { serve } from '../_helpers/store-switch.js';
import { trySymlink } from '../_helpers/symlink.js';

// hippoRoot is the directory the pidfile sits directly inside, matching the
// api.ts / store.ts convention. serve() and detectServer take it as-is.
// Bare tmp dir on purpose: no `.hippo` and no store, detectServer takes the dir as-is.
function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), 'hippo-pidf-'));
}

describe('server-detect', () => {
  it('keeps an empty pidfile that a starting server has just created', async () => {
    const home = makeRoot();
    const pidfile = join(home, 'server.pid');
    try {
      writeFileSync(pidfile, '');
      expect(await detectServer(home)).toBeNull();
      expect(existsSync(pidfile)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('removes an empty pidfile that has sat unfilled past the claim window', async () => {
    const home = makeRoot();
    const pidfile = join(home, 'server.pid');
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      writeFileSync(pidfile, '');
      const tenSecondsAgo = new Date(Date.now() - 10_000);
      utimesSync(pidfile, tenSecondsAgo, tenSecondsAgo);
      expect(await detectServer(home)).toBeNull();
      expect(existsSync(pidfile)).toBe(false);
    } finally {
      warn.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each([
    ['a live pid', process.pid, true],
    ['a dead pid', 99_999_999, false],
  ])('a port-0 claim with %s is kept only while its claimant lives', async (_name, pid, kept) => {
    const home = makeRoot();
    const pidfile = join(home, 'server.pid');
    try {
      writeFileSync(pidfile, JSON.stringify({ schema: 1, pid, port: 0, url: '', started_at: 'x' }));
      expect(await detectServer(home)).toBeNull();
      expect(existsSync(pidfile)).toBe(kept);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('finds a live server bound to IPv6 loopback through its http://[::1]:port pidfile url', async () => {
    const home = makeRoot();
    const handle = await serve({ hippoRoot: home, port: 0, host: '::1' });
    try {
      expect(handle.url).toBe(`http://[::1]:${handle.port}`);
      const detected = await detectServer(home);
      expect(detected?.url).toBe(handle.url);
      expect(existsSync(join(home, 'server.pid'))).toBe(true);
    } finally {
      await handle.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('returns null and unlinks when /health started_at does not match', async () => {
    const home = makeRoot();
    const handle = await serve({ hippoRoot: home, port: 0 });
    const pidfile = join(home, 'server.pid');
    try {
      // The server is genuinely live, but rewrite the pidfile's started_at to
      // a value /health will never report — simulates the pid + port being
      // held by a different process than the one named in the pidfile.
      const info = JSON.parse(readFileSync(pidfile, 'utf8'));
      info.started_at = '1999-01-01T00:00:00.000Z';
      writeFileSync(pidfile, JSON.stringify(info));

      expect(await detectServer(home)).toBeNull();
      expect(existsSync(pidfile)).toBe(false);
    } finally {
      await handle.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('returns null and unlinks when /health is unreachable', async () => {
    const home = makeRoot();
    const pidfile = join(home, 'server.pid');
    try {
      // pid is alive (this very test process) but nothing listens on the url,
      // so the probe gets connection-refused — the pidfile is stale.
      writeFileSync(
        pidfile,
        JSON.stringify({
          schema: 1,
          pid: process.pid,
          port: 59_999,
          url: 'http://127.0.0.1:59999',
          started_at: new Date().toISOString(),
        }),
      );
      expect(await detectServer(home)).toBeNull();
      expect(existsSync(pidfile)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps the pidfile and warns when the probe fails for a reason other than refusal', async () => {
    const home = makeRoot();
    const pidfile = join(home, 'server.pid');
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const resets: Server = createServer((req) => req.socket.destroy());
    const port = await boundPort(resets.listen(0, '127.0.0.1'));
    try {
      writeFileSync(
        pidfile,
        JSON.stringify({
          schema: 1,
          pid: process.pid,
          port,
          url: `http://127.0.0.1:${port}`,
          started_at: new Date().toISOString(),
        }),
      );
      expect(await detectServer(home)).toBeNull();
      expect(existsSync(pidfile)).toBe(true);
      expect(warn.mock.calls.map((c) => String(c[0])).join('')).toContain('kept: the /health probe failed');
    } finally {
      resets.close();
      warn.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  describe('beside a live server on one folder', () => {
    const NETWORK = '\\\\files\\alder\\.hippo';
    let home: string;
    let elsewhere: string;
    let health: Server;
    let recorded: Parameters<typeof writePidfile>[1];

    beforeEach(async () => {
      [home, elsewhere] = [makeRoot(), makeRoot()];
      const startedAt = '2026-01-01T00:00:00.000Z';
      health = createServer((_req, res) => res.end(JSON.stringify({ started_at: startedAt })));
      const port = await boundPort(health.listen(0, '127.0.0.1'));
      recorded = { port, url: `http://127.0.0.1:${port}`, startedAt };
    });

    afterEach(() => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      health.closeAllConnections();
      health.close();
      for (const dir of [home, elsewhere]) rmSync(dir, { recursive: true, force: true });
    });

    /** Writes the pidfile a server on `store` would, into home; undefined is one of an older version. */
    const record = (store: string | undefined): void => {
      writePidfile(home, recorded);
      const file = join(home, 'server.pid');
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), store }));
    };

    /** Makes this file system know `spelling` as `folder`, as Windows does for C:\\Alder and c:\\alder. */
    const alsoKnownAs = (spelling: string, folder: string): void => {
      const stat = nodeFs.statSync;
      // SAFETY: the stand-in passes each call on with its own options, so it answers what statSync would.
      const known = ((at, options) => stat(at === spelling ? folder : at, options)) as typeof stat;
      vi.spyOn(nodeFs, 'statSync').mockImplementation(known);
      syncBuiltinESMExports();
    };

    it('finds the server through a link to its folder', async () => {
      const link = join(elsewhere, 'link');
      writePidfile(home, recorded);
      if (trySymlink(home, link, 'junction')) expect(await detectServer(link)).not.toBeNull();
    });

    it.each([
      ['a pidfile of an older version, which names no folder', undefined],
      ['a folder that this process cannot see, as one inside a container', '/nowhere/alder/.hippo'],
    ])('finds the server by %s', async (_name, store) => {
      record(store);
      expect((await detectServer(home))?.url).toBe(recorded.url);
    });

    it('finds the server by a Windows path in other letters for the same folder', async () => {
      record('C:\\Users\\Alder\\.hippo');
      alsoKnownAs('C:\\Users\\Alder\\.hippo', home);
      expect((await detectServer(home))?.url).toBe(recorded.url);
    });

    it('takes a pidfile of a server on another Windows drive as a copied one, and removes it', async () => {
      record('D:\\alder\\.hippo');
      alsoKnownAs('D:\\alder\\.hippo', elsewhere);
      expect(await detectServer(home)).toBeNull();
      expect(existsSync(join(home, 'server.pid'))).toBe(false);
    });

    it('never looks at a network path that the pidfile names', async () => {
      record(NETWORK);
      const stat = vi.spyOn(nodeFs, 'statSync');
      syncBuiltinESMExports();
      expect(await detectServer(home)).toBeNull();
      expect(stat.mock.calls.filter(([at]) => at === NETWORK)).toEqual([]);
    });
  });

  it.each([
    ['JSON null', 'null'],
    ['a JSON array', '[]'],
    ['a JSON number', '42'],
    ['an object without a port', JSON.stringify({ pid: process.pid, url: 'http://127.0.0.1:1', started_at: 'x' })],
  ])('treats a pidfile holding %s as no server, warns and unlinks it', async (_name, text) => {
    const home = makeRoot();
    const pidfile = join(home, 'server.pid');
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      writeFileSync(pidfile, text);
      expect(await detectServer(home)).toBeNull();
      expect(existsSync(pidfile)).toBe(false);
      expect(warn.mock.calls.map((c) => String(c[0])).join('')).toContain('is unreadable');
    } finally {
      warn.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('logs the error code when a stale pidfile cannot be removed, instead of dropping it', async () => {
    const home = makeRoot();
    const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      // A directory in the pidfile's place cannot be read as JSON and cannot be unlinked either.
      mkdirSync(join(home, 'server.pid'));
      expect(await detectServer(home)).toBeNull();
      expect(warn.mock.calls.map((c) => String(c[0])).join('')).toMatch(
        /could not be removed \((EISDIR|EPERM|EACCES)\)/,
      );
    } finally {
      warn.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('throws ServerUnresponsiveError and keeps the pidfile when /health times out, and serve() refuses to start beside it', async () => {
    const home = makeRoot();
    const pidfile = join(home, 'server.pid');
    // A stub server that accepts the connection but never answers, so the
    // probe's timer inside detectServer fires.
    const stub: Server = createServer(() => {
      /* deliberately never responds */
    });
    try {
      const port = await new Promise<number>((resolve) => {
        stub.listen(0, '127.0.0.1', () => {
          const addr = stub.address();
          // SAFETY: stub.address() is AddressInfo | string | null. Casting straight to
          // AddressInfo | null and reading .port is safe without a typeof check: when addr
          // is actually a string, property access on it yields undefined (strings have no
          // "port"), so `?? 0` below still falls back correctly.
          resolve((addr as AddressInfo | null)?.port ?? 0);
        });
      });
      writeFileSync(
        pidfile,
        JSON.stringify({
          schema: 1,
          pid: process.pid,
          port,
          url: `http://127.0.0.1:${port}`,
          started_at: new Date().toISOString(),
        }),
      );
      // A busy server misses the probe too, so a timeout must stop the caller from opening the store as a second writer.
      await expect(detectServer(home)).rejects.toThrow(ServerUnresponsiveError);
      expect(existsSync(pidfile)).toBe(true);
      await expect(serve({ hippoRoot: home, port: 0 })).rejects.toThrow(
        /did not answer \/health within \d+ ms; it may be busy/,
      );
      expect(existsSync(pidfile)).toBe(true);
    } finally {
      stub.closeAllConnections?.();
      await new Promise<void>((resolve) => stub.close(() => resolve()));
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'writePidfile replaces a pidfile that a restrictive umask left read-only',
    () => {
      const home = makeRoot();
      const pidfile = join(home, 'server.pid');
      try {
        writeFileSync(pidfile, '{}');
        chmodSync(pidfile, 0o444);
        const startedAt = '2026-05-21T12:00:00.000Z';
        writePidfile(home, { port: 6789, url: 'http://127.0.0.1:6789', startedAt });
        expect(JSON.parse(readFileSync(pidfile, 'utf8'))).toMatchObject({ port: 6789, started_at: startedAt });
        expect(readdirSync(home)).toEqual(['server.pid']);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it('serve() closes its listener and releases its claim when the pidfile cannot be written', async () => {
    const home = makeRoot();
    const bound: NetServer[] = [];
    const listen = NetServer.prototype.listen;
    const rename = nodeFs.renameSync.bind(nodeFs);
    vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (
      this: NetServer,
      ...args: Parameters<NetServer['listen']>
    ) {
      bound.push(this);
      return listen.apply(this, args);
    });
    vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('server.pid')) {
        throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' });
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await expect(serve({ hippoRoot: home, port: 0 })).rejects.toThrow(/EIO/);
      expect(bound).toHaveLength(1);
      expect(bound.filter((server) => server.listening)).toEqual([]);
      expect(existsSync(join(home, 'server.pid'))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      for (const server of bound) if (server.listening) await new Promise((done) => server.close(done));
      rmSync(home, { recursive: true, force: true });
    }
  });
});
