import { describe, it, expect, afterEach, beforeAll } from 'vitest';
import { writeFileSync, appendFileSync, mkdirSync, readFileSync, rmSync, existsSync, cpSync, utimesSync, closeSync, openSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { planCells, planFor } from '../scripts/token-eval/ab-run.mjs';
import { DESIGNS } from '../scripts/token-eval/arms.mjs';
import { runDirs, venvPaths } from '../scripts/token-eval/homes.mjs';
import { distDifferences, hippoBuild, resumeBuild } from '../scripts/token-eval/pins.mjs';
import { loadHippo } from '../scripts/token-eval/runs.mjs';
import { copyMatchesLine, surfaceFiles } from '../scripts/token-eval/surfaces.mjs';
import { endVenv } from '../scripts/token-eval/task.mjs';
import {
  MAX_RESUMES, backupPathOf, causeOf, cutRunHomeMoves, expectedSettings, keptPrefix, liveProcesses, liveWriters, repeatStop, resumeRun, samePlan, sayLine,
} from '../scripts/token-eval/resume.mjs';
import { ResumeRefusal, readJsonLines, scanWorktrees } from '../scripts/token-eval/resume-state.mjs';
import { holdLock } from '../scripts/token-eval/resume-guard.mjs';
import { norm } from '../scripts/token-eval/resume-backup.mjs';
import { cleanup, tmp, makeRepo, family, lesson, task, teach, apply, spec, CLAUDE } from './fixtures/z0-harness.js';

afterEach(() => cleanup());
beforeAll(async () => {
  await loadHippo();
});

const ARMS = ['S1', 'S2'];
const SEEDS = 2;
const MAX_POSITION = 4;
const CAUSE = 'outside-kill: node exited with code 3221225786';
const shape = () => {
  const r = makeRepo();
  return spec(r, [family('f1', [lesson('f1-l1', 'Write the lesson file')])], [
    teach(r, 't1', 'f1-l1', 'CARRY'), task(r, 'n1', 'look around'), task(r, 'n2', 'look around'), apply(r, 'a1', 'f1-l1', 'look'), apply(r, 'a2', 'f1-l1', 'look'),
  ]);
};
type Cell = ReturnType<typeof planCells>[number];
const cellsOf = (s: ReturnType<typeof shape>): Cell[] => planCells(planFor(s, ARMS, SEEDS, null, null, MAX_POSITION));
const recordOf = (c: Cell) => ({ seed: c.seed, position: c.position, arm: c.arm, sequence: c.sequence, taskId: c.taskId, invalid: null });
const line = (o: object) => `${JSON.stringify(o)}\n`;
const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

interface World { out: string; evidence: string; backupDir: string; cells: Cell[]; s: ReturnType<typeof shape>; printed: Record<string, unknown>[] }
function world(kept = 3): World {
  const s = shape();
  const out = join(tmp('z0-resume-unit-out-'), 'run');
  mkdirSync(out);
  const cells = cellsOf(s);
  writeFileSync(join(out, 'plan.json'), `${JSON.stringify(cells, null, 2)}\n`);
  writeFileSync(join(out, 'runs.jsonl'), cells.slice(0, kept).map((c) => line(recordOf(c))).join(''));
  writeFileSync(join(out, 'ledger.jsonl'), '');
  const evidence = join(tmp('z0-resume-unit-ev-'), 'evidence.txt');
  writeFileSync(evidence, `Cause: ${CAUSE}\nwatchdog: runner gone at 03:12\n`);
  return { out, evidence, backupDir: tmp('z0-resume-unit-backup-'), cells, s, printed: [] };
}
const attempt = (w: World, over: Record<string, unknown> = {}) => resumeRun({
  spec: w.s, arms: ARMS, seeds: SEEDS, maxPosition: MAX_POSITION, outDir: w.out, design: DESIGNS.r4, evidence: w.evidence, dryRun: true, planFor, planCells,
  listProcesses: () => [], print: (l: Record<string, unknown>) => w.printed.push(l), passEnv: [], claudeBin: 'claude', backupDir: w.backupDir, quietMs: 0, ...over,
});
async function refusal(w: World, over: Record<string, unknown> = {}): Promise<string> {
  const err = await attempt(w, over).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ResumeRefusal);
  const last = w.printed.at(-1)!;
  expect(last).toEqual({ check: 'refused', ok: false, code: (err as ResumeRefusal).code });
  return `${(err as ResumeRefusal).code}: ${(err as Error).message}`;
}

describe('the kept prefix', { timeout: 120_000 }, () => {
  it('counts the records that match plan cells in order', () => {
    const cells = cellsOf(shape());
    expect(keptPrefix(cells.slice(0, 5).map(recordOf), cells)).toBe(5);
    expect(keptPrefix([], cells)).toBe(0);
  });

  it('refuses a record that is not the plan cell at its index, by any of seed, position, arm, sequence or taskId', () => {
    const cells = cellsOf(shape());
    for (const k of ['seed', 'position', 'arm', 'sequence', 'taskId'] as const) {
      const records = cells.slice(0, 4).map(recordOf);
      records[2] = { ...records[2]!, [k]: k === 'seed' || k === 'position' ? 99 : 'other' };
      expect(() => keptPrefix(records, cells)).toThrow(/not a prefix of plan\.json/);
    }
  });

  it('refuses more records than plan cells', () => {
    const cells = cellsOf(shape());
    expect(() => keptPrefix([...cells, cells[0]!].map(recordOf), cells)).toThrow(ResumeRefusal);
  });
});

