import { describe, it, expect, afterEach } from 'vitest';
import { closeSync, cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sealedError } from '../scripts/token-eval/ab-run.mjs';
import { runDirs } from '../scripts/token-eval/homes.mjs';
import { checkpointRun } from '../scripts/token-eval/run-state.mjs';
import { ResumeRefusal, taughtOf } from '../scripts/token-eval/resume-state.mjs';
import { argvOf, holdLock, lockHeld, reconcileAttempts, repairTail, sameShim, tailPlan, wordsOf, writerWords } from '../scripts/token-eval/resume-guard.mjs';
import { applyHomeRestores, findCheckpoint, homePlan, inHomeZone } from '../scripts/token-eval/resume-home.mjs';
import { checkRedo, norm, ownMatcher, priorArtefacts, readJournal, resumeOwn, writeJournal, backupPathOf } from '../scripts/token-eval/resume-backup.mjs';
import { redirectEnv, removeProbe } from '../scripts/token-eval/resume-probe.mjs';
import { ancestorMoves, checkCutoffPins, checkPre, checkpointBound, expectPreOf, hippoJsOf, ownOfResume, redoAttempts, transcriptMoves } from '../scripts/token-eval/resume.mjs';
import { REPO } from '../scripts/token-eval/exec.mjs';
import { cleanup, tmp } from './fixtures/z0-harness.js';

afterEach(() => cleanup());

const line = (o: object) => `${JSON.stringify(o)}\n`;
const codeOf = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (err) {
    expect(err).toBeInstanceOf(ResumeRefusal);
    return (err as ResumeRefusal).code;
  }
};

describe('attempt rows against limit files, results and request logs (A3-6)', () => {
  const T = 'n1';
  function raw(rows: number, { limits = [] as number[], result = false, statuses = [] as number[], resumeLimits = [] as number[] } = {}) {
    const dir = tmp('z0-guard-attempts-');
    const list = Array.from({ length: rows }, (_, i) => ({ taskId: T, kind: 'session', attempt: i + 1, sessionId: `s${i + 1}`, logFile: join('C:/elsewhere', `${T}.session${i + 1}.requests.jsonl`) }));
    for (const k of resumeLimits) list.push({ taskId: T, kind: 'resume', attempt: k, sessionId: `s${rows}`, logFile: join('C:/elsewhere', `${T}.resume${k}.requests.jsonl`) });
    for (const k of limits) writeFileSync(join(dir, `${T}.limit${k}.txt`), 'limit');
    if (result) writeFileSync(join(dir, `${T}.json`), '{}');
    if (statuses.length) writeFileSync(join(dir, `${T}.session${rows}.requests.jsonl`), statuses.map((status) => line({ url: '/v1/messages', status })).join(''));
    for (const k of resumeLimits) writeFileSync(join(dir, `${T}.resume-limit${k}.txt`), 'limit');
    return { dir, list };
  }
  const kept = (r: ReturnType<typeof raw>, fresh = false) => [...reconcileAttempts(r.dir, T, r.list, { fresh })].map((a) => a.attempt).sort();

  it('keeps every attempt that has its limit file, and the last attempt counts as cut when it has a result or its log ends in a success', () => {
    expect(kept(raw(0))).toEqual([]);
    expect(kept(raw(2, { limits: [1, 2] }))).toEqual([1, 2]);
    expect(kept(raw(2, { limits: [1], result: true }))).toEqual([1]);
    expect(kept(raw(2, { limits: [1], statuses: [200, 200] }))).toEqual([1]);
    expect(kept(raw(1, {}))).toEqual([]);
  });

  it('refuses a last attempt with no limit file and no result whose log ends in a refused request, since it may have hit the limit before the stop', () => {
    const late = raw(2, { limits: [1], statuses: [200, 429] });
    expect(codeOf(() => reconcileAttempts(late.dir, T, late.list, { fresh: false }))).toBe('attempt-ambiguous');
    const r = raw(1, { statuses: [529] });
    expect(codeOf(() => reconcileAttempts(r.dir, T, r.list, { fresh: false }))).toBe('attempt-ambiguous');
  });

  it('refuses a gap, a stray limit file, misnumbered rows, a limit in both turns and a first cell with a limit', () => {
    const gap = raw(3, { limits: [1] });
    expect(codeOf(() => reconcileAttempts(gap.dir, T, gap.list, { fresh: false }))).toBe('attempt-gap');
    const stray = raw(2, { limits: [2] });
    expect(codeOf(() => reconcileAttempts(stray.dir, T, stray.list, { fresh: false }))).toBe('attempt-markers');
    const rows = raw(2, { limits: [1] });
    rows.list[1]!.attempt = 3;
    expect(codeOf(() => reconcileAttempts(rows.dir, T, rows.list, { fresh: false }))).toBe('attempt-rows');
    const both = raw(2, { limits: [1], result: true, resumeLimits: [1] });
    expect(codeOf(() => reconcileAttempts(both.dir, T, both.list, { fresh: false }))).toBe('limit-both-turns');
    expect(codeOf(() => reconcileAttempts(both.dir, T, both.list, { fresh: true }))).toBe('limit-both-turns');
    const first = raw(2, { limits: [1], result: true });
    expect(codeOf(() => reconcileAttempts(first.dir, T, first.list, { fresh: true }))).toBe('limit-first-cell');
  });

  const follow = (r: ReturnType<typeof raw>, followUpRestores: number, { fresh = false, cause = 'token-move' as string | null } = {}) => reconcileAttempts(r.dir, T, r.list, { fresh, cause, followUpRestores });

  it('keeps no attempt of a token-moved cell that hit the limit in its follow-up turn, so the whole cell is redone from its pre-session state', () => {
    for (const fresh of [false, true]) {
      expect([...follow(raw(1, { result: true, resumeLimits: [1] }), 0, { fresh })]).toEqual([]);
      expect([...follow(raw(1, { result: true, resumeLimits: [1, 2] }), 1, { fresh })]).toEqual([]);
      expect([...follow(raw(1, { result: true, resumeLimits: [1, 2, 3] }), 2, { fresh })]).toEqual([]);
    }
    const other = raw(1, { result: true, resumeLimits: [1] });
    other.list.push({ taskId: 'n2', kind: 'resume', attempt: 4, sessionId: 's9', logFile: join('C:/elsewhere', 'n2.resume4.requests.jsonl') });
    expect([...follow(other, 0)]).toEqual([]);
  });

  it('refuses a follow-up usage-limit hit outside a token move, before it reads the rows', () => {
    for (const cause of ['outside-kill', 'runner-crash', null]) {
      expect(codeOf(() => follow(raw(1, { result: true, resumeLimits: [1] }), 0, { cause }))).toBe('limit-follow-up');
      expect(codeOf(() => follow(raw(3, { resumeLimits: [2] }), 7, { cause }))).toBe('limit-follow-up');
    }
    expect(codeOf(() => reconcileAttempts(raw(1, { resumeLimits: [1] }).dir, T, [], { fresh: false }))).toBe('limit-follow-up');
  });

  it('refuses a token-moved follow-up whose first turn is not one session row numbered 1', () => {
    expect(codeOf(() => follow(raw(0, { resumeLimits: [1] }), 0))).toBe('attempt-rows');
    expect(codeOf(() => follow(raw(2, { result: true, resumeLimits: [1] }), 0))).toBe('attempt-rows');
    const misnumbered = raw(1, { result: true, resumeLimits: [1] });
    misnumbered.list[0]!.attempt = 2;
    expect(codeOf(() => follow(misnumbered, 0))).toBe('attempt-rows');
  });

  it('refuses a token-moved follow-up whose attempt rows and usage-limit files are not both 1 to k', () => {
    const missingRow = raw(1, { result: true, resumeLimits: [1, 2] });
    missingRow.list.pop();
    expect(codeOf(() => follow(missingRow, 1))).toBe('attempt-markers');
    const extraRow = raw(1, { result: true, resumeLimits: [1, 2] });
    extraRow.list.push({ taskId: T, kind: 'resume', attempt: 3, sessionId: 's1', logFile: join('C:/elsewhere', `${T}.resume3.requests.jsonl`) });
    expect(codeOf(() => follow(extraRow, 1))).toBe('attempt-markers');
    expect(codeOf(() => follow(raw(1, { result: true, resumeLimits: [2] }), 0))).toBe('attempt-markers');
    expect(codeOf(() => follow(raw(1, { result: true, resumeLimits: [1, 3] }), 1))).toBe('attempt-markers');
    const gapRows = raw(1, { result: true, resumeLimits: [1, 2] });
    gapRows.list[2]!.attempt = 3;
    expect(codeOf(() => follow(gapRows, 1))).toBe('attempt-markers');
  });

  it('refuses a token-moved follow-up whose stop did not come in the wait after its last usage-limit file', () => {
    expect(codeOf(() => follow(raw(1, { result: true, resumeLimits: [1, 2] }), 0))).toBe('token-move-not-waiting');
    expect(codeOf(() => follow(raw(1, { result: true, resumeLimits: [1, 2] }), 2))).toBe('token-move-not-waiting');
    expect(codeOf(() => follow(raw(1, { result: true, resumeLimits: [1] }), 1))).toBe('token-move-not-waiting');
    expect([...follow(raw(1, { result: true, resumeLimits: [1, 2] }), 1)]).toEqual([]);
  });
});

