// One session-end worker per session: a busy session queues the request for the running worker, and turn capture resumes from its cursor.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import nodeFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  loadCursor,
  pruneSessionFiles,
  runSessionWorker,
  saveTurnPosition,
  turnPosition,
  turnsAfter,
  turnsToSave,
  type WorkerMode,
} from '../../src/surface/capture/session-worker.js';
import { handleSessionEndWorker } from '../../src/surface/cli/hooks/session-end-worker.js';
import { sleepStore } from '../../src/surface/cli/sleep.js';
import { appendSessionEndCloseLog } from '../../src/surface/cli/hook-runtime.js';
import { initTestStore } from '../_helpers/store-template.js';
import { handleLastSleep } from '../../src/surface/cli/last-sleep.js';
import type { CommandContext } from '../../src/surface/cli/flag-values.js';
import type { LineLog } from '../../src/base/util/log.js';
import type { StatFn } from '../../src/host/file-lock.js';
import { tailSizedRuns, type SessionTurn } from '../../src/surface/capture/transcript.js';
import { withFakeHome, type FakeHomeHandle } from '../_helpers/with-fake-home.js';

const ID = 'vscode-sess-1';
const TURN_CLOSE = { runtime: 'vscode', close: 'turn' } as const;
const NOTES_CLOSE = { runtime: 'claude-code', close: 'notes' } as const;
let fake: FakeHomeHandle;
let sessions: string;
/** The sessions folder's files, leaving out the lock file a finished worker keeps for the next take. */
const left = (): string[] => fs.readdirSync(sessions).filter((n) => !n.endsWith('.lock.db'));
const file = (suffix: string): string => path.join(sessions, `${ID}${suffix}`);

