import * as fs from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { replayCompactions } from '../../src/surface/capture/compaction-record.js';
import type { SpooledSummary } from '../../src/base/ports/store/capture.js';
import {
  compactionMemories,
  compactionRows,
  removeScratch,
  scratch,
  type CompactionRow,
  type Scratch,
} from '../_helpers/compaction-hooks.js';
import { compactionFolder } from '../_helpers/cli-stores.js';
import { initTestStore } from '../_helpers/store-template.js';
import { arr, forAll, pick } from '../_helpers/property.js';

const MINUTE = 60_000;
const ITEMS = [
  'The billing service uses pnpm, so npm install is never run there.',
  'The search service cache must be flushed after every deploy.',
];
// A real stem is `<13 digit ms>-<8 hex>`; each test gets its own.
const BUSY_STEM = '1760000000000-0a1b2c3d';
const AFTER_UNKEYED_STEM = '1760000000003-3d4e5f60';
const FIRST_STEM = '1760000000005-5f607182';
const SECOND_STEM = '1760000000006-60718293';

let s: Scratch;
let logs: string[];

beforeEach(() => {
  s = scratch();
  logs = [];
  initTestStore(s.hippoRoot);
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  removeScratch(s);
});

const log = (message: string): void => {
  logs.push(message);
};
const spoolDir = (): string => path.join(s.hippoRoot, 'compactions-spool');
// The lock file stays between replays and is reused, so a listing of spooled records leaves it out.
const spoolFiles = (): string[] => fs.readdirSync(spoolDir()).filter((n) => n !== 'replay.lock.db');
const claimStamp = (ms: number): string => String(Math.trunc(ms)).padStart(13, '0');

type Row = CompactionRow & { tenant_id: string; request_id: string | null };
// SAFETY: compactionRows runs SELECT *, so tenant_id and request_id are there though its row type omits them.
const rowsOf = (root: string): Row[] => compactionRows(root) as Row[];

// No key is the port call an older binary made.
function spooled(importKey?: string, at: Date = new Date(Date.now() - 30 * MINUTE)): SpooledSummary {
  const base = {
    tenantId: 'default',
    payload: { sessionId: 's1', trigger: 'auto', cwd: s.proj, transcriptPath: null },
    text: { summary: 'the summary', items: ITEMS },
    at,
  };
  return importKey === undefined ? base : { ...base, importKey };
}

function writeWaiting(name: string, over: { tenantId?: string; at?: Date } = {}): void {
  const { payload, text, at } = spooled(undefined, over.at);
  fs.mkdirSync(spoolDir(), { recursive: true });
  fs.writeFileSync(
    path.join(spoolDir(), name),
    JSON.stringify({
      tenantId: over.tenantId ?? 'default',
      ...payload,
      at: at.toISOString(),
      summary: text.summary,
      items: ITEMS,
    }),
  );
}

function expectOneFinishedRecord(): void {
  expect(compactionRows(s.hippoRoot)).toMatchObject([{ session_id: 's1', status: 'done', items_written: 2 }]);
  expect(compactionMemories(s.hippoRoot)).toHaveLength(2);
  expect(spoolFiles()).toEqual([]);
}

describe('a spool file imported again after its first import saved the record', () => {
  it('a busy claim unlink: the put-back file adds no second record', async () => {
    writeWaiting(`${BUSY_STEM}.a0.json`);
    const real = nodeFs.unlinkSync;
    // SAFETY: the stub forwards every call but a claim file's to unlinkSync; a spy cannot spell its overloads.
    const stub = ((file: fs.PathLike) => {
      if (String(file).includes('.claim-')) throw Object.assign(new Error('EPERM: simulated'), { code: 'EPERM' });
      return real(file);
    }) as typeof nodeFs.unlinkSync;
    vi.spyOn(nodeFs, 'unlinkSync').mockImplementation(stub);
    syncBuiltinESMExports();
    try {
      expect(await replayCompactions(compactionFolder(s.hippoRoot), log)).toBe(1);
      const claims = spoolFiles().filter((n) => n.includes('.claim-'));
      expect(claims).toHaveLength(1);
      expect(claims[0]).toMatch(new RegExp(`^${BUSY_STEM}[.]a0[.]claim-[0-9]{13}$`));
      expect(compactionRows(s.hippoRoot)).toHaveLength(1);
      fs.renameSync(
        path.join(spoolDir(), claims[0]),
        path.join(spoolDir(), `${BUSY_STEM}.a0.claim-${claimStamp(Date.now() - 20 * MINUTE)}`),
      );
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(await replayCompactions(compactionFolder(s.hippoRoot), log)).toBe(1);
    expectOneFinishedRecord();
  });
});

describe('a store an older binary wrote, whose rows carry no request id', () => {
  it('leaves the older row unkeyed and gives the one new row its spool request id', async () => {
    const older = await compactionFolder(s.hippoRoot).store.compactionHooks.recordSpooled(spooled(), {});
    writeWaiting(`${AFTER_UNKEYED_STEM}.a0.json`);
    expect(await replayCompactions(compactionFolder(s.hippoRoot), log)).toBe(1);
    const stored = rowsOf(s.hippoRoot);
    expect(stored).toHaveLength(2);
    expect(stored.find((r) => r.id === older.id)?.request_id).toBeNull();
    expect(stored.filter((r) => r.id !== older.id).map((r) => r.request_id)).toEqual([`spool:${AFTER_UNKEYED_STEM}`]);
  });
});

describe('spool keys imported in any order and any number of times', () => {
  it('keep one record per key, and each import of a key answers the first record of that key', async () => {
    const hooks = compactionFolder(s.hippoRoot).store.compactionHooks;
    const keys = [FIRST_STEM, SECOND_STEM, 'k'.repeat(300), `${'k'.repeat(280)}${'a'.repeat(20)}`];
    let round = 0;
    await forAll(0x1182, 12, arr(pick(keys), 1, 6), async (list) => {
      round++;
      const before = rowsOf(s.hippoRoot).length;
      const answered: string[] = [];
      for (const key of list) answered.push((await hooks.recordSpooled(spooled(`${round}-${key}`), {})).id);
      const firstOf = new Map(list.map((key, i) => [key, answered[i]!] as const).reverse());
      expect(answered).toEqual(list.map((key) => firstOf.get(key)));
      expect(rowsOf(s.hippoRoot).length - before).toBe(firstOf.size);
    });
  });
});