describe('the tail repair binds to the planned prefix and keeps only the resume\'s own lines (A3-9)', () => {
  const own = (row: { when?: string }) => row.when === 'resume' || row.when === 'resume-surfaces';
  function file(text: string) {
    const f = join(tmp('z0-guard-tail-'), 'ledger.jsonl');
    writeFileSync(f, text);
    return f;
  }
  const planOf = (f: string, keepBytes: number, tail: { text: string; whole: boolean } | null) => tailPlan(f, { tail, keepBytes });

  it('cuts a planned partial tail, and on a redo keeps the own lines it appended and cuts a torn own append', () => {
    const head = line({ order: 1, when: 'end' });
    const f = file(`${head}{"order":2,"wh`);
    const plan = planOf(f, Buffer.byteLength(head), { text: '{"order":2,"wh', whole: false });
    repairTail(f, plan, own);
    expect(readFileSync(f, 'utf8')).toBe(head);
    writeFileSync(f, `${head}${line({ when: 'resume-surfaces', order: 2 })}{"when":"resume","or`);
    repairTail(f, plan, own);
    expect(readFileSync(f, 'utf8')).toBe(`${head}${line({ when: 'resume-surfaces', order: 2 })}`);
  });

  it('cuts a torn own append on a ledger that ended clean, so the next append starts on its own line', () => {
    const head = line({ order: 1, when: 'end' });
    const f = file(head);
    const plan = planOf(f, Buffer.byteLength(head), null);
    writeFileSync(f, `${head}{"when":"resume-surf`);
    repairTail(f, plan, own);
    expect(readFileSync(f, 'utf8')).toBe(head);
  });

  it('adds the newline a whole last line lacks, once', () => {
    const head = line({ order: 1 });
    const f = file(`${head}{"order":2}`);
    const plan = planOf(f, Buffer.byteLength(head), { text: '{"order":2}', whole: true });
    repairTail(f, plan, own);
    repairTail(f, plan, own);
    expect(readFileSync(f, 'utf8')).toBe(`${head}${line({ order: 2 })}`);
  });

  it('refuses a changed prefix and a line after the cut that the resume did not write', () => {
    const head = line({ order: 1, when: 'end' });
    const f = file(head);
    const plan = planOf(f, Buffer.byteLength(head), null);
    writeFileSync(f, `${head}${line({ order: 2, when: 'pre-session' })}`);
    expect(codeOf(() => repairTail(f, plan, own))).toBe('tail-foreign');
    writeFileSync(f, line({ order: 9, when: 'end' }));
    expect(codeOf(() => repairTail(f, plan, own))).toBe('tail-prefix');
  });
});

describe('the shim check compares bytes, not case (A3-12)', () => {
  const made = '#!/bin/sh\nexport HOME="C:\\out" USERPROFILE="C:\\out"\nexec "C:\\node\\node.exe" "C:\\wt\\r4f\\bin\\hippo.js" "$@"\n';
  const paths = ['C:\\out', 'C:\\node\\node.exe', 'C:\\wt\\r4f\\bin\\hippo.js'];

  it('passes the same script with its embedded paths in another case or slash, and fails a changed command or another path', () => {
    expect(sameShim(made, made, paths)).toBe(true);
    expect(sameShim(made.replace('C:\\wt\\r4f\\bin\\hippo.js', 'c:/WT/r4f/bin/hippo.js'), made, paths)).toBe(true);
    expect(sameShim(made.replace('exec ', 'EXEC '), made, paths)).toBe(false);
    expect(sameShim(made.replace('USERPROFILE', 'userprofile'), made, paths)).toBe(false);
    expect(sameShim(made.replace('r4f\\bin', 'r4f6\\bin'), made, paths)).toBe(false);
  });
});

describe('the argv words a live-writer check reads (O-1)', () => {
  it('splits a command line by the Windows rules, and splits a shell\'s command string again', () => {
    expect(argvOf('node "C:\\a b\\x.mjs" --out C:/r "q\\"x"')).toEqual(['node', 'C:\\a b\\x.mjs', '--out', 'C:/r', 'q"x']);
    expect(wordsOf('bash -c "cat C:/r/ledger.jsonl"')).toContain('C:/r/ledger.jsonl');
    expect(wordsOf('node x.mjs --out=C:/r')).toContain('C:/r');
    expect(wordsOf('claude -p "look at C:/r now"')).not.toContain('C:/r');
  });
});

describe.skipIf(process.platform !== 'win32')('the resume lock is held by the OS (A3-10)', () => {
  it('refuses a second holder while the first holds it, and frees it when the first closes', () => {
    const lock = join(tmp('z0-guard-lock-'), 'resume.lock');
    const fd = holdLock(lock);
    expect(lockHeld(lock)).toBe(true);
    expect(codeOf(() => holdLock(lock))).toBe('lock-held');
    closeSync(fd);
    expect(lockHeld(lock)).toBe(false);
    closeSync(holdLock(lock));
  });
});

