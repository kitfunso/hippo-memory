// The built `hippo connect` end to end: the command, its background server on loopback, a call with the printed key, and --off.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { answersAs } from '../../src/surface/server/chat-server.js';
import { readChatConnections } from '../../src/host/chat-connections.js';
import { hippoOut } from '../_helpers/spawn-hippo.js';
import { waitFor } from '../_helpers/wait-for.js';

it.each(['claude', 'alder'])('connects %s, saves and finds a note with the printed key, and ends', async (name) => {
  const base = mkdtempSync(join(tmpdir(), 'hippo-connect-'));
  const home = join(base, '.hippo');
  // Fakes first on PATH: a call of either one leaves a file behind.
  for (const program of ['tailscale', 'cloudflared']) {
    writeFileSync(join(base, program), `#!/bin/sh\necho "$0" >> "${base}/called"\n`, { mode: 0o755 });
  }
  const PATH = `${base}:${process.env.PATH}`;
  const env = { ...process.env, HOME: base, USERPROFILE: base, HIPPO_HOME: home, HIPPO_SKIP_SCHEDULE: '1', PATH };
  const hippo = (...args: string[]): string =>
    hippoOut(['connect', name, ...args], { cwd: base, env, timeout: 20_000 });
  const file = () => readChatConnections(home)!;
  try {
    const text = hippo('--url', 'https://example.test');
    expect(text).toContain('https://example.test/mcp');
    const key = /hc_[\w-]{43}/.exec(text)![0];
    const tool = async (tool: string, args: Record<string, string>): Promise<string> => {
      const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
      const params = { name: tool, arguments: args };
      const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
      const res = await fetch(`http://127.0.0.1:${file().port}/mcp`, { method: 'POST', headers, body });
      return `${res.status} ${await res.text()}`;
    };
    expect(await tool('hippo_remember', { text: 'The gate at Cedar Road is blue.' })).toMatch(/^200/);
    expect(await tool('hippo_recall', { query: 'gate' })).toContain('Cedar Road is blue');
    expect(readFileSync(join(home, 'connect.log'), 'utf8')).not.toContain(key);
    hippo('--off');
    expect(await tool('hippo_recall', { query: 'gate' }).catch(() => 'gone')).toMatch(/^401|gone/);
    await waitFor(async () => !(await answersAs(file())), { what: 'the server ends' });
    expect(existsSync(join(base, 'called'))).toBe(false);
  } finally {
    // The server leaves once its file is gone, also when the test fails halfway.
    const left = readChatConnections(home);
    rmSync(join(home, 'connect.json'), { force: true });
    if (left) await waitFor(async () => !(await answersAs(left)), { what: 'no server stays behind' });
  }
});
