// Z0 set X memory wait and memories switch through runAll (E6 plan tests 13, 14); its 20 s of writes make it a Codex shard of its own.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, makeRepo, find } from '../fixtures/z0-harness.js';
import { xRun, xTrio, xIsolate, xRecords, xLimit, fakeSeen } from '../fixtures/z0-codex-harness.js';

afterEach(cleanup);

const records = xRecords;

describe('memory wait and memories switch through the runner (tests 13, 14)', () => {
  it('records the wait, leaves it out of wallMs, and records memories off', async () => {
    const { out, op, codexLog } = xIsolate('wait');
    // Writes for 20 s keep one cell's wait long; a wallMs that held the wait would count it twice inside the cell's own step.
    await xRun(xTrio(makeRepo(), { 'a-xa': 'MEMWRITE:500x40' }), ['X1'], out, op, { codexMemoryWait: 'poll:3000:60000', codexMemories: 'off' });
    const a = find(records(out), 'X1', 'a-xa');
    const waitMs = a.codexMemoryWait?.ms ?? 0;
    expect(waitMs).toBeGreaterThanOrEqual(8000);
    expect(a.codexMemoryWait?.timedOut).toBe(false);
    // a-xa's step runs from its start to the next cell's start, which load only stretches.
    const starts = readFileSync(join(out, 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((rec) => [rec.taskId, Date.parse(rec.startedAt)] as const);
    const aStart = starts.find(([id]) => id === 'a-xa')![1];
    const stepMs = Math.min(...starts.map(([, t]) => t).filter((t) => t > aStart)) - aStart;
    expect(Number.isFinite(stepMs)).toBe(true);
    const wallMs = a.wallMs ?? -1;
    expect(Number.isInteger(wallMs) && wallMs >= 0).toBe(true);
    expect(wallMs + waitMs).toBeLessThanOrEqual(stepMs);
    expect(a.codexMemories).toBe(false);
    expect(fakeSeen(codexLog)[0].config).toContain('memories = false');
  }, xLimit());
});