describe('the home rollback from a checkpoint (A3-4)', () => {
  function home() {
    const out = tmp('z0-guard-home-');
    const dirs = runDirs(out, 'seqH', 'O1', 6);
    const run = { runName: 'seqH', arm: 'O1', seed: 6, dirs };
    mkdirSync(join(dirs.root, 'claude-config', 'backups'), { recursive: true });
    mkdirSync(join(dirs.root, 'claude-config', 'projects', 'C--w', 'memory'), { recursive: true });
    mkdirSync(join(dirs.root, 'work'), { recursive: true });
    mkdirSync(join(dirs.root, 'codex-home'), { recursive: true });
    mkdirSync(join(dirs.root, 'home'), { recursive: true });
    writeFileSync(join(dirs.root, 'claude-config', '.claude.json'), '{"numStartups":3}\n');
    writeFileSync(join(dirs.root, 'claude-config', 'settings.json'), '{"a":1}\n');
    writeFileSync(join(dirs.root, 'claude-config', 'backups', 'old.json'), 'old\n');
    writeFileSync(join(dirs.root, 'claude-config', 'projects', 'C--w', 'memory', 'MEMORY.md'), 'note\n');
    writeFileSync(join(dirs.root, 'work', 'a.txt'), 'work\n');
    const seam = join(out, 'checkpoints');
    checkpointRun({ checkpointSeam: seam, records: { length: 12 } }, run, 11);
    return { out, run, seam };
  }
  const zone = (root: string) => {
    const files: Record<string, string> = {};
    const walk = (abs: string, rel: string) => {
      for (const n of readdirSync(abs)) {
        const r = rel ? `${rel}/${n}` : n;
        if (!inHomeZone(r)) continue;
        const p = join(abs, n);
        if (statSync(p).isDirectory()) walk(p, r);
        else files[r] = readFileSync(p, 'utf8');
      }
    };
    walk(root, '');
    return files;
  };

  it('moves new and changed files aside and puts back each changed or deleted file from the checkpoint, verified by hash, and keeps folders that were there at the checkpoint', async () => {
    const h = home();
    const before = zone(h.run.dirs.root);
    const ckpt = findCheckpoint(h.seam, h.run, 11, null)!;
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(join(h.run.dirs.root, 'claude-config', '.claude.json'), '{"numStartups":4}\n');
    rmSync(join(h.run.dirs.root, 'claude-config', 'settings.json'));
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'new.json'), 'new\n');
    mkdirSync(join(h.run.dirs.root, 'claude-config', 'statsig'));
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'statsig', 's.json'), 's\n');
    writeFileSync(join(h.run.dirs.root, 'work', 'b.txt'), 'work is not home\n');
    const plan = homePlan(h.run.dirs.root, ckpt, { boundary: Date.now(), keptAttempts: false });
    expect(plan.moves.map((m) => m.to).sort()).toEqual(['claude-config/.claude.json', 'claude-config/new.json', 'claude-config/statsig']);
    expect(plan.restores.map((r) => r.copyOf).sort()).toEqual(['claude-config/.claude.json', 'claude-config/settings.json']);
    const aside = join(h.out, 'aside');
    for (const m of plan.moves) {
      mkdirSync(join(aside, m.to, '..'), { recursive: true });
      renameSync(m.from, join(aside, m.to));
    }
    applyHomeRestores(plan.restores);
    expect(zone(h.run.dirs.root)).toEqual(before);
    expect(readdirSync(h.run.dirs.root).sort()).toEqual(['claude-config', 'codex-home', 'home', 'work']);
  });

  it('refuses a checkpoint of another run, one taken before the cell\'s record or after the cut-off cell started, and a tampered copy', () => {
    const h = home();
    const other = { ...h.run, dirs: runDirs(join(h.out, 'elsewhere'), 'seqH', 'O1', 6) };
    expect(codeOf(() => findCheckpoint(h.seam, other, 11, null))).toBe('checkpoint-other-run');
    expect(codeOf(() => findCheckpoint(h.seam, h.run, 11, Date.now() - 60_000))).toBe('checkpoint-late');
    const m = join(h.seam, 'seqH-O1-seed6', '11', 'manifest.json');
    const manifest = JSON.parse(readFileSync(m, 'utf8'));
    writeFileSync(m, JSON.stringify({ ...manifest, recordsAtTake: 11 }));
    expect(codeOf(() => findCheckpoint(h.seam, h.run, 11, null))).toBe('checkpoint-early');
    writeFileSync(m, JSON.stringify(manifest));
    rmSync(join(h.run.dirs.root, 'claude-config', 'settings.json'));
    writeFileSync(join(h.seam, 'seqH-O1-seed6', '11', 'root', 'claude-config', 'settings.json'), '{"a":2}\n');
    const ckpt = findCheckpoint(h.seam, h.run, 11, null)!;
    expect(codeOf(() => homePlan(h.run.dirs.root, ckpt, { boundary: Date.now(), keptAttempts: false }))).toBe('checkpoint-copy');
  });

  it('with a kept usage-limit attempt, keeps what changed before the limit and refuses a change or a deletion after it', async () => {
    const h = home();
    const ckpt = findCheckpoint(h.seam, h.run, 11, null)!;
    writeFileSync(join(h.run.dirs.root, 'claude-config', '.claude.json'), '{"numStartups":4}\n');
    await new Promise((r) => setTimeout(r, 30));
    const boundary = Date.now();
    await new Promise((r) => setTimeout(r, 30));
    expect(homePlan(h.run.dirs.root, ckpt, { boundary, keptAttempts: true })).toEqual({ moves: [], restores: [] });
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'settings.json'), '{"a":9}\n');
    expect(codeOf(() => homePlan(h.run.dirs.root, ckpt, { boundary, keptAttempts: true }))).toBe('home-ambiguous');
  });
});

describe('the files a prior resume left are its own (A3-11)', () => {
  it('names the exit file, warm-up folder and files, and cut-off folder of each applied prior resume, and nothing of a later one', () => {
    const out = join(tmp('z0-guard-prior-'), 'run');
    mkdirSync(out);
    const opts = { outDir: out, backupDir: tmp('z0-guard-prior-backup-') };
    writeJournal(backupPathOf(opts, 1), { phase: 'resumed', out: norm(out), step: 3, keptSha: 'x' });
    const own = ownMatcher(priorArtefacts(opts, [{ resume: 1, step: 3, cutoffDir: 'cutoffs/seqA/S1/seed1/resume-1' }]));
    for (const rel of ['exit-before-resume-1.txt', 'exit-before-resume-1.txt.2', 'warmup.resume-1/claude/x.json', 'warmup.resume-1-2/y', 'warmups/claude-sonnet.resume-1.start.json', 'warmups/claude-sonnet.resume-1.json', 'cutoffs/seqA/S1/seed1/resume-1/raw/n1.json']) {
      expect(own(rel), rel).toBe(true);
    }
    for (const rel of ['exit-before-resume-2.txt', 'warmup.resume-2/x', 'warmups/claude-sonnet.json', 'runs/seqB/S1/seed1/x', 'exit-before-resume-10.txt']) expect(own(rel), rel).toBe(false);
    expect(codeOf(() => priorArtefacts(opts, [{ resume: 1, step: 4, cutoffDir: 'x' }]))).toBe('journal-prior');
    expect(codeOf(() => priorArtefacts(opts, [{ resume: 2, step: 3, cutoffDir: 'x' }]))).toBe('journal-prior');
    expect(ownMatcher(resumeOwn(2))('warmup.resume-2/z')).toBe(true);
  });
});