describe('the cut files', { timeout: 120_000 }, () => {
  it('keeps a whole last line with no newline and marks a partial one for truncation', () => {
    const dir = tmp('z0-resume-unit-lines-');
    const whole = join(dir, 'whole.jsonl');
    writeFileSync(whole, `${line({ a: 1 })}{"a":2}`);
    const w = readJsonLines(whole);
    expect(w.rows).toEqual([{ a: 1 }, { a: 2 }]);
    expect(w.tail).toMatchObject({ whole: true });
    const partial = join(dir, 'partial.jsonl');
    writeFileSync(partial, `${line({ a: 1 })}{"a":`);
    const p = readJsonLines(partial);
    expect(p.rows).toEqual([{ a: 1 }]);
    expect(p.tail).toMatchObject({ whole: false, text: '{"a":' });
    expect(p.keepBytes).toBe(line({ a: 1 }).length);
  });

  it('refuses a broken line that is not the last one, since a stop cannot make it', () => {
    const file = join(tmp('z0-resume-unit-bad-'), 'bad.jsonl');
    writeFileSync(file, `${line({ a: 1 })}{"a":\n${line({ a: 3 })}`);
    expect(() => readJsonLines(file)).toThrow(/not JSON/);
  });
});

describe('the plan and repeat rules', { timeout: 120_000 }, () => {
  it('compares plan cells field by field', () => {
    const cells = cellsOf(shape());
    expect(samePlan(cells, cellsOf(shape()).map((c) => ({ ...c, repo: cells[0]!.repo })))).toBe(true);
    expect(samePlan(cells, cells.slice(1))).toBe(false);
    expect(samePlan(cells, cells.map((c, i) => (i === 3 ? { ...c, kind: 'teach' } : c)))).toBe(false);
  });

  it('reads the cause from its own line, whatever the case, spacing or list mark, and its code from the first word', () => {
    expect(causeOf('watchdog 03:12\nCause:  Outside-Kill  node exited 86\n')).toEqual({ code: 'outside-kill', text: 'outside-kill node exited 86' });
    expect(causeOf('- cause: host-restart, box rebooted\n')).toEqual({ code: 'host-restart', text: 'host-restart, box rebooted' });
    expect(causeOf('Cause: operator-stop\n')).toEqual({ code: 'operator-stop', text: 'operator-stop' });
    expect(causeOf('Cause: token-move: moved to token 2\n')).toEqual({ code: 'token-move', text: 'token-move: moved to token 2' });
    expect(causeOf('Cause: box rebooted\n')).toEqual({ code: null, text: 'box rebooted' });
    expect(causeOf('no such line\n')).toBeNull();
  });

  it('calls a stop a repeat at the same step with the same cause code, whatever the free text says, or the same ABANDONED line', () => {
    const now = { step: 7, evidence: { sha256: 'e1', head: '', cause: 'host-restart box rebooted', causeCode: 'host-restart' }, abandoned: 'boom' };
    const prior = (step: number, cause: string, causeCode: string | null, abandoned: string | null) => ({ step, evidence: { sha256: 'e2', cause, ...(causeCode ? { causeCode } : {}) }, abandoned });
    expect(repeatStop([], now)).toBe(false);
    expect(repeatStop([prior(7, 'host-restart after a power cut', 'host-restart', null)], now)).toBe(true);
    expect(repeatStop([prior(7, 'outside-kill box rebooted', 'outside-kill', null)], now)).toBe(false);
    expect(repeatStop([prior(7, 'outside-kill x', 'outside-kill', 'boom')], now)).toBe(true);
    expect(repeatStop([prior(6, 'host-restart', 'host-restart', 'boom')], now)).toBe(false);
    expect(repeatStop([prior(7, 'host-restart', 'host-restart', null), prior(3, 'x', null, null)], now)).toBe(false);
  });

  it('reads a prior resume line with no cause code by the first word of its cause, and counts an unknown cause at the same step as a repeat', () => {
    const now = { step: 7, evidence: { cause: 'outside-kill', causeCode: 'outside-kill' }, abandoned: null };
    expect(repeatStop([{ step: 7, evidence: { cause: 'host-restart, the box rebooted' }, abandoned: null }], now)).toBe(false);
    expect(repeatStop([{ step: 7, evidence: { cause: 'outside-kill. a taskkill' }, abandoned: null }], now)).toBe(true);
    expect(repeatStop([{ step: 7, evidence: { cause: 'an outside process kill. not a stop by the operator' }, abandoned: null }], now)).toBe(true);
    expect(repeatStop([{ step: 89, evidence: { cause: 'an outside process kill. not a stop by the operator' }, abandoned: null }], now)).toBe(false);
  });

  it('finds any process that names the run folder in its command line or runs from it, whatever its slashes or case, and never itself or its parents', () => {
    const out = 'C:\\runs\\Gr3\\run';
    const list = [
      { pid: 10, ppid: 1, name: 'node.exe', commandLine: 'node ab-run.mjs --out c:/runs/gr3/run --design r4', exe: 'C:\\node\\node.exe' },
      { pid: 11, ppid: 1, name: 'node.exe', commandLine: 'node ab-run.mjs --out C:\\runs\\other', exe: 'C:\\node\\node.exe' },
      { pid: 12, ppid: 1, name: 'python.exe', commandLine: 'python -m pip list', exe: 'C:\\runs\\gr3\\run\\runs\\x\\venv\\0\\Scripts\\python.exe' },
      { pid: 13, ppid: 1, name: 'bash.exe', commandLine: 'bash -c "cat C:/runs/gr3/run/ledger.jsonl"', exe: 'C:\\git\\bash.exe' },
      { pid: 20, ppid: 21, name: 'node.exe', commandLine: 'node ab-run.mjs --resume e.txt --out C:/runs/gr3/run', exe: 'C:\\node\\node.exe' },
      { pid: 21, ppid: 1, name: 'powershell.exe', commandLine: 'powershell -File s4-run.ps1 -Folder C:/runs/gr3', exe: 'C:\\ps\\powershell.exe' },
    ];
    expect(liveWriters([out, 'C:\\runs\\Gr3'], list, 99).map((p: { pid: number }) => p.pid)).toEqual([10, 12, 13, 20, 21]);
    expect(liveWriters([out, 'C:\\runs\\Gr3'], list, 20).map((p: { pid: number }) => p.pid)).toEqual([10, 12, 13]);
  });

  it('matches whole argv words only, so a prompt or brief that names the run folder inside a longer argument is not a writer', () => {
    const out = 'C:\\runs\\Gr3\\run';
    const list = [
      { pid: 30, ppid: 1, name: 'claude.exe', commandLine: 'claude.exe -p "Resume C:/runs/gr3/run if it stops; never write C:/runs/gr3"', exe: 'C:\\bin\\claude.exe' },
      { pid: 31, ppid: 30, name: 'timeout.exe', commandLine: 'timeout.exe 7200 claude -p "watch C:/runs/gr3/run/ledger.jsonl"', exe: 'C:\\bin\\timeout.exe' },
      { pid: 32, ppid: 1, name: 'node.exe', commandLine: 'node snap.mjs --run=C:/runs/gr3/run', exe: 'C:\\node\\node.exe' },
      { pid: 33, ppid: 1, name: 'node.exe', commandLine: 'node ab-run.mjs --out C:/runs/gr3-other/run', exe: 'C:\\node\\node.exe' },
      { pid: 34, ppid: 1, name: 'cmd.exe', commandLine: 'cmd.exe /c type "C:\\runs\\gr3\\run\\exit.txt"', exe: 'C:\\Windows\\cmd.exe' },
    ];
    expect(liveWriters([out, 'C:\\runs\\Gr3'], list, 99).map((p: { pid: number }) => p.pid)).toEqual([32, 34]);
  });

  it.runIf(process.platform === 'win32')('lists every process whole when a command line holds a character outside the console code page', async () => {
    const word = `z0-list-probe-${process.pid}-a\u2192b`;
    const kid = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', word], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 1000));
      const me = liveProcesses().find((p) => p.pid === kid.pid);
      expect(me?.commandLine).toContain(word);
    } finally {
      kid.kill();
    }
  }, 60_000);
});

