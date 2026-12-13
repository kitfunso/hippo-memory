// The Z0 request-log proxy: closing it must also drop a forwarded request, or a stuck upstream answer keeps the run alive.
import { describe, it, expect, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLogProxy } from '../../scripts/token-eval/proxy.mjs';

describe('the request-log proxy', () => {
  it('drops a forwarded request when the proxy closes, so a stuck upstream cannot hold the run open', async () => {
    const held = new Set<Socket>();
    const upstream = http.createServer(() => {});
    upstream.on('connection', (s) => { held.add(s); s.on('close', () => held.delete(s)); });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    // SAFETY: a TCP listen on 127.0.0.1 gives an AddressInfo, never a pipe name.
    const { port } = upstream.address() as AddressInfo;
    const proxy = await startLogProxy(join(mkdtempSync(join(tmpdir(), 'proxy-')), 'log.jsonl'), { upstream: `http://127.0.0.1:${port}` });
    http.request(`${proxy.url}/v1/messages`, { method: 'POST' }).on('error', () => {}).end('{}');
    await vi.waitFor(() => expect(held.size).toBe(1));
    await proxy.close();
    await vi.waitFor(() => expect(held.size).toBe(0));
    upstream.close();
  });
});