describe('a redo checks the run folder against the backup (A3-8)', () => {
  function folder() {
    const root = tmp('z0-guard-redo-');
    const out = join(root, 'run');
    mkdirSync(join(out, 'raw'), { recursive: true });
    writeFileSync(join(out, 'raw', 'n1.json'), 'cut\n');
    writeFileSync(join(out, 'raw', 'n0.json'), 'kept\n');
    writeFileSync(join(out, 'ledger.jsonl'), line({ order: 0 }));
    const backup = join(root, 'backup');
    cpSync(out, backup, { recursive: true });
    const dest = join(out, 'cutoffs', 'seqA', 'S1', 'seed1', 'resume-1');
    const plan = { moves: { dest, moves: [{ from: join(out, 'raw', 'n1.json'), to: join('raw', 'n1.json') }] }, own: [{ prefix: 'ledger.jsonl' }] };
    return { out, backup, dest, plan };
  }

  it('passes when only planned moves and own files changed, and refuses a new, changed or lost file', () => {
    const f = folder();
    checkRedo(f.out, f.backup, f.plan);
    mkdirSync(join(f.dest, 'raw'), { recursive: true });
    renameSync(join(f.out, 'raw', 'n1.json'), join(f.dest, 'raw', 'n1.json'));
    writeFileSync(join(f.out, 'ledger.jsonl'), `${line({ order: 0 })}${line({ when: 'resume' })}`);
    checkRedo(f.out, f.backup, f.plan);
    writeFileSync(join(f.out, 'raw', 'n2.json'), 'new\n');
    expect(codeOf(() => checkRedo(f.out, f.backup, f.plan))).toBe('redo-changed');
    rmSync(join(f.out, 'raw', 'n2.json'));
    writeFileSync(join(f.out, 'raw', 'n0.json'), 'changed\n');
    expect(codeOf(() => checkRedo(f.out, f.backup, f.plan))).toBe('redo-changed');
    writeFileSync(join(f.out, 'raw', 'n0.json'), 'kept\n');
    rmSync(join(f.dest, 'raw', 'n1.json'));
    expect(codeOf(() => checkRedo(f.out, f.backup, f.plan))).toBe('redo-changed');
  });
});

describe('the setup probe env and the sealed diagnostics', () => {
  it('moves only paths inside the run folder into the probe, never a sibling that shares its prefix (A3-1)', () => {
    const out = 'C:\\z\\run';
    const env = { A: 'C:\\z\\run\\runs\\x', B: 'C:/z/run', C: 'C:\\z\\run.gate', D: 'C:\\z\\run\\bin;C:\\z\\run.gate;C:\\z\\run', E: 'C:\\z\\runner' };
    const r = redirectEnv(env, out, 'P:\\m');
    expect(r).toEqual({ A: 'P:\\m\\runs\\x', B: 'P:\\m', C: 'C:\\z\\run.gate', D: 'P:\\m\\bin;C:\\z\\run.gate;P:\\m', E: 'C:\\z\\runner' });
  });

  it('writes a refusal\'s message to a diagnostic file and gives only its code and the file\'s path (A3-13)', () => {
    const dir = tmp('z0-guard-diag-');
    const err = Object.assign(new Error('transcript 0f8fad5b-d9cb-469f-a165-70867728950e named resolved-true'), { code: 'transcript-late' });
    const sealed = sealedError(err, dir);
    const msg = JSON.parse(sealed.message);
    expect(Object.keys(msg).sort()).toEqual(['diag', 'error']);
    expect(msg.error).toBe('transcript-late');
    expect(sealed.message).not.toMatch(/0f8fad5b|resolved/);
    expect(readFileSync(msg.diag, 'utf8')).toMatch(/resolved-true/);
    expect(JSON.parse(sealedError(new Error('x')).message).error).toBe('resume-error');
  });
});

describe('the replay check of a run\'s first cell (A3-5, N3-2)', () => {
  it('is set for a fresh cut with a pre-session line, so a failed replay setup throws instead of writing an invalid record', () => {
    const p = { n: 4, pre: { surfaces: {} }, moves: { fresh: true } };
    expect(expectPreOf(p)?.order).toBe(4);
    expect(expectPreOf({ ...p, pre: null })).toBeNull();
  });
});