describe('the printed lines', () => {
  it('refuse a key outside the allowlist and print no session id', () => {
    expect(() => sayLine({ check: 'x', costUsd: 1 })).toThrow(/allowlist/);
    expect(() => sayLine({ check: 'x', resolved: true })).toThrow(/allowlist/);
    expect(() => sayLine({ check: 'refused', ok: false, reason: 'free text' })).toThrow(/allowlist/);
    const text = sayLine({ check: 'note', ok: true, note: 'transcript 0f8fad5b-d9cb-469f-a165-70867728950e is late' });
    expect(text).not.toMatch(/0f8fad5b/);
    expect(JSON.parse(text).note).toBe('transcript <id> is late');
  });
});

describe('the files the resume writes or reads', { timeout: 120_000 }, () => {
  it('builds the settings it expects in a temporary hook home, and never writes the run\'s own', () => {
    const out = tmp('z0-resume-unit-hooks-');
    const hookHome = join(out, 'hook-home');
    const shapeCtx = { outDir: out, passEnv: [], effort: 'medium', design: DESIGNS.r4, cacheDir: join(out, 'repo-cache'), hookHome };
    const text = expectedSettings(shapeCtx, 'S2');
    expect(existsSync(hookHome)).toBe(false);
    const esc = (v: string) => JSON.stringify(v).slice(1, -1);
    expect([hookHome, esc(hookHome), esc(esc(hookHome)), hookHome.split('\\').join('/')].some((f) => text.includes(f))).toBe(true);
    expect(text).not.toMatch(/z0-resume-hooks-/);
    expect(JSON.parse(text).hooks).toBeTruthy();
    expect(existsSync(hookHome)).toBe(false);
  });

  it('matches a pre-session copy path for path, so two memory files with their contents swapped do not match', () => {
    const out = tmp('z0-resume-unit-copy-');
    const dirs = runDirs(out, 'seqF', 'S1', 1);
    const memory = join(dirs.claudeConfig, 'projects', 'C--w', 'memory');
    mkdirSync(memory, { recursive: true });
    writeFileSync(join(memory, 'MEMORY.md'), 'first note\n');
    writeFileSync(join(memory, 'other.md'), 'second note\n');
    const run = { dirs, runName: 'seqF', arm: 'S1', seed: 1 };
    const pre = { surfaces: surfaceFiles(run) };
    const copyDir = join(out, 'snap', 'pre-session');
    cpSync(memory, join(copyDir, 'autoMemory', 'C--w'), { recursive: true });
    expect(copyMatchesLine(copyDir, pre, run)).toBe(true);
    writeFileSync(join(copyDir, 'autoMemory', 'C--w', 'MEMORY.md'), 'second note\n');
    writeFileSync(join(copyDir, 'autoMemory', 'C--w', 'other.md'), 'first note\n');
    expect(copyMatchesLine(copyDir, pre, run)).toBe(false);
  });

  it('refuses a copy of a hippo store saved under another folder name than the one a restore reads', () => {
    const out = tmp('z0-resume-unit-store-');
    const dirs = runDirs(out, 'seqF', 'S2', 1);
    mkdirSync(dirs.hippoHome, { recursive: true });
    writeFileSync(join(dirs.hippoHome, 'store.db'), 'rows\n');
    const run = { dirs, runName: 'seqF', arm: 'S2', seed: 1 };
    const pre = { surfaces: surfaceFiles(run) };
    const copyDir = join(out, 'snap', 'pre-session');
    cpSync(dirs.hippoHome, join(copyDir, 'hippoGlobal', 'hippo-home'), { recursive: true });
    expect(copyMatchesLine(copyDir, pre, run)).toBe(true);
    cpSync(join(copyDir, 'hippoGlobal', 'hippo-home'), join(copyDir, 'hippoGlobal', 'elsewhere'), { recursive: true });
    rmSync(join(copyDir, 'hippoGlobal', 'hippo-home'), { recursive: true });
    expect(copyMatchesLine(copyDir, pre, run)).toBe(false);
  });

  it('counts a worktree tool by its name, even with no path in its input', () => {
    const file = join(tmp('z0-resume-unit-wt-'), 's.jsonl');
    writeFileSync(file, line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'EnterWorktree', input: {} }] } }));
    expect(scanWorktrees([file])).toBe(true);
    writeFileSync(file, line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a' } }] } }));
    expect(scanWorktrees([file])).toBe(false);
  });

  it('puts the backup outside the run folder, and refuses with no backup folder', () => {
    const w = world();
    expect(() => backupPathOf({ outDir: w.out }, 1)).toThrow(/--backup-dir/);
    const backup = backupPathOf({ outDir: w.out, backupDir: w.backupDir }, 2);
    expect(backup.startsWith(w.out)).toBe(false);
    expect(backup).toMatch(/-before-resume-2$/);
    expect(() => backupPathOf({ outDir: w.out, backupDir: join(w.out, 'backups') }, 1)).toThrow(/inside the run folder/);
  });

  it('restores .claude.json from a backup the cut-off session wrote into a backups folder it made', async () => {
    const root = tmp('z0-resume-unit-home-');
    const cfg = join(root, 'claude-config');
    mkdirSync(cfg, { recursive: true });
    writeFileSync(join(cfg, 'settings.json'), '{}\n');
    const pause = () => new Promise((r) => setTimeout(r, 50));
    await pause();
    const preAt = Date.now();
    await pause();
    writeFileSync(join(cfg, '.claude.json'), '{"numStartups":2}\n');
    mkdirSync(join(cfg, 'backups'));
    const backup = join(cfg, 'backups', '.claude.json.backup.1700000000000');
    writeFileSync(backup, '{"numStartups":1}\n');
    const old = new Date(preAt - 60_000);
    utimesSync(backup, old, old);
    const home = cutRunHomeMoves({ dirs: { root } }, preAt);
    expect(home.restores).toEqual([{ copyOf: 'claude-config/backups/.claude.json.backup.1700000000000', to: join(root, 'claude-config/.claude.json') }]);
    expect(home.moves.map((m) => m.to).sort()).toEqual(['claude-config/.claude.json', 'claude-config/backups']);
    utimesSync(backup, new Date(), new Date());
    expect(() => cutRunHomeMoves({ dirs: { root } }, preAt)).toThrow(/left no backup/);
  });

  it('refuses a scratch folder or scratch file the cut-off session changed after it started, and moves aside a scratch folder born after the start', async () => {
    const pause = () => new Promise((r) => setTimeout(r, 50));
    const codeOf = (root: string, preAt: number) => {
      try {
        cutRunHomeMoves({ dirs: { root } }, preAt);
        return null;
      } catch (err) {
        expect(err).toBeInstanceOf(ResumeRefusal);
        return (err as ResumeRefusal).code;
      }
    };
    const setup = async () => {
      const root = tmp('z0-resume-unit-scratch-');
      mkdirSync(join(root, 'scratch'), { recursive: true });
      writeFileSync(join(root, 'scratch', 'z0-commands.json'), '["ls"]\n');
      await pause();
      const preAt = Date.now();
      await pause();
      return { root, scratch: join(root, 'scratch'), preAt };
    };
    const added = await setup();
    expect(cutRunHomeMoves({ dirs: { root: added.root } }, added.preAt)).toEqual({ moves: [], restores: [] });
    writeFileSync(join(added.scratch, 'z0-resume-commands.json'), '[]\n');
    expect(codeOf(added.root, added.preAt)).toBe('home-changed');
    const removed = await setup();
    rmSync(join(removed.scratch, 'z0-commands.json'));
    expect(codeOf(removed.root, removed.preAt)).toBe('home-changed');
    const rewritten = await setup();
    writeFileSync(join(rewritten.scratch, 'z0-commands.json'), '["git stash"]\n');
    const old = new Date(rewritten.preAt - 60_000);
    utimesSync(rewritten.scratch, old, old);
    expect(codeOf(rewritten.root, rewritten.preAt)).toBe('home-changed');
    const born = tmp('z0-resume-unit-scratch-');
    const preAt = Date.now();
    await pause();
    mkdirSync(join(born, 'scratch'));
    writeFileSync(join(born, 'scratch', 'z0-commands.json'), '["ls"]\n');
    expect(cutRunHomeMoves({ dirs: { root: born } }, preAt).moves.map((m) => m.to)).toEqual(['scratch']);
  });

  it('finishes a venv whose packages_end line is written without listing its packages again', () => {
    const out = tmp('z0-resume-unit-venv-');
    const dirs = { ...runDirs(out, 'seqF', 'S1', 1), venv: join(out, 'runs', 'seqF', 'S1', 'seed1', 'venv') };
    const { venv } = venvPaths(dirs, 0);
    mkdirSync(venv, { recursive: true });
    const rawDir = join(out, 'raw');
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, 'n1.venv.txt'), 'packages=a\npackages_end=a\n');
    const logged: string[] = [];
    const run = { dirs, rawDir, runName: 'seqF', arm: 'S1', seed: 1, s: { id: 'seqF' }, launchEnv: {}, env: {} };
    const light = { log: (m: string) => logged.push(m), removeTree: null, venv: { poetryDir: out, pipConstraint: join(out, 'c.txt') } };
    endVenv(light, run, { t: { id: 'n1' }, position: 0 }, { again: true });
    expect(readFileSync(join(rawDir, 'n1.venv.txt'), 'utf8')).toBe('packages=a\npackages_end=a\n');
    expect(logged.filter((m) => /packages_end/.test(m))).toEqual([]);
    expect(existsSync(venv)).toBe(false);
    mkdirSync(venv, { recursive: true });
    writeFileSync(join(rawDir, 'n1.venv.txt'), 'packages=a\npackages_end=a,b');
    endVenv(light, run, { t: { id: 'n1' }, position: 0 }, { again: true });
    expect(readFileSync(join(rawDir, 'n1.venv.txt'), 'utf8')).toMatch(/^packages=a\npackages_end=[^\n]*\n$/);
    expect(readFileSync(join(rawDir, 'n1.venv.txt'), 'utf8')).not.toContain('a,b');
    mkdirSync(venv, { recursive: true });
    writeFileSync(join(rawDir, 'n1.venv.txt'), 'packages=a\npackages_end=a\n');
    endVenv(light, run, { t: { id: 'n1' }, position: 0 });
    expect(readFileSync(join(rawDir, 'n1.venv.txt'), 'utf8').match(/packages_end=/g)!.length).toBe(2);
  });
});

