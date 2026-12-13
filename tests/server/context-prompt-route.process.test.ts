import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { serializeEntry } from '../../src/base/memory/markdown.js';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { readLocalKey } from '../../src/surface/server/local-key.js';
import { routeLabel, V1_ROUTES } from '../../src/surface/server/route-table.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { keyFor, undoAll } from '../_helpers/store-worker-server.js';
import { holdClock } from '../_helpers/store-call-holds.js';
import { needsHippoDb } from '../_helpers/store-switch.js';
import { trySymlink } from '../_helpers/symlink.js';
import { waitFor } from '../_helpers/wait-for.js';
import {
  GLOBAL_PIN,
  PROMPT,
  HOOK_KEY_ONLY,
  HOOK_ROUTE_ONLY,
  pin,
  within,
  mintKey,
  world,
  project,
  payload,
  turn,
  contextOf,
  refusal,
  ledgerRows,
  postWithoutKey,
  warmThenHoldClock,
} from '../_helpers/context-prompt-route.js';

// Part 1 of 3 of the POST /v1/context/prompt tests: keys, sessions and workspaces.json; split so no file runs past about 20 s.
afterEach(undoAll);

describe.skipIf(needsHippoDb('db'))('POST /v1/context/prompt', () => {
  it('answers a folder with no store from the global pins, then 204 while the pins stay the same', async () => {
    const w = await world();
    const cwd = within(w, 'no-store');
    await warmThenHoldClock(w, cwd);
    expect(await contextOf(await turn(w, payload(cwd)))).toContain(GLOBAL_PIN);
    await waitFor(() => ledgerRows(w.home, 's-1').length > 0, { what: 'the first turn in the ledger' });
    holdClock();
    const again = await turn(w, payload(cwd));
    expect({ status: again.status, body: await again.text() }).toEqual({ status: 204, body: '' });
    expect(again.headers.get('cache-control')).toBe('no-store');
  });

  it('four turns at once in each of eight sessions send the pins once per session, each turn deciding after the one before is booked', async () => {
    const w = await world();
    const cwd = within(w, 'same-session');
    await warmThenHoldClock(w, cwd);
    const sessions = Array.from({ length: 8 }, (_, i) => `s-at-once-${i}`);
    const all = await Promise.all(
      sessions.flatMap((session) => Array.from({ length: 4 }, () => turn(w, payload(cwd, session)))),
    );
    await Promise.all(all.map((res) => res.arrayBuffer()));
    const events = sessions.map((session) =>
      ledgerRows(w.home, session).map((row) => JSON.stringify(row).includes('"event":"inject"')),
    );
    expect(events).toEqual(sessions.map(() => [true, false, false, false]));
    expect(all.map((res) => res.status).filter((status) => status === 200)).toHaveLength(8);
  });

  it('sends the pins again in the same session when x-claude-hippo-dedupe is off', async () => {
    const w = await world();
    const cwd = within(w, 'dedupe-off');
    const off = { 'x-claude-hippo-dedupe': 'off' };
    const first = await contextOf(await turn(w, payload(cwd), off));
    await waitFor(() => ledgerRows(w.home, 's-1').length > 0, { what: 'the first turn in the ledger' });
    expect(await contextOf(await turn(w, payload(cwd), off))).toBe(first);
  });

  it('refuses no key and a bad key with 401, and every key but the hook key with 403', async () => {
    const w = await world();
    const body = payload(within(w, 'keys'));
    expect(await postWithoutKey(w, JSON.stringify(body))).toBe(401);
    expect((await turn(w, body, {}, 'hk_invalid.deadbeef')).status).toBe(401);
    const others = [readLocalKey(w.home) ?? '', keyFor(w.home, 'default').plaintext, await mintKey(w.home, false)];
    for (const key of others) {
      const res = await refusal(await turn(w, body, {}, key));
      expect(res.status, res.text).toBe(403);
      expect(res.text).toContain(HOOK_ROUTE_ONLY);
    }
  });

  it('the hook key opens no other route, MCP included', async () => {
    const w = await world();
    const opened: string[] = [];
    const rows = V1_ROUTES.filter((r) => r.auth !== 'webhook-signature' && r.auth !== 'prompt-hook-key');
    const paths = [
      ...rows.map((r) => ({ method: r.method, path: routeLabel(r).replace(/:\w+/g, '1') })),
      { method: 'POST', path: '/mcp' },
      { method: 'GET', path: '/mcp/stream' },
    ];
    for (const { method, path } of paths) {
      const res = await fetch(`${w.server.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${w.hookKey}`, 'content-type': 'application/json' },
        body: method === 'GET' ? undefined : '{}',
        signal: AbortSignal.timeout(5000),
      });
      const text = await res.text();
      if (res.status !== 403 || !text.includes(HOOK_KEY_ONLY)) opened.push(`${method} ${path} -> ${res.status}`);
    }
    expect(opened).toEqual([]);
  });

  it('refuses a forwarded caller, another tenant, a bad read-only spelling and a payload with no cwd', async () => {
    const w = await world();
    const body = payload(within(w, 'refusals'));
    const forwarded = await refusal(await turn(w, body, { 'x-forwarded-for': '10.0.0.9' }));
    expect(forwarded).toEqual({ status: 403, text: expect.stringContaining('loopback-only') });
    const tenant = await refusal(await turn(w, body, { 'x-hippo-tenant': 'acme' }));
    expect(tenant).toEqual({ status: 403, text: expect.stringContaining('x-hippo-tenant') });
    const spelling = await refusal(await turn(w, body, { 'x-hippo-read-only': 'maybe' }));
    expect(spelling).toEqual({ status: 400, text: expect.stringContaining('x-hippo-read-only') });
    const noCwd = { session_id: 's-1', prompt: PROMPT, hook_event_name: 'UserPromptSubmit' };
    const missing = await refusal(await turn(w, noCwd));
    expect(missing).toEqual({ status: 400, text: expect.stringContaining('names no cwd') });
  });

  it('answers 409 for a store workspaces.json does not list, and its pins once it is listed', async () => {
    const w = await world();
    const unlisted = project(w, 'unlisted', undefined, false);
    pin(join(unlisted, '.hippo'), 'the unlisted project pin');
    const refused = await refusal(await turn(w, payload(unlisted)));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('workspaces.json does not list') });
    registerWorkspace(w.home, unlisted);
    const text = await contextOf(await turn(w, payload(unlisted, 's-2')));
    expect(text).toContain('the unlisted project pin');
    expect(text).toContain(GLOBAL_PIN);
  });

  it('a workspaces.json entry that is a junction lists the folder it points at, a cwd through it, and its new target after a move', async () => {
    const w = await world();
    const real = project(w, 'junction-target', undefined, false);
    pin(join(real, '.hippo'), 'the junction project pin');
    const link = join(within(w, 'junction'), 'linked');
    if (!trySymlink(real, link, 'junction')) return;
    writeFileSync(join(w.home, 'workspaces.json'), JSON.stringify({ version: 1, workspaces: [link] }));
    expect(await contextOf(await turn(w, payload(real)))).toContain('the junction project pin');
    expect(await contextOf(await turn(w, payload(link, 's-2')))).toContain('the junction project pin');
    const moved = project(w, 'junction-moved', undefined, false);
    pin(join(moved, '.hippo'), 'the moved junction pin');
    unlinkSync(link);
    if (!trySymlink(moved, link, 'junction')) throw new Error(`could not point ${link} at ${moved}`);
    expect((await refusal(await turn(w, payload(real, 's-3')))).status).toBe(409);
    expect(await contextOf(await turn(w, payload(moved, 's-4')))).toContain('the moved junction pin');
  });

  it('x-hippo-read-only refuses a project while workspaces.json is corrupt and leaves the file for a normal turn, each time it comes back', async () => {
    const w = await world();
    const cwd = project(w, 'corrupt-registry', undefined, false);
    const registry = join(w.home, 'workspaces.json');
    writeFileSync(registry, '{ not json');
    const refused = await refusal(await turn(w, payload(cwd), { 'x-hippo-read-only': '1' }));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('read-only prompt leaves it') });
    expect(readFileSync(registry, 'utf8')).toBe('{ not json');
    expect((await refusal(await turn(w, payload(cwd, 's-2')))).status).toBe(409);
    expect(existsSync(registry)).toBe(false);
    writeFileSync(registry, '{ not json');
    const again = await refusal(await turn(w, payload(cwd, 's-3'), { 'x-hippo-read-only': '1' }));
    expect(again).toEqual({ status: 409, text: expect.stringContaining('read-only prompt leaves it') });
    expect((await refusal(await turn(w, payload(cwd, 's-4')))).status).toBe(409);
    expect(existsSync(registry)).toBe(false);
  });

  it('drops a project from a same-size workspaces.json rewrite that keeps the file times', async () => {
    const w = await world();
    const cwd = project(w, 'registry-rewrite');
    pin(join(cwd, '.hippo'), 'the rewritten registry pin');
    const registry = join(w.home, 'workspaces.json');
    const still = Math.floor(Date.now() / 1000) - 60;
    utimesSync(registry, still, still);
    expect(await contextOf(await turn(w, payload(cwd)))).toContain('the rewritten registry pin');
    const text = readFileSync(registry, 'utf8');
    const name = basename(cwd);
    const rewritten = text.replace(name, `${name.slice(0, -1)}${name.slice(-1).toLowerCase() === 'x' ? 'y' : 'x'}`);
    writeFileSync(registry, rewritten);
    utimesSync(registry, still, still);
    const refused = await refusal(await turn(w, payload(cwd, 's-2')));
    expect({ sameSize: rewritten.length === text.length, status: refused.status }).toEqual({
      sameSize: true,
      status: 409,
    });
  });

  it.runIf(process.platform === 'win32')(
    'answers a listed project whose store folder is spelled .Hippo on disk',
    async () => {
      const w = await world();
      const cwd = project(w, 'native-case');
      pin(join(cwd, '.hippo'), 'the native case pin');
      renameSync(join(cwd, '.hippo'), join(cwd, '.Hippo'));
      expect(await contextOf(await turn(w, payload(cwd)))).toContain('the native case pin');
    },
  );

  it('a listed project whose empty hippo.db has legacy Markdown pins gets them on its first normal turn', async () => {
    const w = await world();
    const cwd = project(w, 'legacy-pins');
    const row = { ...createMemory('the legacy markdown pin'), pinned: true };
    mkdirSync(join(cwd, '.hippo', 'episodic'), { recursive: true });
    writeFileSync(join(cwd, '.hippo', 'episodic', `${row.id}.md`), serializeEntry(row));
    expect(await contextOf(await turn(w, payload(cwd, 'legacy-1')))).toContain('the legacy markdown pin');
  });
});