describe('round-4 fixes (F-6 to F-14)', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  function homeRun() {
    const out = tmp('z0-guard-r4-');
    const dirs = runDirs(out, 'seqH', 'O1', 6);
    const run = { runName: 'seqH', arm: 'O1', seed: 6, dirs };
    mkdirSync(join(dirs.root, 'claude-config', 'projects', 'C--w'), { recursive: true });
    writeFileSync(join(dirs.root, 'claude-config', 'settings.json'), '{"a":1}\n');
    writeFileSync(join(dirs.root, 'claude-config', 'projects', 'C--w', 's1.jsonl'), '{}\n');
    const seam = join(out, 'checkpoints');
    checkpointRun({ checkpointSeam: seam, records: { length: 12 } }, run, 11);
    return { out, run, seam };
  }

  it('F-13: a prior resume\'s own files count as its own only when they changed before it finished, and the venv notes of its replay start are its own', () => {
    const out = join(tmp('z0-guard-until-'), 'run');
    mkdirSync(out);
    const opts = { outDir: out, backupDir: tmp('z0-guard-until-backup-') };
    writeJournal(backupPathOf(opts, 1), { phase: 'resumed', out: norm(out), step: 3, keptSha: 'x' });
    const own = ownMatcher(priorArtefacts(opts, [{ resume: 1, step: 3, cutoffDir: 'cutoffs/seqA/S1/seed1/resume-1' }]));
    expect(own('warmup.resume-1/claude/x.json', Date.now() - 60_000)).toBe(true);
    expect(own('warmup.resume-1/claude/x.json', Date.now() + 60_000)).toBe(false);
    expect(own('raw/seqB/S2/seed4/n7.venv.txt', Date.now() - 60_000)).toBe(true);
    expect(own('raw/seqB/S2/seed4/n7.venv-remove.txt', Date.now() + 60_000)).toBe(false);
    expect(own('raw/seqB/S2/seed4/n7.json', Date.now() - 60_000)).toBe(false);
    expect(ownMatcher([{ prefix: 'claude-config/a.json' }])('claude-config/a.json.1')).toBe(false);
  });

  it('F-6: a redo takes its kept usage-limit attempts from the backup, and refuses when the backup lacks one', () => {
    const out = join(tmp('z0-guard-redo-att-'), 'run');
    const rawDir = join(out, 'raw', 'seqA', 'S1', 'seed1');
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(join(rawDir, 'attempts.jsonl'), '');
    const opts = { outDir: out, backupDir: tmp('z0-guard-redo-att-backup-') };
    const saved = join(backupPathOf(opts, 1), 'raw', 'seqA', 'S1', 'seed1');
    mkdirSync(saved, { recursive: true });
    writeFileSync(join(saved, 'attempts.jsonl'), line({ taskId: 'n1', kind: 'session', attempt: 1 }) + line({ taskId: 'n1', kind: 'session', attempt: 2 }));
    const redo = (kept: string[]) => ({ resumeNo: 1, journal: { keptAttempts: kept } });
    expect([...redoAttempts(opts, redo(['session|1']), out, rawDir, 'n1')].map((a: { attempt: number }) => a.attempt)).toEqual([1]);
    expect(codeOf(() => redoAttempts(opts, redo(['session|1', 'session|3']), out, rawDir, 'n1'))).toBe('journal-attempts');
  });

  it('F-7: with a kept usage-limit attempt, refuses a home file written after the limit even with its checkpoint bytes, and a file of the limited attempt deleted after it', async () => {
    const h = homeRun();
    const ckpt = findCheckpoint(h.seam, h.run, 11, null)!;
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'a1.json'), 'attempt 1\n');
    await wait(30);
    const boundary = Date.now();
    await wait(30);
    expect(homePlan(h.run.dirs.root, ckpt, { boundary, keptAttempts: true })).toEqual({ moves: [], restores: [] });
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'settings.json'), '{"a":1}\n');
    expect(codeOf(() => homePlan(h.run.dirs.root, ckpt, { boundary, keptAttempts: true }))).toBe('home-ambiguous');
    const g = homeRun();
    const gk = findCheckpoint(g.seam, g.run, 11, null)!;
    writeFileSync(join(g.run.dirs.root, 'claude-config', 'a1.json'), 'attempt 1\n');
    await wait(30);
    const limit = Date.now();
    await wait(30);
    rmSync(join(g.run.dirs.root, 'claude-config', 'a1.json'));
    expect(codeOf(() => homePlan(g.run.dirs.root, gk, { boundary: limit, keptAttempts: true }))).toBe('home-ambiguous');
  });

  it('F-10: moves a new file that sits directly in claude-config/projects, and leaves a project folder\'s new transcript to the transcript moves', async () => {
    const h = homeRun();
    const ckpt = findCheckpoint(h.seam, h.run, 11, null)!;
    await wait(20);
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'projects', 'stray.json'), 'x\n');
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'projects', 'C--w', 's2.jsonl'), '{}\n');
    const plan = homePlan(h.run.dirs.root, ckpt, { boundary: Date.now(), keptAttempts: false });
    expect(plan.moves.map((m: { to: string }) => m.to)).toEqual(['claude-config/projects/stray.json']);
  });

  it('F-14: refuses a checkpoint whose time it was taken does not parse', () => {
    const h = homeRun();
    const m = join(h.seam, 'seqH-O1-seed6', '11', 'manifest.json');
    writeFileSync(m, JSON.stringify({ ...JSON.parse(readFileSync(m, 'utf8')), takenAt: 'later' }));
    expect(codeOf(() => findCheckpoint(h.seam, h.run, 11, Date.now()))).toBe('checkpoint-bad');
  });

  it('F-8: refuses when a kept usage-limit attempt noted an instruction file above its work folder, even after a later attempt deleted that file', () => {
    const out = tmp('z0-guard-anc-');
    const dirs = runDirs(out, 'seqA', 'S1', 1);
    mkdirSync(dirs.work, { recursive: true });
    const rawDir = join(out, 'raw', 'seqA', 'S1', 'seed1');
    mkdirSync(rawDir, { recursive: true });
    const cut = { keptAttempts: new Set([{ kind: 'session', attempt: 1 }]), pre: null, step: { taskId: 'n1' } };
    const cutRun = { dirs, rawDir };
    expect(ancestorMoves({ outDir: out }, cut, cutRun, Date.now())).toEqual([]);
    writeFileSync(join(rawDir, 'n1.ancestor.txt'), `${join(out, 'runs', 'CLAUDE.md')}\n`);
    expect(codeOf(() => ancestorMoves({ outDir: out }, cut, cutRun, Date.now()))).toBe('ancestor-kept-attempt');
    expect(ancestorMoves({ outDir: out }, { ...cut, keptAttempts: new Set() }, cutRun, Date.now())).toEqual([]);
  });

  it('F-9: cuts a torn append split inside a multi-byte character at the last whole line, at every split byte', () => {
    const own = (row: { when?: string }) => row.when === 'resume' || row.when === 'resume-surfaces';
    const head = line({ order: 1, when: 'end' });
    const mine = line({ when: 'resume-surfaces', order: 2 });
    const torn = Buffer.from(line({ when: 'resume', order: 2, evidence: 'a\u2192b\u00e9' }), 'utf8');
    const at = torn.indexOf(Buffer.from('\u2192', 'utf8'));
    for (const cutAt of [at + 1, at + 2, at + 3, at + 4]) {
      const f = join(tmp('z0-guard-utf8-'), 'ledger.jsonl');
      writeFileSync(f, head);
      const plan = tailPlan(f, { tail: null, keepBytes: Buffer.byteLength(head) });
      writeFileSync(f, Buffer.concat([Buffer.from(head + mine, 'utf8'), torn.subarray(0, cutAt)]));
      repairTail(f, plan, own);
      expect(readFileSync(f, 'utf8'), String(cutAt)).toBe(head + mine);
    }
  });

  it('F-11: takes the hippo.js of the first resume only when its build is this checkout\'s build', () => {
    const at = (resumeOf: string) => [{ resumeEntry: { resumeOf } }];
    expect(hippoJsOf({ hippoJs: 'x' }, [])).toBe('x');
    expect(hippoJsOf({}, at(REPO))).toBe(join(REPO, 'bin', 'hippo.js'));
    const other = tmp('z0-guard-hippo-');
    expect(codeOf(() => hippoJsOf({}, at(other)))).toBe('hippo-js-missing');
    cpSync(join(REPO, 'bin'), join(other, 'bin'), { recursive: true });
    mkdirSync(join(other, 'dist'));
    expect(codeOf(() => hippoJsOf({}, at(other)))).toBe('hippo-js-build');
  });

  it('F-12: finds a writer that names the folder as a Git Bash path, through a combined shell flag, in single quotes or after a redirect', () => {
    const wants = ['c:/z0/run'];
    const hit = (commandLine: string) => writerWords([{ exe: 'C:/bin/bash.exe', commandLine }], wants).length;
    expect(hit('bash -c "tail -f /c/z0/run/ledger.jsonl"')).toBe(1);
    expect(hit('bash -lc "node w.mjs --out C:/z0/run"')).toBe(1);
    expect(hit('bash -c "cat \'C:/z0/run/runs.jsonl\'"')).toBe(1);
    expect(hit('bash -c "echo x >C:/z0/run/a.txt"')).toBe(1);
    expect(hit('claude -p "look at C:/z0/run now"')).toBe(0);
    expect(hit('bash -c "ls C:/z0/run2"')).toBe(0);
  });
});