describe('the resume build', { timeout: 120_000 }, () => {
  function checkout(): { repo: string; head: string } {
    const repo = tmp('z0-resume-unit-build-');
    mkdirSync(join(repo, 'dist'));
    writeFileSync(join(repo, 'dist', 'index.js'), 'export const a = 1;\n');
    mkdirSync(join(repo, 'bin'));
    writeFileSync(join(repo, 'bin', 'hippo.js'), 'import "../dist/index.js";\n');
    git(repo, 'init', '-q');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'pinned');
    return { repo, head: git(repo, 'rev-parse', 'HEAD').stdout.trim() };
  }

  it('names each dist file that differs, is missing or is new', () => {
    const [a, b] = [tmp('z0-resume-unit-da-'), tmp('z0-resume-unit-db-')];
    writeFileSync(join(a, 'x.js'), '1');
    writeFileSync(join(b, 'x.js'), '1');
    expect(distDifferences(a, b)).toEqual([]);
    writeFileSync(join(b, 'x.js'), '2');
    writeFileSync(join(b, 'y.js'), '3');
    expect(distDifferences(a, b).length).toBe(2);
  });

  it('keeps the pinned commit for records when a later tagged commit holds the same dist and bin, and refuses any other build', () => {
    const { repo, head } = checkout();
    const pinned = hippoBuild(repo);
    const old = tmp('z0-resume-unit-old-');
    cpSync(join(repo, 'dist'), join(old, 'dist'), { recursive: true });
    cpSync(join(repo, 'bin'), join(old, 'bin'), { recursive: true });
    writeFileSync(join(repo, 'notes.md'), 'resume entry\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'resume entry');
    const pins = { hippoCommit: head, hippoDistHash: pinned.hippoDistHash };
    expect(() => resumeBuild({ pins, resumeOf: old, repo })).toThrow(/no z0-r4-freeze tag/);
    git(repo, 'tag', 'z0-r4-freeze-9');
    const b = resumeBuild({ pins, resumeOf: old, repo });
    expect(b.scored).toEqual({ hippoCommit: head, hippoDirty: false, hippoDistHash: pinned.hippoDistHash });
    expect(b.resumeCommit).not.toBe(head);
    expect(() => resumeBuild({ pins: { ...pins, hippoCommit: 'a'.repeat(40) }, resumeOf: old, repo })).toThrow();
    writeFileSync(join(old, 'bin', 'hippo.js'), 'import "../dist/other.js";\n');
    expect(() => resumeBuild({ pins, resumeOf: old, repo })).toThrow(/bin folder is not the stopped run's/);
    writeFileSync(join(old, 'dist', 'index.js'), 'export const a = 2;\n');
    expect(() => resumeBuild({ pins, resumeOf: old, repo })).toThrow(/not the stopped run's/);
  });
});

describe('resumeRun refuses before it writes', { timeout: 120_000 }, () => {
  it('a missing or empty evidence file, or one with no cause line', async () => {
    const w = world();
    expect(await refusal({ ...w, evidence: join(w.out, 'none.txt') })).toMatch(/does not exist/);
    writeFileSync(w.evidence, '');
    expect(await refusal(w)).toMatch(/is empty/);
    writeFileSync(w.evidence, 'node exited\n');
    expect(await refusal(w)).toMatch(/no "Cause:" line/);
    writeFileSync(w.evidence, 'Cause: the box rebooted\n');
    expect(await refusal(w)).toMatch(/^evidence-cause-code: /);
    writeFileSync(w.evidence, 'Cause: operator-stop, the operator ended it\n');
    expect(await refusal(w)).toMatch(/^not-resumable: /);
    writeFileSync(w.evidence, 'Cause: founder-stop\n');
    expect(await refusal(w)).toMatch(/^not-resumable: /);
  });

  it('a token move whose cut-off cell has no usage-limit file, since a token move is a stop in a usage-limit wait', async () => {
    const w = world(0);
    writeFileSync(w.evidence, 'Cause: token-move: moved to token 2 in the limit wait\n');
    const over = { claudeBin: CLAUDE, hippoBuild: { hippoCommit: 'c'.repeat(40), hippoDirty: false, hippoDistHash: 'd'.repeat(64) } };
    expect(await refusal(w, over)).toMatch(/^token-move-no-wait: /);
    expect(w.printed.find((p) => p.check === 'cut-off')).toMatchObject({ limitAttempts: 0 });
    const cut = w.cells[0]!;
    expect(cut.taskId).toBe('t1');
    const rawDir = join(w.out, 'raw', cut.sequence, cut.arm, `seed${cut.seed}`);
    mkdirSync(rawDir, { recursive: true });
    for (const name of ['n1.resume-limit1.txt', `${cut.taskId}.resume-limit1.txt.bak`, `${cut.taskId}.resume-limitx.txt`]) {
      writeFileSync(join(rawDir, name), 'limit\n');
      w.printed.length = 0;
      expect(await refusal(w, over), name).toMatch(/^token-move-no-wait: /);
      rmSync(join(rawDir, name));
    }
    writeFileSync(join(rawDir, `${cut.taskId}.resume-limit1.txt`), 'limit\n');
    expect(await refusal(w, over)).toMatch(/^attempt-rows: /);
    const rows = [['session', 1], ['resume', 1]].map(([kind, k]) => ({ taskId: cut.taskId, kind, attempt: k, sessionId: 's1', logFile: join(rawDir, `${cut.taskId}.${kind}${k}.requests.jsonl`) }));
    writeFileSync(join(rawDir, 'attempts.jsonl'), rows.map(line).join(''));
    writeFileSync(w.evidence, `Cause: ${CAUSE}\n`);
    expect(await refusal(w, over)).toMatch(/^limit-follow-up: /);
    writeFileSync(w.evidence, 'Cause: token-move: moved to token 2 in the limit wait\n');
    expect(await refusal(w, over)).toMatch(/^cutoff-pins-unknown: /);
    const pins = { effort: 'medium', modelOpus: 'claude-opus-5-5', modelSonnet: 'claude-sonnet-5-5' };
    expect(await refusal(w, { ...over, pins })).toMatch(/^cutoff-off-pin: /);
    for (const r of rows) writeFileSync(r.logFile, line({ method: 'POST', url: '/v1/messages', status: 200, body: JSON.stringify({ model: 'claude-sonnet-5-5', output_config: { effort: 'medium' } }) }));
    w.printed.length = 0;
    expect(await attempt(w, { ...over, pins })).toBeNull();
    expect(w.printed.find((p) => p.check === 'evidence')).toMatchObject({ cause: 'token-move' });
    expect(w.printed.some((p) => p.check === 'refused')).toBe(false);
  });

  it('a token move redone from its journal after its moves were applied reads its usage-limit file from the bound backup, not from live raw', async () => {
    const w = world(0);
    writeFileSync(w.evidence, 'Cause: token-move: moved to token 2 in the limit wait\n');
    const over = { claudeBin: CLAUDE, hippoBuild: { hippoCommit: 'c'.repeat(40), hippoDirty: false, hippoDistHash: 'd'.repeat(64) } };
    const cut = w.cells[0]!;
    const rawRel = join('raw', cut.sequence, cut.arm, `seed${cut.seed}`);
    const marker = `${cut.taskId}.resume-limit1.txt`;
    mkdirSync(join(w.out, rawRel), { recursive: true });
    writeFileSync(join(w.out, rawRel, marker), 'limit\n');
    const backup = backupPathOf({ outDir: w.out, backupDir: w.backupDir }, 1);
    cpSync(w.out, backup, { recursive: true, preserveTimestamps: true });
    const dest = join(w.out, 'cutoffs', 'resume-1');
    const moves = { dest, moves: [{ from: join(w.out, rawRel, marker), to: join('raw', marker) }], lines: [], restores: [], fresh: true };
    const plan = { own: [], tails: { runs: { tail: null }, ledger: { tail: null } }, moves };
    const keptSha = createHash('sha256').update(JSON.stringify([])).digest('hex');
    writeFileSync(`${backup}.journal.json`, line({ phase: 'applying', out: norm(w.out), step: 0, keptSha, keptAttempts: [], plan, digest: 'x', at: 'x' }));
    mkdirSync(join(dest, 'raw'), { recursive: true });
    renameSync(join(w.out, rawRel, marker), join(dest, 'raw', marker));
    expect(await attempt(w, over)).toBeNull();
    expect(w.printed.find((p) => p.check === 'journal')).toMatchObject({ phase: 'applying', resume: 1 });
    expect(w.printed.find((p) => p.check === 'redo')).toMatchObject({ phase: 'applying' });
    expect(w.printed.some((p) => p.check === 'refused')).toBe(false);
    rmSync(join(backup, rawRel, marker));
    writeFileSync(join(w.out, rawRel, marker), 'limit\n');
    w.printed.length = 0;
    expect(await refusal(w, over)).toMatch(/^token-move-no-wait: /);
  });

  it('a Codex arm or a design other than r4', async () => {
    expect(await refusal(world(), { arms: ['S1', 'X1'] })).toMatch(/Codex/);
    expect(await refusal(world(), { design: DESIGNS.r3 })).toMatch(/round 4/);
  });

  it('an arm that reads its taught lessons', async () => {
    expect(await refusal(world(), { arms: ['S1', 'S4'] })).toMatch(/taught/);
  });

  it('a missing plan.json, or one other flags would build', async () => {
    const w = world();
    writeFileSync(join(w.out, 'plan.json'), `${JSON.stringify(w.cells.slice(0, 8), null, 2)}\n`);
    expect(await refusal(w)).toMatch(/plan\.json differs/);
    const m = world();
    expect(await refusal(m, { seeds: 1 })).toMatch(/plan\.json differs/);
    const gone = world();
    rmSync(join(gone.out, 'plan.json'));
    expect(await refusal(gone)).toMatch(/plan\.json is missing/);
  });

  it('records that are not a prefix of the plan', async () => {
    const w = world();
    appendFileSync(join(w.out, 'runs.jsonl'), line(recordOf(w.cells[5]!)));
    expect(await refusal(w)).toMatch(/not a prefix/);
  });

  it('a run with every record written', async () => {
    const w = world(16);
    expect(await refusal(w)).toMatch(/nothing to resume/);
  });

  it(`a resume past the ${MAX_RESUMES} Amendment N allows`, async () => {
    const w = world();
    const prior = (step: number, cause: string) => line({ when: 'resume', step, evidence: { sha256: cause, head: 'x', cause }, abandoned: null });
    writeFileSync(join(w.out, 'ledger.jsonl'), prior(1, 'a') + prior(2, 'b'));
    expect(await refusal(w)).toMatch(/resumed 2 times/);
  });

  it('the same step stopped again with the same cause, though the watchdog lines differ', async () => {
    const w = world();
    writeFileSync(join(w.out, 'ledger.jsonl'), line({ when: 'resume', step: 3, evidence: { sha256: 'other', head: 'x', cause: CAUSE }, abandoned: null }));
    expect(await refusal(w)).toMatch(/stopped again with the same cause/);
  });

  it('the same step stopped again with the same ABANDONED line, whatever the evidence says', async () => {
    const w = world();
    writeFileSync(join(w.out, 'ABANDONED'), 'still at the plan limit after 8 waits\nlast completed: step 2\n');
    writeFileSync(join(w.out, 'ledger.jsonl'), line({ when: 'resume', step: 3, evidence: { sha256: 'other', head: 'x', cause: 'host-restart', causeCode: 'host-restart' }, abandoned: 'still at the plan limit after 8 waits' }));
    expect(await refusal(w)).toMatch(/stopped again/);
  });

  it('a live process on the run folder, of any image, found by command line or exe path', async () => {
    const w = world();
    const node = () => [{ pid: 4242, ppid: 1, name: 'node.exe', commandLine: `node ab-run.mjs --design r4 --out ${w.out}`, exe: 'C:\\node\\node.exe' }];
    expect(await refusal(w, { listProcesses: node })).toMatch(/process 4242/);
    const python = () => [{ pid: 4343, ppid: 1, name: 'python.exe', commandLine: 'python -m pip list', exe: join(w.out, 'runs', 'venv', 'python.exe') }];
    expect(await refusal(w, { listProcesses: python })).toMatch(/process 4343/);
  });

  it.skipIf(process.platform !== 'win32')('a resume lock another open handle holds, for a dry run and a real one; a lock file nobody holds open does not block, whatever pid it names', async () => {
    const w = world();
    const lock = join(w.out, 'resume.lock');
    writeFileSync(lock, line({ pid: process.ppid, resume: 1, at: new Date().toISOString() }));
    expect(await refusal(w, { quietMs: 20 * 60_000 })).toMatch(/^not-quiet: /);
    const fd = holdLock(lock);
    try {
      expect(await refusal(w)).toMatch(/^lock-held: /);
      expect(await refusal(w, { dryRun: false })).toMatch(/^lock-held: /);
    } finally {
      closeSync(fd);
    }
    expect(await refusal(w, { quietMs: 20 * 60_000 })).toMatch(/^not-quiet: /);
  });

  it('a run folder that changed inside the quiet window', async () => {
    const w = world();
    expect(await refusal(w, { quietMs: 20 * 60_000 })).toMatch(/quiet minutes/);
  });

  it('a backup folder left with no journal, or a journal that says the resume was applied with no ledger line', async () => {
    const w = world();
    const backup = backupPathOf({ outDir: w.out, backupDir: w.backupDir }, 1);
    mkdirSync(backup, { recursive: true });
    expect(await refusal(w)).toMatch(/no journal/);
    const own = resolve(w.out).split('\\').join('/').toLowerCase();
    writeFileSync(`${backup}.journal.json`, line({ phase: 'resumed', out: own, at: 'x' }));
    expect(await refusal(w)).toMatch(/was applied, yet the ledger has no line/);
    writeFileSync(`${backup}.journal.json`, line({ phase: 'applying', out: `${own}-other`, at: 'x' }));
    expect(await refusal(w)).toMatch(/belongs to another run folder/);
  });

  it('a shell that sets CLAUDE_CONFIG_DIR, where the hook installer would write', async () => {
    const w = world();
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(w.out, 'elsewhere');
    try {
      expect(await refusal(w)).toMatch(/CLAUDE_CONFIG_DIR/);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = saved;
    }
    expect(existsSync(join(w.out, 'elsewhere'))).toBe(false);
  });

  it.skipIf(process.platform !== 'win32')('a real resume holds its lock open while it inspects, so a second open fails, and lets it go when it refuses', async () => {
    const w = world();
    const lock = join(w.out, 'resume.lock');
    writeFileSync(lock, line({ pid: process.ppid, at: 'x' }));
    let during: unknown = null;
    const listProcesses = () => {
      try {
        closeSync(openSync(lock, 'r'));
        during = 'opened';
      } catch (err) {
        during = (err as NodeJS.ErrnoException).code;
      }
      return [];
    };
    expect(await refusal(w, { dryRun: false, quietMs: 20 * 60_000, listProcesses })).toMatch(/^not-quiet: /);
    expect(during).toBe('EBUSY');
    expect(existsSync(lock)).toBe(false);
  });

  it('prints one JSON line per passed check before a refusal, with no record field beyond the cell names', async () => {
    const w = world();
    mkdirSync(join(w.out, 'runs'), { recursive: true });
    const listProcesses = () => [{ pid: 4242, ppid: 1, name: 'node.exe', commandLine: `node ab-run.mjs --out ${w.out}`, exe: '' }];
    await refusal(w, { listProcesses });
    expect(w.printed.map((l) => l.check)).toEqual(['evidence', 'arms', 'plan', 'records', 'resumes', 'refused']);
    expect(w.printed[0]).toMatchObject({ check: 'evidence', cause: 'outside-kill' });
    expect(w.printed.at(-1)).toEqual({ check: 'refused', ok: false, code: 'live-writer' });
    expect(JSON.stringify(w.printed)).not.toMatch(/node exited with code|4242|ab-run/);
  });
});

describe.runIf(process.platform === 'win32')('the resume wrapper (N3-9)', { timeout: 120_000 }, () => {
  const WRAP = resolve(__dirname, '..', 'scripts', 'token-eval', 'z0-resume.ps1');
  const flagsOf = (more: string[], base: { dir: string; unit: string; log: string; evidence: string; next: string; checkpoints: string }) => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', WRAP, '-Evidence', base.evidence, '-DriveLog', base.log, '-Folder', base.unit, '-Checkout', base.next, '-TokenVar', 'Z0_SUB_TOKEN_3', '-CheckpointDir', base.checkpoints, ...more], { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const words: string[] = JSON.parse(r.stdout.trim().replace(/^s4-run flags /, ''));
    const value = (name: string) => (words.includes(`-${name}`) ? words[words.indexOf(`-${name}`) + 1] : null);
    return { words, value };
  };

  it('builds the second resume from the first resume\'s launch line: the new checkout, the first resume\'s checkout as -ResumeOf, the new evidence, and no token schedule', () => {
    const dir = tmp('z0-wrap-').split('\\').join('/');
    const [stopped, resumed, next, checkpoints, unit] = ['r4f', 'r4f6', 'r4f7', 'checkpoints', 'raise/gr3'].map((n) => `${dir}/${n}`);
    for (const d of [`${stopped}/dist`, `${resumed}/dist`, next, checkpoints, unit]) mkdirSync(d, { recursive: true });
    const evidence = `${dir}/stop-evidence-2.txt`;
    writeFileSync(evidence, 'Cause: outside-kill: test\n');
    const log = `${dir}/resume-1-launch.txt`;
    writeFileSync(log, `12-02 04:39:36 launch gr3 pid 22748 -Checkout ${resumed} -Root ${dir} -Batch raise -Key gr3 -Toolchain python -Folder ${unit} -Retry 5 -Arms O1,S1,S2,S5 -MaxSeed 9 -TokenVar Z0_SUB_TOKEN_3 -Resume ${dir}/stop-evidence-1.txt -ResumeOf ${stopped} -BackupDir C:/z0-backup\n`);
    const base = { dir, unit, log, evidence, next, checkpoints };
    const print = flagsOf(['-PrintOnly'], base);
    expect(print.value('Checkout')).toBe(next);
    expect(print.value('ResumeOf')).toBe(resumed);
    expect(print.value('Resume')).toBe(evidence);
    expect(print.value('BackupDir')).toBe('C:/z0-backup');
    expect(print.value('CheckpointDir')).toBe(checkpoints);
    expect(print.value('TokenVar')).toBe('Z0_SUB_TOKEN_3');
    expect(print.value('Folder')).toBe(unit);
    expect(print.words.filter((w) => w === '-Resume' || w === '-ResumeOf' || w === '-Checkout')).toHaveLength(3);
    expect(print.words).not.toContain('-TokenSchedule');
    expect(print.words).not.toContain('-PlanOnly');
    expect(flagsOf(['-DryRun', '-PrintOnly'], base).words).toContain('-PlanOnly');
  });
});
