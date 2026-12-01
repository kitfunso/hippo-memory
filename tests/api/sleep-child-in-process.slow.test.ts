// The sleep child's job body in process: its 'message' listener is captured on import, and send and exit are stubbed.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, MockInstance } from 'vitest';
import { remember } from '../../src/api/index.js';
import type { SleepJob, SleepMessage, SleepReply } from '../../src/surface/server/sleep-offload.js';
import type { SleepResult } from '../../src/api/sleep/sleep.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import { fire, recordListeners, stubExit, type Listener } from '../_helpers/process-stubs.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { loadAllEntries, writeEntry } from '../_helpers/root-forms.js';
import { clusteredVectors, seedVectorRows } from '../_helpers/vector-rows.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

let home: string;
let exit: MockInstance;
let sent: Array<SleepReply<SleepResult>>;
let listeners: Map<string, Listener[]>;
let hadSend: boolean;

beforeEach(async () => {
  home = makeRoot('sleep-child');
  vi.stubEnv('HIPPO_HOME', home);
  sent = [];
  hadSend = 'send' in process;
  // A worker that is not an IPC child has no process.send; this stands in for the channel.
  Object.defineProperty(process, 'send', {
    configurable: true,
    writable: true,
    value: (reply: SleepReply<SleepResult>, done: (err: Error | null) => void) => {
      sent.push(reply);
      done(null);
      return true;
    },
  });
  listeners = recordListeners(process, 'once');
  exit = stubExit();
  vi.resetModules();
  await import('../../src/surface/server/sleep-child.js');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (!hadSend) Reflect.deleteProperty(process, 'send');
});

describe('sleep child', () => {
  it('runs the sleep job on the real store, replies with its result, and exits 0 after the reply', async () => {
    const ctx = apiCtx(home, 'default', { subject: 'cli', role: 'admin' });
    await remember(ctx, { content: 'the child sleeps this row', kind: 'distilled' });
    const job: SleepJob = {
      kind: 'sleep',
      hippoRoot: home,
      globalRoot: home,
      tenantId: 'default',
      actor: ctx.actor,
      opts: { dryRun: true },
    };

    fire(listeners, 'message', job);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 15_000 });
    expect(sent).toHaveLength(1);
    const reply = sent[0];
    expect(reply.ok).toBe(true);
    if (reply.ok) {
      expect(reply.result.dryRun).toBe(true);
      expect(reply.result.active).toBe(1);
      expect(reply.result.removed).toBe(0);
    }
  });

  it("shares into the global store its job names, and names the project by that store's remote rule", async () => {
    const fixedHome = makeRoot('sleep-child-fixed');
    vi.stubEnv('HIPPO_HOME', makeRoot('sleep-child-moved', { config: { projectIdentity: { remote: false } } }));
    const { base, root } = makeStore('sleep-child-repo');
    mkdirSync(join(base, '.git'));
    writeFileSync(join(base, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/child-sleep\n');
    const row = 'gotcha: powershell 5.1 has no pipeline chain operators, use if blocks';
    writeEntry(root, {
      ...createMemory(row, { pinned: true, tags: ['error', 'gotcha'], tenantId: 'default' }),
      originProject: null,
    });
    const ctx = apiCtx(root, 'default', { subject: 'cli', role: 'admin' });
    const job: SleepJob = {
      kind: 'sleep',
      hippoRoot: root,
      globalRoot: fixedHome,
      tenantId: 'default',
      actor: ctx.actor,
      opts: {},
    };

    fire(listeners, 'message', job);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 60_000 });

    expect(sent.map((reply) => reply.ok)).toEqual([true]);
    expect(loadAllEntries(fixedHome, 'default').map((e) => [e.content, e.originProject])).toEqual([
      [row, 'github.com/acme/child-sleep'],
    ]);
  });

  it('replies not ok with the open error when the store file is not a database, and still exits 0', async () => {
    writeFileSync(join(home, 'hippo.db'), 'not a sqlite database');
    const job: SleepJob = { kind: 'consolidate', hippoRoot: home, globalRoot: home };
    fire(listeners, 'message', job);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 15_000 });
    const reply = sent[0];
    expect(reply.ok).toBe(false);
    if (!reply.ok) {
      expect(reply.busy).toBe(false);
      expect(reply.message).toMatch(/not a database/i);
    }
  });

  it('replies to a sleep before it saves the vector graph file, then exits 0', async () => {
    seedVectorRows(
      home,
      clusteredVectors(1_100, 32, 3).map((vector, i) => ({ id: `v-${i}`, tenantId: 'default', vector })),
    );
    const graphFile = join(home, 'vector-graph-32.bin');
    const fileAtReply: boolean[] = [];
    Object.defineProperty(process, 'send', {
      configurable: true,
      writable: true,
      value: (reply: SleepReply<SleepResult>, done: (err: Error | null) => void) => {
        fileAtReply.push(existsSync(graphFile));
        sent.push(reply);
        done(null);
        return true;
      },
    });
    const ctx = apiCtx(home, 'default', { subject: 'cli', role: 'admin' });
    const job: SleepMessage = {
      kind: 'sleep',
      hippoRoot: home,
      globalRoot: home,
      tenantId: 'default',
      actor: ctx.actor,
      opts: { noShare: true },
      deadline: Date.now() + 120_000,
    };

    fire(listeners, 'message', job);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 60_000 });

    expect(sent.map((reply) => reply.ok)).toEqual([true]);
    expect(fileAtReply).toEqual([false]);
    expect(existsSync(graphFile)).toBe(true);
  });
});