describe('round-5 fixes (F-17 to F-24)', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  function homeRun() {
    const out = tmp('z0-guard-r5-');
    const dirs = runDirs(out, 'seqH', 'O1', 6);
    const run = { runName: 'seqH', arm: 'O1', seed: 6, dirs };
    mkdirSync(join(dirs.root, 'claude-config', 'projects', 'C--w'), { recursive: true });
    writeFileSync(join(dirs.root, 'claude-config', 'settings.json'), '{"a":1}\n');
    writeFileSync(join(dirs.root, 'claude-config', 'CLAUDE.md'), 'rules\n');
    writeFileSync(join(dirs.root, 'claude-config', 'projects', 'C--w', 's1.jsonl'), '{}\n');
    const seam = join(out, 'checkpoints');
    checkpointRun({ checkpointSeam: seam, records: { length: 12 } }, run, 11);
    return { run, ckpt: findCheckpoint(seam, run, 11, null)! };
  }

  it('F-17: a cut with no pre-session line whose venv setup passed still holds the replay to a passing setup', () => {
    expect(expectPreOf({ pre: null, setupPassed: true, n: 7 })).toMatchObject({ order: 7 });
    expect(expectPreOf({ pre: null, setupPassed: false, n: 7 })).toBeNull();
  });

  it('F-18: with a kept usage-limit attempt, refuses a file the limited attempt made in the run folder itself and deleted after the limit', async () => {
    const h = homeRun();
    writeFileSync(join(h.run.dirs.root, 'a1.txt'), 'attempt 1\n');
    await wait(30);
    const boundary = Date.now();
    await wait(30);
    expect(homePlan(h.run.dirs.root, h.ckpt, { boundary, keptAttempts: true })).toEqual({ moves: [], restores: [] });
    rmSync(join(h.run.dirs.root, 'a1.txt'));
    expect(codeOf(() => homePlan(h.run.dirs.root, h.ckpt, { boundary, keptAttempts: true }))).toBe('home-ambiguous');
  });

  it('F-20: with a kept usage-limit attempt, refuses a file the limited attempt left in claude-config/projects or a project folder once it is deleted or changed after the limit', async () => {
    const h = homeRun();
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'projects', 'stray.json'), 'a1\n');
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'projects', 'C--w', 'index.json'), 'a1\n');
    await wait(30);
    const boundary = Date.now();
    await wait(30);
    expect(homePlan(h.run.dirs.root, h.ckpt, { boundary, keptAttempts: true })).toEqual({ moves: [], restores: [] });
    writeFileSync(join(h.run.dirs.root, 'claude-config', 'projects', 'C--w', 'index.json'), 'a2\n');
    expect(codeOf(() => homePlan(h.run.dirs.root, h.ckpt, { boundary, keptAttempts: true }))).toBe('home-ambiguous');
    const g = homeRun();
    writeFileSync(join(g.run.dirs.root, 'claude-config', 'projects', 'stray.json'), 'a1\n');
    await wait(30);
    const limit = Date.now();
    await wait(30);
    rmSync(join(g.run.dirs.root, 'claude-config', 'projects', 'stray.json'));
    expect(codeOf(() => homePlan(g.run.dirs.root, g.ckpt, { boundary: limit, keptAttempts: true }))).toBe('home-ambiguous');
  });

  it('F-21: a teach whose record names its follow-up session refuses when its follow-up result is gone', () => {
    const out = tmp('z0-guard-taught-');
    const run = { dirs: runDirs(out, 'seqT', 'S1', 1), rawDir: join(out, 'raw', 'seqT', 'S1', 'seed1') };
    mkdirSync(run.rawDir, { recursive: true });
    writeFileSync(join(run.rawDir, 'attempts.jsonl'), '');
    const look = { lessons: new Map([['L1', { lesson: 'L1' }]]) };
    const kept = (r: object) => [{ order: 3, step: { role: { kind: 'teach', lessonId: 'L1' } }, record: { taskId: 'n3', surfaceRestored: true, ...r } }];
    expect(taughtOf(look, run, kept({ resumeSessionId: null }), [])).toEqual([]);
    expect(codeOf(() => taughtOf(look, run, kept({ resumeSessionId: 'abc' }), []))).toBe('taught-evidence');
  });

  it('F-22: the probe folder removal waits out a busy folder and passes any other error on', () => {
    let calls = 0;
    const busyTwice = () => {
      calls++;
      if (calls <= 2) throw new Error('busy', { cause: Object.assign(new Error('EBUSY'), { code: 'EBUSY' }) });
      return 'gone';
    };
    expect(removeProbe('x', busyTwice)).toBe('gone');
    expect(calls).toBe(3);
    expect(() => removeProbe('x', () => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    })).toThrow('EPERM');
  });

  it('F-23: a prior resume\'s file written in the same millisecond as its finished journal still counts as its own', () => {
    const out = join(tmp('z0-guard-ms-'), 'run');
    mkdirSync(out);
    const opts = { outDir: out, backupDir: tmp('z0-guard-ms-backup-') };
    writeJournal(backupPathOf(opts, 1), { phase: 'resumed', out: norm(out), step: 3, keptSha: 'x' });
    const at = Date.parse(readJournal(backupPathOf(opts, 1)).at);
    const own = ownMatcher(priorArtefacts(opts, [{ resume: 1, step: 3 }]));
    expect(own('warmup.resume-1/claude/x.json', at + 0.5)).toBe(true);
    expect(own('warmup.resume-1/claude/x.json', at + 2)).toBe(false);
  });

  it('F-24: finds a writer whose --flag=\'path\' value sits in single quotes inside a shell string', () => {
    const wants = ['c:/z0/run'];
    const hit = (commandLine: string) => writerWords([{ exe: 'C:/bin/bash.exe', commandLine }], wants).length;
    expect(hit('bash -c "node w.mjs --out=\'C:/z0/run\'"')).toBe(1);
    expect(hit('bash -c "node w.mjs --out=\'C:/z0/run2\'"')).toBe(0);
  });

});