beforeEach(() => {
  fake = withFakeHome('hippo-session-worker-');
  sessions = path.join(fake.home, '.hippo', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
});
afterEach(() => {
  fake.cleanup();
});

const HOLDER = path.join(import.meta.dirname, '..', '_helpers', 'lock-holder.mjs');

/** A child process that holds the lock file until it is killed. */
async function holdInChild(lock: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [HOLDER, lock], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
  return child;
}

const kill = (child: ChildProcess): Promise<void> =>
  new Promise((resolve) => {
    child.once('close', () => resolve());
    child.kill('SIGKILL');
  });

interface Recorder {
  readonly runs: WorkerMode[];
  readonly work: (mode: WorkerMode) => Promise<void>;
}

function recorder(): Recorder {
  const runs: WorkerMode[] = [];
  return {
    runs,
    work: async (mode) => {
      runs.push(mode);
    },
  };
}

/** A give-up writer that keeps what it is given. */
function giveUps() {
  const lines: string[] = [];
  const gaveUp: LineLog = (line) => {
    lines.push(line);
  };
  return { lines, gaveUp };
}

/** A folder where takeQueued renames the request to makes every take fail. */
function blockTake(): void {
  const blocked = file(`.queued.${process.pid}`);
  fs.mkdirSync(blocked);
  fs.writeFileSync(path.join(blocked, 'keep'), '');
}

describe('runSessionWorker', () => {
  it('runs the request once and leaves no lock or queued file behind', async () => {
    const { runs, work } = recorder();
    await runSessionWorker(ID, 'turn', work);
    expect(runs).toEqual(['turn']);
    expect(left()).toEqual([]);
  });

  it.runIf(process.platform !== 'win32')(
    'takes the queued request of a session id whose lock name is at the 255-byte limit, whatever the pid',
    async () => {
      const longId = 'a'.repeat(255 - '.lock.db'.length);
      const { runs, work } = recorder();
      const { lines, gaveUp } = giveUps();
      await runSessionWorker(longId, 'turn', work, gaveUp);
      expect(runs).toEqual(['turn']);
      expect(lines).toEqual([]);
      expect(fs.readdirSync(sessions).filter((name) => name.includes('.queued'))).toEqual([]);
    },
  );

  it('queues the request for a live holder and returns without running it; a full close outranks a queued turn', async () => {
    const holder = await holdInChild(file('.lock.db'));
    try {
      const { runs, work } = recorder();
      await runSessionWorker(ID, 'turn', work);
      expect(fs.readFileSync(file('.queued'), 'utf8')).toBe('turn');
      await runSessionWorker(ID, 'full', work);
      await runSessionWorker(ID, 'turn', work);
      expect(runs).toEqual([]);
      expect(fs.readFileSync(file('.queued'), 'utf8')).toBe('full');
      expect(fs.existsSync(file('.lock.db'))).toBe(true);
    } finally {
      await kill(holder);
    }
  });

  it.each([
    [['notes'], 'notes'],
    [['notes', 'notes'], 'notes'],
    [['notes', 'turn'], 'turn'],
    [['turn', 'notes'], 'turn'],
    [['notes', 'turn', 'full'], 'full'],
    [['full', 'notes'], 'full'],
  ] as const)('runs once for the waiting requests %j, as a %s close', async (waiting, strongest) => {
    const holder = await holdInChild(file('.lock.db'));
    const { runs, work } = recorder();
    try {
      for (const mode of waiting) await runSessionWorker(ID, mode, work);
      expect(runs).toEqual([]);
    } finally {
      await kill(holder);
    }
    await runSessionWorker(ID, 'notes', work);
    expect(runs).toEqual([strongest]);
    expect(left()).toEqual([]);
  });

  it.each([
    ['notes', 'notes'],
    ['turn', 'turn'],
    ['full', 'notes'],
  ] as const)('a %s worker that finds a request with no word in it yet runs a %s close', async (own, ran) => {
    const runs: WorkerMode[] = [];
    await runSessionWorker(ID, own, async (mode) => {
      if (runs.push(mode) === 1) fs.writeFileSync(file('.queued'), '');
    });
    expect(runs).toEqual([own, ran]);
  });

  it('never shows a half-written request: a turn asked while a notes request is written stays queued', async () => {
    const holder = await holdInChild(file('.lock.db'));
    const { runs, work } = recorder();
    const real = nodeFs.writeFileSync;
    let other: Promise<void> | undefined;
    const spy = vi.spyOn(nodeFs, 'writeFileSync').mockImplementation((target, data, options) => {
      if (data !== 'notes' || other !== undefined) return real(target, data, options);
      // The file as it is between its creation and its word.
      real(target, '', options);
      other = runSessionWorker(ID, 'turn', work);
      real(target, data);
    });
    syncBuiltinESMExports();
    try {
      await runSessionWorker(ID, 'notes', work);
      await other;
      expect(other).toBeDefined();
      expect(fs.readFileSync(file('.queued'), 'utf8')).toBe('turn');
      expect(runs).toEqual([]);
    } finally {
      spy.mockRestore();
      syncBuiltinESMExports();
      await kill(holder);
    }
  });

  it("runs the strongest queued request once a killed holder's lock file is all that is left", async () => {
    await kill(await holdInChild(file('.lock.db')));
    fs.writeFileSync(file('.queued'), 'full');
    const { runs, work } = recorder();
    await runSessionWorker(ID, 'turn', work);
    expect(runs).toEqual(['full']);
    expect(left()).toEqual([]);
  });

  it('takes an empty lock file, which no live process holds', async () => {
    fs.writeFileSync(file('.lock.db'), '');
    const { runs, work } = recorder();
    await runSessionWorker(ID, 'turn', work);
    expect(runs).toEqual(['turn']);
    expect(left()).toEqual([]);
  });

  it('keeps serving after five rounds that ran work: only rounds that took nothing count', async () => {
    // The first work call leaves a request that cannot be taken (a folder in the rename target's place).
    const blocked = file(`.queued.${process.pid}`);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const gave = giveUps();
    try {
      await runSessionWorker(
        ID,
        'turn',
        async () => {
          fs.mkdirSync(blocked);
          fs.writeFileSync(path.join(blocked, 'keep'), '');
          fs.writeFileSync(file('.queued'), 'turn');
        },
        gave.gaveUp,
      );
      const lines = write.mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('cannot take the queued request'));
      // One failed take in the round that ran work, then five idle rounds.
      expect(lines).toHaveLength(6);
      expect(gave.lines).toHaveLength(1);
    } finally {
      write.mockRestore();
    }
  });

  it('looks at the queue again after a release even when it ran nothing, stops after five rounds and says so once', async () => {
    // Every take fails: ran stays false and the request stays queued.
    blockTake();
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const gave = giveUps();
    try {
      const { runs, work } = recorder();
      await runSessionWorker(ID, 'turn', work, gave.gaveUp);
      expect(runs).toEqual([]);
      const stderr = write.mock.calls.map((c) => String(c[0]));
      expect(stderr.filter((m) => m.includes('cannot take the queued request'))).toHaveLength(5);
      expect(gave.lines).toHaveLength(1);
      const [line] = gave.lines;
      expect(line).toContain(file('.queued'));
      expect(line).toContain('with the turn request still queued');
      expect(line).toContain('gave up after 5 rounds');
      expect(line).toMatch(/last take error: (?!none)\S/);
      expect(fs.existsSync(file('.queued'))).toBe(true);
      expect(stderr.filter((m) => m.includes('gave up after'))).toHaveLength(1);
    } finally {
      write.mockRestore();
    }
  });

  it('writes no give-up line for a request that is served, even one queued while the work ran', async () => {
    const gave = giveUps();
    const runs: WorkerMode[] = [];
    await runSessionWorker(
      ID,
      'turn',
      async (mode) => {
        if (runs.length === 0) fs.writeFileSync(file('.queued'), 'turn', { flag: 'wx' });
        runs.push(mode);
      },
      gave.gaveUp,
    );
    expect(runs).toEqual(['turn', 'turn']);
    expect(gave.lines).toEqual([]);
  });

  it('writes no give-up line when another worker holds the lock: that worker serves the request', async () => {
    const holder = await holdInChild(file('.lock.db'));
    try {
      const gave = giveUps();
      const { runs, work } = recorder();
      await runSessionWorker(ID, 'turn', work, gave.gaveUp);
      expect(runs).toEqual([]);
      expect(fs.readFileSync(file('.queued'), 'utf8')).toBe('turn');
      expect(gave.lines).toEqual([]);
    } finally {
      await kill(holder);
    }
  });

  it('lets only one of two acquirers in one process run at a time: the second queues and its run waits for the first', async () => {
    const events: string[] = [];
    let release = (): void => undefined;
    const firstHeld = new Promise<void>((resolve) => {
      release = resolve;
    });
    const work = async (mode: WorkerMode): Promise<void> => {
      const run = events.filter((e) => e.startsWith('start')).length + 1;
      events.push(`start ${run} ${mode}`);
      if (run === 1) await firstHeld;
      events.push(`end ${run}`);
    };
    const first = runSessionWorker(ID, 'turn', work);
    await runSessionWorker(ID, 'turn', work);
    events.push('second returned');
    expect(fs.readFileSync(file('.queued'), 'utf8')).toBe('turn');
    release();
    await first;
    expect(events).toEqual(['start 1 turn', 'second returned', 'end 1', 'start 2 turn', 'end 2']);
    expect(left()).toEqual([]);
  });

  it('runs a request that another reply queued while the work ran, before it lets go', async () => {
    const runs: WorkerMode[] = [];
    await runSessionWorker(ID, 'turn', async (mode) => {
      // What a second Stop hook's worker does when it finds the lock held: queue, then leave.
      if (runs.length === 0) fs.writeFileSync(file('.queued'), 'turn', { flag: 'wx' });
      runs.push(mode);
    });
    expect(runs).toEqual(['turn', 'turn']);
    expect(left()).toEqual([]);
  });

  it.each([null, '../escape', 'a b'])('runs unlocked, writing nothing, for the session id %s', async (id) => {
    const { runs, work } = recorder();
    await runSessionWorker(id, 'full', work);
    expect(runs).toEqual(['full']);
    expect(left()).toEqual([]);
  });

  it('refuses to run unlocked when the request cannot be queued', async () => {
    fs.rmSync(sessions, { recursive: true });
    fs.writeFileSync(sessions, 'a file where the sessions folder belongs');
    const { runs, work } = recorder();
    await runSessionWorker(ID, 'full', work);
    expect(runs).toEqual([]);
  });

  it('runs unlocked and warns once, naming the lock path, when the lock cannot be made', async () => {
    // A folder in the lock's place cannot be opened as a lock database.
    fs.mkdirSync(file('.lock.db'));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { runs, work } = recorder();
      await runSessionWorker(ID, 'turn', work);
      await runSessionWorker(ID, 'turn', work);
      expect(runs).toEqual(['turn', 'turn']);
      const lines = write.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('cannot be taken'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`${ID}.lock.db`);
    } finally {
      write.mockRestore();
    }
  });

  it('lets go of the lock when the work throws', async () => {
    await expect(
      runSessionWorker(ID, 'turn', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(left()).toEqual([]);
  });
});

describe('a detached worker that gives up', () => {
  it('leaves one stamped line in its session log, which last-sleep prints without counting it as a problem', async () => {
    blockTake();
    const logFile = path.join(fake.home, 'logs', 'worker.log');
    const hippoRoot = path.join(fake.home, 'store');
    const ctx: CommandContext = {
      hippoRoot,
      tenantId: 'default',
      args: [],
      flags: { 'log-file': logFile, 'session-id': ID },
    };
    const stderr: string[] = [];
    const errors: string[] = [];
    try {
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderr.push(String(chunk));
        return true;
      });
      await handleSessionEndWorker(ctx);
      const logged = fs
        .readFileSync(logFile, 'utf8')
        .split('\n')
        .filter((l) => l !== '');
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatch(/^\[hippo\] \d{4}-\d\d-\d\dT[\d:.]+Z session worker: gave up after 5 rounds/);
      expect(logged[0]).toContain(file('.queued'));

      stderr.length = 0;
      const stdout: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        stdout.push(String(chunk));
        return true;
      });
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(args.map(String).join(' '));
      });
      handleLastSleep({ hippoRoot, flags: { path: logFile, keep: true } }, 'terminal');
      expect(stderr.join('')).toContain('session worker: gave up after 5 rounds');
      expect([...stderr, ...errors].filter((m) => m.includes('Hippo: '))).toEqual([]);
      expect(stdout).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('the sleep log that all projects of one agent share', () => {
  it('keeps a failed sleep until a session has shown it, and names its store', async () => {
    const logFile = path.join(fake.home, 'logs', 'sleep.log');
    const store = (name: string): string => path.join(fake.home, name, '.hippo');
    const sleep = (hippoRoot: string) =>
      sleepStore({ hippoRoot, tenantId: 'default', args: [], flags: { 'log-file': logFile, 'no-learn': true } });
    const broken = store('a');
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, 'hippo.db'), 'not a database '.repeat(400));
    initTestStore(store('b'));
    vi.stubEnv('HIPPO_HOME', path.join(fake.home, 'global'));
    const shown: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      shown.push(String(chunk));
      return true;
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      process.stderr.write(`${args.map(String).join(' ')}\n`);
    });
    try {
      await expect(sleep(broken)).rejects.toThrow();
      await sleep(store('b'));
      appendSessionEndCloseLog(logFile, 'skip sleep: this folder has no store of its own', { startFresh: true });
      handleLastSleep({ hippoRoot: store('b'), flags: { path: logFile } }, 'terminal');
      expect(shown.filter((line) => line.startsWith('Hippo: '))).toEqual([
        expect.stringContaining(`the last sleep failed (${broken}: `),
      ]);

      shown.length = 0;
      await sleep(store('b'));
      handleLastSleep({ hippoRoot: store('b'), flags: { path: logFile } }, 'terminal');
      expect(shown.filter((line) => line.startsWith('Hippo: '))).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('the progress cursor', () => {
  const turns: SessionTurn[] = [
    { role: 'user', text: 'fix the flaky login test' },
    { role: 'assistant', text: 'The retry budget stays at three.' },
    { role: 'user', text: 'now rerun the auth suite' },
    { role: 'assistant', text: 'The auth suite passes.' },
  ];

  it('gives the turns after the saved position, none when nothing is new, and all of them with no position', () => {
    expect(turnsAfter(turns, null)).toEqual(turns);
    expect(turnsAfter(turns, turnPosition(turns.slice(0, 2)))).toEqual(turns.slice(2));
    expect(turnsAfter(turns, turnPosition(turns))).toEqual([]);
    expect(turnPosition([])).toBe('0:');
    expect(turnsAfter(turns, '0:')).toEqual(turns);
  });

  it.each([
    ['no turn', '', []],
    ['one turn', 'u', ['u']],
    ['20 user turns and 10 replies', 'uua'.repeat(10), ['uua'.repeat(10)]],
    ['a 21st user turn', 'u'.repeat(21), ['u'.repeat(20), 'u']],
    ['25 replies to one prompt', `u${'a'.repeat(25)}`, [`u${'a'.repeat(10)}`, 'a'.repeat(10), 'a'.repeat(5)]],
  ])('cuts %s into runs that capture reads whole, in order', (_what, said, runs) => {
    const all = [...said].map((c, i): SessionTurn => ({ role: c === 'u' ? 'user' : 'assistant', text: `turn ${i}` }));
    const cut = tailSizedRuns(all);
    expect(cut.flat()).toEqual(all);
    expect(cut.map((run) => run.map((t) => t.role[0]).join(''))).toEqual(runs);
  });

  it.runIf(process.platform !== 'win32')(
    'runs a worker and saves its cursor for a session id whose cursor file name is at the 255-byte limit',
    async () => {
      const longId = 'a'.repeat(255 - '.cursor.json'.length);
      const transcript = path.join(fake.home, 'transcripts', 'long.jsonl');
      const lines: string[] = [];
      const gaveUp: string[] = [];
      await runSessionWorker(
        longId,
        'turn',
        async () => saveTurnPosition(longId, transcript, turns, (line) => lines.push(line), TURN_CLOSE),
        (line) => gaveUp.push(line),
      );
      expect(gaveUp).toEqual([]);
      expect(lines).toEqual([]);
      expect(loadCursor(longId, transcript)?.position).toBe(turnPosition(turns));
      expect(
        fs.readdirSync(sessions).filter((name) => !name.endsWith('.lock.db') && !name.endsWith('.cursor.json')),
      ).toEqual([]);
    },
  );

  it('finds its place by the last turn read when a tail read drops earlier turns, and reads all when that turn is gone', () => {
    const position = turnPosition(turns.slice(0, 3));
    expect(turnsAfter(turns.slice(1), position)).toEqual(turns.slice(3));
    expect(turnsAfter(turns.slice(3), position)).toEqual(turns.slice(3));
    expect(turnsAfter(turns, 'junk')).toEqual(turns);
  });

  it.each([
    ['one turn', 1, true],
    ['two turns', 2, true],
    ['one turn, in a file with no line times', 1, false],
    ['two turns, in a file with no line times', 2, false],
  ])('never skips a decision when a tail read drops %s and the prompt repeats', (_name, dropped, timed) => {
    const typed = ['first', 'second', 'continue', 'We decided to drop the cache', 'continue'].map(
      (text, i): SessionTurn => ({ role: 'user', text, ...(timed && { at: `2026-12-30T10:00:0${i}Z` }) }),
    );
    const after = turnsAfter(typed.slice(dropped), turnPosition(typed.slice(0, 3)));
    expect(after).toContain(typed[3]);
    expect(after).toContain(typed[4]);
  });

  it('saves the position as a ProgressCursor for this transcript only, and reads a torn file as none', () => {
    const transcript = path.join(fake.home, 'transcripts', `${ID}.jsonl`);
    expect(loadCursor(ID, transcript)).toBeNull();
    saveTurnPosition(ID, transcript, turns, () => {}, TURN_CLOSE);
    expect(JSON.parse(fs.readFileSync(file('.cursor.json'), 'utf8'))).toMatchObject({
      runtime: 'vscode',
      sessionId: ID,
      source: transcript,
      position: turnPosition(turns),
    });
    expect(loadCursor(ID, transcript)?.position).toBe(turnPosition(turns));
    expect(loadCursor(ID, `${transcript}.other`)).toBeNull();
    fs.writeFileSync(file('.cursor.json'), '{"source":');
    expect(loadCursor(ID, transcript)).toBeNull();
  });

  const texts = (read: ReturnType<typeof turnsToSave>) => [read.turns.map((t) => t.text), read.fromStart];
  const [ask, reply, more, done] = turns.map((t) => t.text);

  it.each([
    ['notes, never read', null, 'notes', [ask, more], true],
    ['notes, first reply read whole', { position: 2 }, 'notes', [more], false],
    ['notes, first message read', { typed: 1 }, 'notes', [more], false],
    ['notes, nothing new', { typed: 3 }, 'notes', [], false],
    ['turn, never read', null, 'turn', [ask, reply, more, done], true],
    ['turn, first reply read whole', { position: 2 }, 'turn', [more, done], false],
    ['turn, typed words read', { typed: 3 }, 'turn', [reply, done], false],
    ['turn, one reply read whole and more typed words', { position: 2, typed: 3 }, 'turn', [done], false],
    ['an older typed place', { position: 4, typed: 1 }, 'turn', [], false],
    ['full, never read', null, 'full', [ask, reply, more, done], true],
    ['full, first message read', { typed: 1 }, 'full', [reply, more, done], false],
    ['full, all typed words read', { typed: 3 }, 'full', [reply, done], false],
    ['full, all read', { position: 4 }, 'full', [reply, done], false],
  ] as const)('gives a save its turns: %s', (_name, read, close, saved, fromStart) => {
    const at = (count: number | undefined): string => turnPosition(turns.slice(0, count ?? 0));
    const place: { position?: number; typed?: number } | null = read;
    const cursor = place && { position: at(place.position), typed: place.typed ? at(place.typed) : undefined };
    expect(texts(turnsToSave(turns, cursor, close))).toEqual([saved, fromStart]);
  });

  it('takes a first message behind the greeting of the agent as the start', () => {
    const greeted: SessionTurn[] = [{ role: 'assistant', text: 'Hello.' }, ...turns];
    expect(turnsToSave(greeted, null, 'notes').fromStart).toBe(true);
    expect(turnsToSave(greeted, { position: turnPosition(greeted.slice(0, 1)) }, 'turn').fromStart).toBe(true);
  });

  it('moves only the typed place for a notes save, whatever the agent writes after it', () => {
    const transcript = path.join(fake.home, 'transcripts', `${ID}.jsonl`);
    const saved = (count: number, how: typeof TURN_CLOSE | typeof NOTES_CLOSE) =>
      saveTurnPosition(ID, transcript, turns.slice(0, count), () => {}, how);
    saved(3, NOTES_CLOSE);
    const typed = turnPosition(turns.slice(0, 3));
    expect(loadCursor(ID, transcript)).toEqual({ position: '0:', typed });
    expect(JSON.parse(fs.readFileSync(file('.cursor.json'), 'utf8'))).toMatchObject({ runtime: 'claude-code' });
    saved(2, TURN_CLOSE);
    saved(4, NOTES_CLOSE);
    expect(loadCursor(ID, transcript)).toEqual({ position: turnPosition(turns.slice(0, 2)), typed });
    saved(4, TURN_CLOSE);
    expect(loadCursor(ID, transcript)).toEqual({ position: turnPosition(turns), typed: undefined });
  });

  it('logs a cursor it cannot read, but not a torn one', () => {
    const transcript = path.join(fake.home, 'transcripts', `${ID}.jsonl`);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      fs.writeFileSync(file('.cursor.json'), '{"source":');
      expect(loadCursor(ID, transcript)).toBeNull();
      expect(write).not.toHaveBeenCalled();
      fs.rmSync(file('.cursor.json'));
      fs.mkdirSync(file('.cursor.json'));
      expect(loadCursor(ID, transcript)).toBeNull();
      expect(write.mock.calls.map((c) => String(c[0])).join('')).toMatch(
        /warn: session worker: cannot read the cursor .*errorClass=Error/,
      );
    } finally {
      write.mockRestore();
    }
  });

  it('logs a cursor it cannot save and goes on, so the digest and handoff still run', () => {
    const transcript = path.join(fake.home, 'transcripts', `${ID}.jsonl`);
    // A folder in the cursor's place makes the rename fail, as Windows does with EPERM while another process has the file open.
    fs.mkdirSync(path.join(file('.cursor.json'), 'held'), { recursive: true });
    const log: string[] = [];
    expect(() => saveTurnPosition(ID, transcript, turns, (m) => log.push(m), TURN_CLOSE)).not.toThrow();
    expect(log).toEqual([expect.stringMatching(/^cursor not saved: /)]);
  });

  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'saves over a cursor a restrictive umask left read-only',
    () => {
      const transcript = path.join(fake.home, 'transcripts', `${ID}.jsonl`);
      const log: string[] = [];
      saveTurnPosition(ID, transcript, turns.slice(0, 2), (m) => log.push(m), TURN_CLOSE);
      fs.chmodSync(file('.cursor.json'), 0o444);
      saveTurnPosition(ID, transcript, turns, (m) => log.push(m), TURN_CLOSE);
      expect(log).toEqual([]);
      expect(loadCursor(ID, transcript)?.position).toBe(turnPosition(turns));
    },
  );

  it('leaves no temp file when the cursor rename is refused', () => {
    const transcript = path.join(fake.home, 'transcripts', `${ID}.jsonl`);
    const rename = nodeFs.renameSync.bind(nodeFs);
    vi.spyOn(nodeFs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('.cursor.json')) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      rename(from, to);
    });
    syncBuiltinESMExports();
    const log: string[] = [];
    try {
      saveTurnPosition(ID, transcript, turns, (m) => log.push(m), TURN_CLOSE);
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(log).toEqual([expect.stringMatching(/^cursor not saved: /)]);
    expect(fs.readdirSync(sessions).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('pruning the sessions folder', () => {
  const DAY = 86_400_000;
  const age = (name: string, days: number): void => {
    fs.writeFileSync(path.join(sessions, name), 'x');
    const then = new Date(Date.now() - days * DAY);
    fs.utimesSync(path.join(sessions, name), then, then);
  };

  it('removes an old cursor, an old turn file, an old cursor temp file and a day-old text lock', () => {
    age('a.cursor.json', 31);
    age('a.turns.jsonl', 31);
    age('a.cursor.json.123.tmp', 31);
    age('a.cursor.json.123.0.1.tmp', 31);
    age(`0a1b2c3d${'b'.repeat(200)}.cursor.json.1.0.1.tmp`, 31);
    age('a.lock', 2);
    age('a.queued.123.new', 31);
    expect(pruneSessionFiles(Date.now())).toBe(7);
    expect(left()).toEqual([]);
  });

  it('keeps fresh files, the lock database of any session and every queued request', () => {
    const keep = [
      'b.cursor.json',
      'b.cursor.json.123.tmp',
      'b.lock',
      'b.turns.jsonl',
      'c.lock.db',
      'c.queued',
      'c.queued.99',
      'd.lock.db',
      'd.cursor.json',
      'e.private',
    ];
    age('b.cursor.json', 29);
    age('b.turns.jsonl', 29);
    age('b.cursor.json.123.tmp', 1);
    age('b.lock', 0);
    age('c.lock.db', 400);
    age('d.lock.db', 1);
    age('d.cursor.json', 1);
    age('c.queued', 400);
    age('c.queued.99', 400);
    age('e.private', 400);
    expect(pruneSessionFiles(Date.now())).toBe(0);
    expect(fs.readdirSync(sessions).sort()).toEqual(keep.sort());
  });

  it('removes the lock file of an idle session, and keeps a held or queued one; a young file waits', async () => {
    const at = (name: string): string => path.join(sessions, name);
    fs.writeFileSync(at('idle.lock.db'), '');
    fs.writeFileSync(at('queued.lock.db'), '');
    fs.writeFileSync(at('queued.queued'), 'turn');
    const holder = await holdInChild(at('held.lock.db'));
    try {
      expect(pruneSessionFiles(Date.now())).toBe(0);
      expect(fs.existsSync(at('idle.lock.db'))).toBe(true);
      // ctime cannot be set, so the clock moves past the age instead.
      expect(pruneSessionFiles(Date.now() + 31 * DAY)).toBe(1);
      expect(fs.readdirSync(sessions).sort()).toEqual(['held.lock.db', 'queued.lock.db', 'queued.queued']);
    } finally {
      await kill(holder);
    }
  });

  it('keeps the lock file of a session whose cursor is young', () => {
    const at = (name: string): string => path.join(sessions, name);
    fs.writeFileSync(at('live.lock.db'), '');
    fs.writeFileSync(at('live.cursor.json'), '{}');
    const cursorAt = new Date(Date.now() + 30 * DAY);
    fs.utimesSync(at('live.cursor.json'), cursorAt, cursorAt);
    expect(pruneSessionFiles(Date.now() + 31 * DAY)).toBe(0);
    expect(fs.existsSync(at('live.lock.db'))).toBe(true);
  });

  it('keeps the lock file when a request is queued after the idle check, during the take', () => {
    const at = (name: string): string => path.join(sessions, name);
    fs.writeFileSync(at('late.lock.db'), '');
    let calls = 0;
    const stat: StatFn = (p) => {
      if (++calls === 2) fs.writeFileSync(at('late.queued'), 'turn');
      const s = fs.statSync(p, { bigint: true });
      return { dev: s.dev, ino: s.ino, ctimeNs: s.ctimeNs };
    };
    expect(pruneSessionFiles(Date.now() + 31 * DAY, stat)).toBe(0);
    expect(fs.existsSync(at('late.lock.db'))).toBe(true);
  });

  it('does nothing, and does not throw, when the folder is missing', () => {
    fs.rmSync(sessions, { recursive: true });
    expect(pruneSessionFiles(Date.now())).toBe(0);
  });
});