describe('round-6 fixes (F-26 to F-30)', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('F-26: a project file the checkpoint holds stays for the home rollback, even when it was born after the cut-off cell started', async () => {
    const out = tmp('z0-guard-r6-');
    const dirs = runDirs(out, 'seqH', 'O1', 6);
    const run = { runName: 'seqH', arm: 'O1', seed: 6, dirs, rawDir: join(out, 'raw', 'seqH', 'O1', 'seed6') };
    const projects = join(dirs.root, 'claude-config', 'projects', 'C--w');
    mkdirSync(projects, { recursive: true });
    await wait(30);
    const preAt = Date.now();
    await wait(30);
    writeFileSync(join(projects, 's1.jsonl'), '{}\n');
    const seam = join(out, 'checkpoints');
    checkpointRun({ checkpointSeam: seam, records: { length: 12 } }, run, 11);
    const ckpt = findCheckpoint(seam, run, 11, null)!;
    const cut = (checkpoint: unknown) => ({ step: { taskId: 't9', position: 3 }, keptAttempts: new Set(), checkpoint });
    expect(transcriptMoves({ outDir: out }, run, cut(ckpt), [], [], preAt)).toEqual([]);
    expect(transcriptMoves({ outDir: out }, run, cut(null), [], [], preAt)).toHaveLength(1);
    expect(homePlan(dirs.root, ckpt, { boundary: preAt, keptAttempts: false })).toEqual({ moves: [], restores: [] });
    expect(codeOf(() => transcriptMoves({ outDir: out }, run, cut(ckpt), [], [{ taskId: 't9', sessionId: 's1' }], preAt))).toBe('session-shared');
  });

  it('F-27: a cut-off cell whose usage-limit retry restore ran refuses, since the ledger does not keep whether that restore ended without an error', () => {
    const at = '2026-12-02T10:00:00.000Z';
    const go = (rows: object[]) => codeOf(() => checkPre(9, null, '', {}, rows, { arm: 'O1' }, []));
    expect(go([{ order: 9, when: 'retry-restore', verified: true, at }])).toBe('retry-restore-unknown');
    expect(go([{ order: 9, when: 'retry-restore', verified: false, at }])).toBe('retry-restore-failed');
    expect(go([{ order: 8, when: 'retry-restore', verified: true, at }])).toBeNull();
  });

  it('a cut-off cell whose follow-up turn\'s usage-limit restore failed refuses, and one whose restore passed from a restorable follow-up snapshot does not', () => {
    const at = '2026-12-05T10:00:00.000Z';
    const go = (rows: object[]) => codeOf(() => checkPre(9, null, '', {}, rows, { arm: 'O1' }, []));
    const snap = { order: 9, when: 'pre-resume', restorable: true, at };
    const ok = { order: 9, when: 'resume-restore', verified: true, at };
    expect(go([snap, { order: 9, when: 'resume-restore', verified: false, at }])).toBe('resume-restore-failed');
    expect(go([snap, ok, { order: 9, when: 'resume-restore', at }])).toBe('resume-restore-failed');
    expect(go([snap, ok])).toBeNull();
    expect(go([snap, ok, ok])).toBeNull();
    expect(go([{ order: 8, when: 'resume-restore', verified: false, at }])).toBeNull();
  });

  it('a cut-off cell whose follow-up restore ran with no restorable follow-up snapshot at its order refuses', () => {
    const at = '2026-12-05T10:00:00.000Z';
    const go = (rows: object[]) => codeOf(() => checkPre(9, null, '', {}, rows, { arm: 'O1' }, []));
    const ok = { order: 9, when: 'resume-restore', verified: true, at };
    expect(go([ok])).toBe('pre-resume-unrestorable');
    expect(go([{ order: 9, when: 'pre-resume', restorable: false, at }, ok])).toBe('pre-resume-unrestorable');
    expect(go([{ order: 9, when: 'pre-resume', at }, ok])).toBe('pre-resume-unrestorable');
    expect(go([{ order: 9, when: 'pre-resume', restorable: 'true', at }, ok])).toBe('pre-resume-unrestorable');
    expect(go([{ order: 8, when: 'pre-resume', restorable: true, at }, ok])).toBe('pre-resume-unrestorable');
    expect(go([{ order: 9, when: 'pre-session', restorable: true, at }, ok])).toBe('pre-resume-unrestorable');
    expect(go([{ order: 9, when: 'pre-resume', restorable: false, at }])).toBeNull();
  });

  it('F-28: a teach whose record names its follow-up session refuses when its follow-up result holds no whole result', () => {
    const out = tmp('z0-guard-taught6-');
    const run = { dirs: runDirs(out, 'seqT', 'S1', 1), rawDir: join(out, 'raw', 'seqT', 'S1', 'seed1') };
    mkdirSync(run.rawDir, { recursive: true });
    writeFileSync(join(run.rawDir, 'attempts.jsonl'), '');
    writeFileSync(join(run.rawDir, 'n3.resume.json'), '{"type":"result","result":"par');
    const look = { lessons: new Map([['L1', { lesson: 'L1' }]]) };
    const kept = (r: object) => [{ order: 3, step: { role: { kind: 'teach', lessonId: 'L1' } }, record: { taskId: 'n3', surfaceRestored: true, ...r } }];
    expect(codeOf(() => taughtOf(look, run, kept({ resumeSessionId: 'abc' }), []))).toBe('taught-evidence');
    expect(taughtOf(look, run, kept({ resumeSessionId: null }), [])).toEqual([]);
  });

  it('F-29: the checkpoint bound is the last ledger line between the last kept cell and the cut-off cell, and refuses with none and no pre-session line', () => {
    const rows = [{ order: 8, at: '2026-12-02T10:00:00.000Z' }, { order: 9, when: 'pre-session', at: '2026-12-02T10:05:00.000Z' }, { order: 9, when: 'end', at: '2026-12-02T10:09:00.000Z' }];
    const gap = [{ order: 5, at: '2026-12-02T09:00:00.000Z' }, { order: 8, at: '2026-12-02T10:00:00.000Z' }];
    const pre = { at: '2026-12-02T10:12:00.000Z' };
    expect(checkpointBound(rows, null, 6, 10)).toBe(Date.parse('2026-12-02T10:09:00.000Z'));
    expect(checkpointBound(rows, pre, 6, 10)).toBe(Date.parse('2026-12-02T10:09:00.000Z'));
    expect(checkpointBound(gap, null, 6, 10)).toBe(Date.parse('2026-12-02T10:00:00.000Z'));
    expect(checkpointBound(rows, null, 9, 10)).toBeNull();
    expect(checkpointBound(rows, pre, 9, 10)).toBe(Date.parse(pre.at));
    expect(checkpointBound([], pre, 6, 10)).toBe(Date.parse(pre.at));
    expect(codeOf(() => checkpointBound([gap[0]], null, 6, 10))).toBe('checkpoint-unbounded');
  });

  it('F-30: the run folders the homes check makes for unstarted runs are the resume\'s own, so a redo after a stop inside that check does not refuse on them', () => {
    const out = tmp('z0-guard-own6-');
    const cutRoot = runDirs(out, 'seqC', 'O1', 6).root;
    const p = { look: { resumeNo: 2 }, moves: { lines: [], restores: [], fresh: false }, cutRun: { dirs: { root: cutRoot } }, venvEnds: [], unstarted: [{ seq: 'seqU', arm: 'S1', seed: 7 }] };
    const own = ownMatcher(ownOfResume(out, p));
    const rel = (abs: string) => abs.slice(out.length + 1).split('\\').join('/');
    expect(own(`${rel(runDirs(out, 'seqU', 'S1', 7).root)}/claude-config/settings.json`)).toBe(true);
    expect(own(`${rel(runDirs(out, 'seqU', 'S1', 8).root)}/claude-config/settings.json`)).toBe(false);
  });
});

describe('round-7 fixes (Astra review 5)', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const PINS = { effort: 'medium', modelOpus: 'claude-opus-5-5', modelSonnet: 'claude-sonnet-5-5' };
  const post = (model: string, effort: string, url = '/v1/messages') => line({ method: 'POST', url, status: 200, body: JSON.stringify({ model, output_config: { effort } }) });
  const ON = post('claude-sonnet-5-5', 'medium');
  function cutRaw() {
    const dir = tmp('z0-guard-pins-');
    const rows: Record<string, unknown>[] = [{ taskId: 't1', kind: 'session', attempt: 1, sessionId: 's1', logFile: join('C:/elsewhere', 't1.session1.requests.jsonl') }];
    for (const k of [1, 2]) rows.push({ taskId: 't1', kind: 'resume', attempt: k, sessionId: 's1', logFile: join('C:/elsewhere', `t1.resume${k}.requests.jsonl`) });
    for (const name of ['t1.session1.requests.jsonl', 't1.resume1.requests.jsonl', 't1.resume2.requests.jsonl']) writeFileSync(join(dir, name), ON);
    return { dir, rows };
  }
  const go = (c: ReturnType<typeof cutRaw>, pins: object | null = PINS, arm = 'S5') => codeOf(() => checkCutoffPins(pins, c.dir, { arm, taskId: 't1' }, c.rows));

  it('passes a cut-off cell whose every attempt log is on its arm\'s pins', () => {
    const c = cutRaw();
    expect(go(c)).toBeNull();
    expect(go(c, PINS, 'S1')).toBeNull();
    writeFileSync(join(c.dir, 't1.resume2.requests.jsonl'), `${ON}${line({ method: 'POST', url: '/v1/messages/count_tokens', status: 200, body: JSON.stringify({ model: 'claude-sonnet-5-5' }) })}${ON}`);
    expect(go(c)).toBeNull();
  });

  it('refuses an attempt log off the arm\'s model or effort, a missing log, a row naming no log and a log with no /v1/messages POST', () => {
    const c = cutRaw();
    expect(go(c, PINS, 'O1')).toBe('cutoff-off-pin');
    const resume2 = join(c.dir, 't1.resume2.requests.jsonl');
    writeFileSync(resume2, post('claude-opus-5-5', 'medium'));
    expect(go(c)).toBe('cutoff-off-pin');
    writeFileSync(resume2, `${ON}${post('claude-sonnet-5-5', 'high')}`);
    expect(go(c)).toBe('cutoff-off-pin');
    writeFileSync(resume2, line({ method: 'POST', url: '/v1/messages/count_tokens', status: 200, body: JSON.stringify({ model: 'claude-sonnet-5-5' }) }));
    expect(go(c)).toBe('cutoff-off-pin');
    writeFileSync(resume2, '');
    expect(go(c)).toBe('cutoff-off-pin');
    writeFileSync(resume2, ON);
    expect(go(c)).toBeNull();
    rmSync(join(c.dir, 't1.resume1.requests.jsonl'));
    expect(go(c)).toBe('cutoff-off-pin');
    writeFileSync(join(c.dir, 't1.resume1.requests.jsonl'), ON);
    expect(go({ ...c, rows: [...c.rows, { taskId: 't1', kind: 'resume', attempt: 3, sessionId: 's1' }] })).toBe('cutoff-off-pin');
    expect(go({ ...c, rows: [...c.rows, { taskId: 't1', kind: 'resume', attempt: 3, sessionId: 's1', logFile: '' }] })).toBe('cutoff-off-pin');
  });

  it('reads a stray log of the cut-off task that no attempt row names, and skips another task\'s logs and rows', () => {
    const c = cutRaw();
    const off = post('claude-opus-5-5', 'medium');
    writeFileSync(join(c.dir, 't1.resume3.requests.jsonl'), off);
    expect(go(c)).toBe('cutoff-off-pin');
    rmSync(join(c.dir, 't1.resume3.requests.jsonl'));
    writeFileSync(join(c.dir, 't1.session2.requests.jsonl'), '');
    expect(go(c)).toBe('cutoff-off-pin');
    rmSync(join(c.dir, 't1.session2.requests.jsonl'));
    for (const name of ['n2.resume1.requests.jsonl', 't10.session1.requests.jsonl', 'x.t1.resume1.requests.jsonl', 't1.resume1.requests.jsonl.bak', 't1.resume.requests.jsonl']) writeFileSync(join(c.dir, name), off);
    expect(go(c)).toBeNull();
    expect(go({ ...c, rows: [...c.rows, { taskId: 'n2', kind: 'session', attempt: 1, sessionId: 's2', logFile: 'n2.session9.requests.jsonl' }] })).toBeNull();
  });

  it('refuses when the arm\'s pin is not known, and reads no log for a Codex arm', () => {
    const c = cutRaw();
    expect(go(c, null)).toBe('cutoff-pins-unknown');
    expect(go(c, { effort: 'medium', modelOpus: 'claude-opus-5-5' })).toBe('cutoff-pins-unknown');
    expect(go(c, { ...PINS, modelSonnet: '' })).toBe('cutoff-pins-unknown');
    expect(go(c, { ...PINS, modelSonnet: 5 })).toBe('cutoff-pins-unknown');
    expect(go(c, { effort: 'medium', modelSonnet: 'claude-sonnet-5-5' }, 'O1')).toBe('cutoff-pins-unknown');
    rmSync(join(c.dir, 't1.resume1.requests.jsonl'));
    expect(go(c, null, 'X1')).toBeNull();
  });

  it('a cut-off cell that hit the limit in its follow-up turn refuses an instruction file born above its work folder at or after the boundary, and passes with none', async () => {
    const out = tmp('z0-guard-anc7-');
    const dirs = runDirs(out, 'seqA', 'S5', 1);
    mkdirSync(dirs.work, { recursive: true });
    const rawDir = join(out, 'raw', 'seqA', 'S5', 'seed1');
    mkdirSync(rawDir, { recursive: true });
    const cut = { keptAttempts: new Set(), pre: null, step: { taskId: 't1' }, followUp: true };
    const cutRun = { dirs, rawDir };
    expect(ancestorMoves({ outDir: out }, cut, cutRun, Date.now())).toEqual([]);
    writeFileSync(join(dirname(dirs.work), 'AGENTS.md'), 'before\n');
    await wait(30);
    const boundary = Date.now();
    await wait(30);
    expect(ancestorMoves({ outDir: out }, cut, cutRun, boundary)).toEqual([]);
    const late = join(dirname(dirs.work), 'CLAUDE.md');
    writeFileSync(late, 'after\n');
    expect(codeOf(() => ancestorMoves({ outDir: out }, cut, cutRun, boundary))).toBe('ancestor-follow-up');
    expect(ancestorMoves({ outDir: out }, { ...cut, followUp: false }, cutRun, boundary).map((m) => m.from)).toEqual([late]);
    rmSync(late);
    const higher = join(dirname(dirname(dirs.work)), 'CLAUDE.md');
    writeFileSync(higher, 'after\n');
    expect(codeOf(() => ancestorMoves({ outDir: out }, cut, cutRun, boundary))).toBe('ancestor-follow-up');
  });

  it('puts scratch back as the checkpoint holds it: a file the checkpoint lacks moves aside, and one it holds that is gone or changed comes back', async () => {
    const out = tmp('z0-guard-scratch-');
    const dirs = runDirs(out, 'seqS', 'S5', 2);
    const run = { runName: 'seqS', arm: 'S5', seed: 2, dirs };
    const scratch = join(dirs.root, 'scratch');
    mkdirSync(scratch, { recursive: true });
    mkdirSync(join(dirs.root, 'claude-config'), { recursive: true });
    writeFileSync(join(dirs.root, 'claude-config', 'settings.json'), '{}\n');
    writeFileSync(join(scratch, 'z0-commands.json'), '["ls"]\n');
    writeFileSync(join(scratch, 'z0-resume-commands.json'), '["cat a"]\n');
    writeFileSync(join(scratch, 'keep.txt'), 'kept\n');
    const seam = join(out, 'checkpoints');
    checkpointRun({ checkpointSeam: seam, records: { length: 5 } }, run, 4);
    const ckpt = findCheckpoint(seam, run, 4, null)!;
    const files = () => Object.fromEntries(readdirSync(scratch).sort().map((n) => [n, readFileSync(join(scratch, n), 'utf8')]));
    const before = files();
    expect(inHomeZone('scratch/z0-commands.json')).toBe(true);
    expect(homePlan(dirs.root, ckpt, { boundary: Date.now(), keptAttempts: false })).toEqual({ moves: [], restores: [] });
    await wait(20);
    writeFileSync(join(scratch, 'z0-commands.json'), '["git stash"]\n');
    rmSync(join(scratch, 'z0-resume-commands.json'));
    writeFileSync(join(scratch, 'new.json'), '[]\n');
    const plan = homePlan(dirs.root, ckpt, { boundary: Date.now(), keptAttempts: false });
    expect(plan.moves.map((m) => m.to).sort()).toEqual(['scratch/new.json', 'scratch/z0-commands.json']);
    expect(plan.restores.map((r) => r.copyOf).sort()).toEqual(['scratch/z0-commands.json', 'scratch/z0-resume-commands.json']);
    const aside = join(out, 'aside');
    for (const m of plan.moves) {
      mkdirSync(join(aside, m.to, '..'), { recursive: true });
      renameSync(m.from, join(aside, m.to));
    }
    applyHomeRestores(plan.restores);
    expect(files()).toEqual(before);
    rmSync(scratch, { recursive: true });
    const gone = homePlan(dirs.root, ckpt, { boundary: Date.now(), keptAttempts: false });
    expect(gone.restores.map((r) => r.copyOf).sort()).toEqual(['scratch/keep.txt', 'scratch/z0-commands.json', 'scratch/z0-resume-commands.json']);
    applyHomeRestores(gone.restores);
    expect(files()).toEqual(before);
  });
});
