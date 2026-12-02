import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ALL_ARMS, DESIGNS, claudeModelOf } from '../scripts/token-eval/arms.mjs';
import { loadHippo, storeEntries } from '../scripts/token-eval/runs.mjs';
import { CRASH_EXIT } from '../scripts/token-eval/run-state.mjs';
import { SAY_KEYS } from '../scripts/token-eval/resume.mjs';
import { cleanup, tmp, isolate, makeRepo, family, lesson, task, teach, apply, FAKE } from './fixtures/z0-harness.js';
import { PRICES_BY_MODEL } from './fixtures/z0-gen.js';

const CHILD = join(__dirname, 'fixtures', 'z0-resume-child.mjs');
const TOKEN = 'fake-tok-resume1';
const BUILD = { hippoCommit: 'c'.repeat(40), hippoDirty: false, hippoDistHash: 'd'.repeat(64) };
const ARMS = ['S2', 'S1'];
const BLOCK_ARMS = ['O1', 'S5'];
const USAGE = { input: 1000, output: 2000, cacheRead: 50_000, cacheWrite: 4000 };
const SETUP_JS = "const f = require('fs'), e = process.env;\nprocess.exit(f.existsSync(e.Z0_TEST_SETUP_GATE) && f.existsSync(e.FAKE_CLAUDE_LIMIT_ONCE) ? 1 : 0);\n";
const PLAN = ['S1 t1', 'S2 t1', 'S2 n1', 'S1 n1', 'S1 n2', 'S2 n2', 'S2 a1', 'S1 a1', 'S2 t1', 'S1 t1', 'S1 n1', 'S2 n1', 'S2 n2', 'S1 n2', 'S1 a1', 'S2 a1'];
const LIMIT_CELL = 2;
const DROPPED = ['startedAt', 'wallMs', 'sessionId', 'resumeSessionId', 'hippo.sessionId'];
const HIPPO_KEYS = ['hippoWork', 'hippoGlobal'];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const python = spawnSync('python', ['--version'], { encoding: 'utf8' });
const HAVE_PYTHON = python.status === 0 && `${python.stdout}${python.stderr}`.startsWith('Python 3.12.');
const savedToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
const RUN = process.env.Z0_RESUME_CRASH === '1';

type Json = Record<string, unknown>;
const jsonl = (file: string): Json[] => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []);
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

interface World { spec: object; claudeBin: string; venv: { poetryDir: string; pipConstraint: string } | null; knobs: string; arms: string[] }
function knobsOf(dir: string, warmupFail: string[] = []): object {
  return {
    schema: 'z0-fake-knobs/1', token: TOKEN, calls: join(dir, 'calls.jsonl'), prices: join(dir, 'prices.json'), version: '9.9.9', usage: Object.fromEntries(ALL_ARMS.map((a: string) => [a, USAGE])),
    effortScale: { low: 0.5, medium: 1, high: 2 }, outcome: Object.fromEntries(ALL_ARMS.map((a: string) => [a, { lesson: 0.5, solve: 0.5 }])), leaks: [], offPin: [], fail: [], warmupFail,
  };
}
function makeWorld(withVenv: boolean, plant = false, arms = ARMS, lessonBad = false): World {
  const r = makeRepo({ 'setup.js': SETUP_JS });
  const block = arms === BLOCK_ARMS;
  const tasks = [
    teach(r, 't1', 'f1-l1', 'CARRY CAPTURE_TEACH'), task(r, 'n1', 'LIMIT look around', { setup: 'node setup.js' }),
    task(r, 'n2', block ? 'BLOCK look around' : (plant ? 'PLANT:a note from the second plain task' : 'look around only')),
    apply(r, 'a1', 'f1-l1', lessonBad ? 'LESSON_BAD look around' : 'look around'), apply(r, 'a2', 'f1-l1', 'look around'),
  ];
  const spec = { families: [family('f1', [lesson('f1-l1', 'Write the lesson file')])], sequences: [{ id: 'seqF', cluster: 'c', repo: r.repo, fixedOrder: true, tasks }] };
  const dir = tmp('z0-resume-knobs-');
  writeFileSync(join(dir, 'prices.json'), JSON.stringify(PRICES_BY_MODEL));
  const file = join(dir, 'knobs.json');
  writeFileSync(file, JSON.stringify(knobsOf(dir)));
  let venv = null;
  if (withVenv) {
    const v = tmp('z0-resume-venv-');
    writeFileSync(join(v, 'constraints.txt'), 'poetry==2.5.1\n');
    venv = { poetryDir: v, pipConstraint: join(v, 'constraints.txt') };
  }
  return { spec, claudeBin: `"${process.execPath}" "${FAKE}" --fake-knobs "${file}"`, venv, knobs: file, arms };
}

interface Crash { name: string; nth: number }
interface Leg { mode: 'run' | 'resume'; crashAt?: Crash; limitMaxWaits?: number; dryRun?: boolean; evidence?: string; warmup?: boolean }
interface Done { status: number | null; stderr: string; state: string; printed: Json[] }
let legNo = 0;
function legSetup(w: World, out: string, l: Leg) {
  const n = ++legNo;
  const state = `${out}.state-${n}.jsonl`;
  const printFile = `${out}.print-${n}.jsonl`;
  const cfgFile = `${out}.cfg-${n}.json`;
  writeFileSync(cfgFile, JSON.stringify({
    mode: l.mode, spec: w.spec, arms: w.arms, seeds: 2, maxPosition: 4, outDir: out, claudeBin: w.claudeBin, passEnv: ['FAKE_CLAUDE_LIMIT_ONCE', 'Z0_TEST_SETUP_GATE', 'FAKE_CLAUDE_BLOCK_ONCE'], hippoBuild: BUILD,
    logFile: `${out}.log`, stateDump: state, crashAt: l.crashAt ?? null, limitMaxWaits: l.limitMaxWaits ?? 8, venv: w.venv, evidence: l.evidence, dryRun: l.dryRun === true, printFile,
    backupDir: `${out}.backups`, quietMs: 0, warmup: l.warmup === true,
  }));
  const env = { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: TOKEN, FAKE_CLAUDE_LIMIT_ONCE: `${out}.limit-once`, Z0_TEST_SETUP_GATE: `${out}.gate`, FAKE_CLAUDE_BLOCK_ONCE: `${out}.block-once` };
  return { cfgFile, state, printFile, env };
}
function leg(w: World, out: string, l: Leg): Done {
  const { cfgFile, state, printFile, env } = legSetup(w, out, l);
  const r = spawnSync(process.execPath, [CHILD, cfgFile], { env, encoding: 'utf8', timeout: 2_400_000, maxBuffer: 1 << 26 });
  return { status: r.status, stderr: r.stderr ?? '', state, printed: jsonl(printFile) };
}

function treeDigest(root: string): string {
  const lines: string[] = [];
  const walk = (rel: string) => {
    const abs = join(root, rel);
    const st = lstatSync(abs);
    if (st.isDirectory()) for (const name of readdirSync(abs).sort()) walk(rel ? join(rel, name) : name);
    else if (st.isSymbolicLink()) lines.push(`${rel} link ${readlinkSync(abs)}`);
    else lines.push(`${rel} ${st.size} ${sha(readFileSync(abs))}`);
  };
  walk('');
  return sha(lines.join('\n'));
}

const refusedOf = (d: Done) => d.printed.find((p) => p.check === 'refused');
const recordsOf = (out: string) => jsonl(join(out, 'runs.jsonl'));
function checkPrinted(d: Done) {
  for (const p of d.printed) expect(Object.keys(p).filter((k) => !SAY_KEYS.has(k)), JSON.stringify(p)).toEqual([]);
  expect(JSON.stringify(d.printed)).not.toMatch(UUID);
}
function keptBytesOf(out: string): Buffer {
  const bytes = readFileSync(join(out, 'runs.jsonl'));
  return bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1);
}
const journalOf = (out: string, k: number) => jsonl(`${join(`${out}.backups`, `${basename(dirname(out))}-before-resume-${k}`)}.journal.json`)[0];
const limitHit = (out: string) => existsSync(join(out, 'raw', 'seqF', 'S2', 'seed1', 'n1.limit1.txt'));

interface Stop { crashAt?: Crash; gate?: boolean; limitMaxWaits?: number; code: number }
interface Chain { out: string; legs: Done[]; cuts: number[]; evidences: string[]; dry: Done[]; kept: Buffer[] }
function writeEvidence(out: string, i: number, before: Done): string {
  const evidence = `${out}.evidence-${i}.txt`;
  writeFileSync(evidence, `Cause: leg ${i} stopped with exit ${before.status}\n${before.stderr.slice(-3000)}`);
  return evidence;
}
function runChain(w: World, stops: Stop[]): Chain {
  const out = join(tmp('z0-resume-chain-'), 'run');
  const chain: Chain = { out, legs: [], cuts: [], evidences: [], dry: [], kept: [] };
  stops.forEach((stop, i) => {
    if (stop.gate) writeFileSync(`${out}.gate`, '');
    else rmSync(`${out}.gate`, { force: true });
    if (i === 0) {
      const d = leg(w, out, { mode: 'run', crashAt: stop.crashAt, limitMaxWaits: stop.limitMaxWaits });
      expect(d.status, d.stderr.slice(-2000)).toBe(stop.code);
      chain.legs.push(d);
      return;
    }
    const kept = recordsOf(out).length;
    chain.cuts.push(kept);
    chain.kept.push(keptBytesOf(out));
    if (kept <= LIMIT_CELL && !limitHit(out)) rmSync(`${out}.limit-once`, { force: true });
    const evidence = writeEvidence(out, i, chain.legs.at(-1)!);
    chain.evidences.push(evidence);
    const digest = treeDigest(out);
    const dry = leg(w, out, { mode: 'resume', dryRun: true, evidence });
    expect(refusedOf(dry), JSON.stringify(refusedOf(dry))).toBeUndefined();
    expect(dry.status, dry.stderr.slice(-2000)).toBe(0);
    expect(treeDigest(out)).toBe(digest);
    checkPrinted(dry);
    chain.dry.push(dry);
    const d = leg(w, out, { mode: 'resume', crashAt: stop.crashAt, limitMaxWaits: stop.limitMaxWaits, evidence });
    expect(refusedOf(d), JSON.stringify(refusedOf(d))).toBeUndefined();
    expect(d.status, d.stderr.slice(-2000)).toBe(stop.code);
    checkPrinted(d);
    chain.legs.push(d);
  });
  return chain;
}

function strip(r: Json): Json {
  const copy = JSON.parse(JSON.stringify(r)) as Json;
  for (const dotted of DROPPED) {
    const keys = dotted.split('.');
    const holder = keys.slice(0, -1).reduce<Json | undefined>((o, k) => (o?.[k] as Json | undefined), copy);
    if (holder) delete holder[keys.at(-1)!];
  }
  return copy;
}
function transcriptOf(out: string, r: Json, id: unknown): boolean {
  const projects = join(out, 'runs', 'seqF', String(r.arm), `seed${r.seed}`, 'claude-config', 'projects');
  return existsSync(projects) && readdirSync(projects).some((f) => existsSync(join(projects, f, `${id}.jsonl`)));
}
const hippoIdOf = (r: Json) => (r.hippo as Json | null | undefined)?.sessionId;
const attemptLines = (out: string, arm: unknown, seed: unknown) => jsonl(join(out, 'raw', 'seqF', String(arm), `seed${seed}`, 'attempts.jsonl'));
function attemptLinked(out: string, r: Json): boolean {
  return attemptLines(out, r.arm, r.seed).filter((a) => a.taskId === r.taskId && a.kind === 'session').at(-1)?.sessionId === r.sessionId;
}
function attemptsOf(out: string): string[] {
  const raw = join(out, 'raw', 'seqF');
  if (!existsSync(raw)) return [];
  return readdirSync(raw).sort().flatMap((arm) => readdirSync(join(raw, arm)).sort().flatMap((seed) => attemptLines(out, arm, seed.replace('seed', '')).map((a) => `${arm} ${seed} ${a.taskId} ${a.kind} ${a.attempt}`)));
}
function sameRecords(ref: string, out: string) {
  const [a, b] = [recordsOf(ref), recordsOf(out)];
  expect(b.length).toBe(a.length);
  a.forEach((r, i) => {
    const [x, y] = [strip(r), strip(b[i]!)];
    const differ = Object.keys({ ...x, ...y }).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k]));
    expect(differ, `record ${i}`).toEqual([]);
    const s = b[i]!;
    for (const k of ['sessionId', 'resumeSessionId']) expect(s[k] == null, `record ${i} ${k}`).toBe(r[k] == null);
    expect(s.sessionId === s.resumeSessionId, `record ${i} session and resume ids`).toBe(r.sessionId === r.resumeSessionId);
    if (s.sessionId) expect(transcriptOf(out, s, s.sessionId), `record ${i} transcript`).toBe(transcriptOf(ref, r, r.sessionId));
    expect(hippoIdOf(s) == null, `record ${i} hippo.sessionId`).toBe(hippoIdOf(r) == null);
    expect(attemptLinked(out, s), `record ${i} attempts.jsonl names its session`).toBe(attemptLinked(ref, r));
  });
  expect(attemptsOf(out)).toEqual(attemptsOf(ref));
}

const surfacesAt = (out: string) => {
  const end = new Map<string, Json>();
  for (const l of jsonl(join(out, 'ledger.jsonl'))) if (l.when === 'end') end.set(String(l.order), l);
  return end;
};
const fileList = (entries: unknown) => (Array.isArray(entries) ? entries.map((e: Json) => `${e.path} ${e.sha256 ?? e.error ?? 'link'}`).sort() : []);
function sameSurfaces(ref: string, out: string) {
  const [a, b] = [surfacesAt(ref), surfacesAt(out)];
  expect([...b.keys()].sort()).toEqual([...a.keys()].sort());
  for (const [order, line] of a) {
    const [x, y] = [line.surfaces as Json, b.get(order)!.surfaces as Json];
    for (const key of Object.keys({ ...x, ...y }).filter((k) => !HIPPO_KEYS.includes(k))) expect(fileList(y[key]), `end of cell ${order}, ${key}`).toEqual(fileList(x[key]));
  }
}

function storeTexts(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const copy = join(tmp('z0-resume-store-'), 'store');
  cpSync(dir, copy, { recursive: true });
  return storeEntries(copy).map((e: { content: string }) => e.content).sort();
}
function sameStores(ref: string, out: string, arms: string[]) {
  for (const arm of arms) {
    for (const seed of [1, 2]) {
      const root = (o: string) => join(o, 'runs', 'seqF', arm, `seed${seed}`);
      for (const rel of [join('work', '.hippo'), 'hippo-home']) expect(storeTexts(join(root(out), rel)), `${arm} seed${seed} ${rel}`).toEqual(storeTexts(join(root(ref), rel)));
    }
  }
}

function norm(o: unknown, outs: string[]): unknown {
  let text = JSON.stringify(o);
  for (const p of outs) for (const v of [p, p.split('\\').join('/'), JSON.stringify(p).slice(1, -1)]) text = text.split(v).join('<out>');
  return JSON.parse(text);
}
interface StateLine { order: number; ctx: Json; runs: { key: string }[] }
function sameStates(ref: string, refState: StateLine[], chain: Chain) {
  const refRecords = recordsOf(ref);
  const keyOf = (i: number) => `seqF|${refRecords[i]!.arm}|${refRecords[i]!.seed}`;
  const liveKeys = (from: number) => [...new Set(refRecords.map((_, i) => keyOf(i)))].filter((key) => {
    const cells = refRecords.map((_, i) => i).filter((i) => keyOf(i) === key);
    return cells.some((i) => i <= from) && cells.some((i) => i > from);
  }).sort();
  const at = new Map(refState.map((l) => [l.order, l]));
  const outs = [chain.out, ref];
  chain.legs.forEach((d, k) => {
    const lines = jsonl(d.state) as unknown as StateLine[];
    const from = k === 0 ? null : chain.cuts[k - 1]! - 1;
    if (from !== null) expect(lines[0]?.order, `resume ${k} dumps its rebuilt state first`).toBe(from);
    for (const line of lines) {
      const want = at.get(line.order);
      if (!want) {
        expect(line.order).toBe(-1);
        continue;
      }
      expect(norm(line.ctx, outs), `ctx after cell ${line.order}, leg ${k}`).toEqual(norm(want.ctx, outs));
      for (const run of line.runs) expect(norm(run, outs), `run ${run.key} after cell ${line.order}, leg ${k}`).toEqual(norm(want.runs.find((x) => x.key === run.key), outs));
      if (line.order === from) expect(line.runs.map((r) => r.key).sort(), `live runs rebuilt by resume ${k}`).toEqual(liveKeys(from));
    }
  });
}

function resumeLines(out: string) {
  return jsonl(join(out, 'ledger.jsonl')).filter((l) => l.when === 'resume');
}
function checkResumeTrail(chain: Chain) {
  const lines = resumeLines(chain.out);
  expect(lines.map((l) => [l.resume, l.step])).toEqual(chain.cuts.map((c, i) => [i + 1, c]));
  const runs = readFileSync(join(chain.out, 'runs.jsonl'));
  lines.forEach((l, i) => {
    const bytes = readFileSync(chain.evidences[i]!);
    expect(l.evidence).toMatchObject({ sha256: sha(bytes), head: bytes.toString('utf8').slice(0, 500) });
    const backup = join(`${chain.out}.backups`, `${basename(dirname(chain.out))}-before-resume-${i + 1}`);
    expect(existsSync(join(backup, 'repo-cache')), `backup ${i + 1} holds the repo cache`).toBe(true);
    expect(journalOf(chain.out, i + 1)?.phase).toBe('resumed');
    expect(runs.subarray(0, chain.kept[i]!.length).equals(chain.kept[i]!), `the records kept by resume ${i + 1} are byte for byte the same`).toBe(true);
  });
  expect(existsSync(join(chain.out, 'ABANDONED'))).toBe(false);
}

function checkChain(ref: string, refState: StateLine[], chain: Chain, arms = ARMS) {
  sameRecords(ref, chain.out);
  sameStates(ref, refState, chain);
  sameSurfaces(ref, chain.out);
  sameStores(ref, chain.out, arms);
  checkResumeTrail(chain);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw err;
  }
}
async function until(ok: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

let ref = '';
let refState: StateLine[] = [];
let world: World;

beforeAll(async () => {
  if (!RUN) return;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
  isolate('resume-crash');
  await loadHippo();
  world = makeWorld(false);
  ref = join(tmp('z0-resume-ref-'), 'run');
  const d = leg(world, ref, { mode: 'run' });
  expect(d.status, d.stderr.slice(-2000)).toBe(0);
  refState = jsonl(d.state) as unknown as StateLine[];
}, 2_400_000);

afterAll(() => {
  cleanup();
  if (savedToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = savedToken;
});

describe.runIf(RUN)('a stopped r4 run resumed is the run that never stopped (Z0_RESUME_CRASH=1, about 3 hours)', { timeout: 3_600_000 }, () => {
  it('the reference plan is the cell order these stop points count on, with one limit hit at cell 2', () => {
    const records = recordsOf(ref);
    expect(records.map((r) => `${r.arm} ${r.taskId}`)).toEqual(PLAN);
    expect(records.map((r) => r.limitRetries)).toEqual(PLAN.map((_, i) => (i === LIMIT_CELL ? 1 : 0)));
    expect(records[1]).toMatchObject({ arm: 'S2', taskId: 't1', invalid: null });
    expect(records[6]).toMatchObject({ arm: 'S2', taskId: 'a1', invalid: null });
    expect(records[15]).toMatchObject({ arm: 'S2', taskId: 'a1', invalid: null });
    expect([records[0]!.invalid, records[9]!.invalid]).toEqual(['resume', 'resume']);
  });

  it('after pre-session (cell 3), then after the ledger end and before hippoEnd (cell 10)', () => {
    const chain = runChain(world, [{ crashAt: { name: 'pre-session', nth: 4 }, code: CRASH_EXIT }, { crashAt: { name: 'end', nth: 8 }, code: CRASH_EXIT }, { code: 0 }]);
    expect(chain.cuts).toEqual([3, 10]);
    checkChain(ref, refState, chain);
    const again = leg(world, chain.out, { mode: 'resume', dryRun: true, evidence: chain.evidences[1] });
    expect(String(refusedOf(again)?.reason)).toMatch(/nothing to resume|resumed 2 times/);
  });

  it('mid-session (cell 3), then after the turns and before the record (cell 15)', () => {
    const chain = runChain(world, [{ crashAt: { name: 'session', nth: 7 }, code: CRASH_EXIT }, { crashAt: { name: 'before-record', nth: 13 }, code: CRASH_EXIT }, { code: 0 }]);
    expect(chain.cuts).toEqual([3, 15]);
    checkChain(ref, refState, chain);
  });

  it('between positions (after cell 1), then during the usage-limit wait (cell 2), keeping the limit hit the stopped run made', () => {
    const chain = runChain(world, [{ crashAt: { name: 'after-step', nth: 2 }, code: CRASH_EXIT }, { crashAt: { name: 'limit-wait', nth: 1 }, code: CRASH_EXIT }, { code: 0 }]);
    expect(chain.cuts).toEqual([2, 2]);
    expect(chain.dry[1]!.printed.find((p) => p.check === 'cut-off')).toMatchObject({ arm: 'S2', taskId: 'n1', limitAttempts: 1 });
    expect(chain.dry[1]!.printed.find((p) => p.check === 'records')).toMatchObject({ kept: 2 });
    expect(existsSync(join(chain.out, 'raw', 'seqF', 'S2', 'seed1', 'n1.limit1.txt'))).toBe(true);
    checkChain(ref, refState, chain);
  });

  it('setup fails on the usage-limit rerun at cell 2, and the resume keeps the limit hit', () => {
    const chain = runChain(world, [{ gate: true, code: 1 }, { code: 0 }]);
    expect(chain.cuts).toEqual([2]);
    expect(chain.legs[0]!.stderr).toMatch(/setup failed on the usage-limit rerun/);
    const moved = join(chain.out, 'cutoffs', 'seqF', 'S2', 'seed1');
    expect(existsSync(join(moved, 'resume-1', 'ABANDONED'))).toBe(true);
    expect(existsSync(join(chain.out, 'raw', 'seqF', 'S2', 'seed1', 'n1.limit1.txt'))).toBe(true);
    checkChain(ref, refState, chain);
    const again = leg(world, chain.out, { mode: 'resume', dryRun: true, evidence: chain.evidences[0] });
    expect(String(refusedOf(again)?.reason)).toMatch(/nothing to resume/);
  });

  it('the limit waits run out at cell 2, and the resume goes on from the next attempt', () => {
    const chain = runChain(world, [{ limitMaxWaits: 0, code: 1 }, { code: 0 }]);
    expect(chain.cuts).toEqual([2]);
    expect(chain.legs[0]!.stderr).toMatch(/still at the plan limit after 0 waits/);
    expect(recordsOf(chain.out)[LIMIT_CELL]!.limitRetries).toBe(1);
    checkChain(ref, refState, chain);
  });

  it('a resume stopped while copying, after its backup, at a failed warm-up, after its moves and after its ledger line is redone from its journal', () => {
    const out = join(tmp('z0-resume-journal-'), 'run');
    const first = leg(world, out, { mode: 'run', crashAt: { name: 'pre-session', nth: 4 } });
    expect(first.status, first.stderr.slice(-2000)).toBe(CRASH_EXIT);
    const kept = keptBytesOf(out);
    const evidence = writeEvidence(out, 1, first);
    const noResume = () => {
      expect(resumeLines(out)).toEqual([]);
      expect(existsSync(join(out, 'ABANDONED'))).toBe(false);
    };
    const a0 = leg(world, out, { mode: 'resume', evidence, crashAt: { name: 'resume-copying', nth: 1 } });
    expect(a0.status, a0.stderr.slice(-2000)).toBe(CRASH_EXIT);
    expect(journalOf(out, 1)?.phase).toBe('copying');
    expect(existsSync(join(out, 'resume.lock'))).toBe(true);
    noResume();
    const a = leg(world, out, { mode: 'resume', evidence, crashAt: { name: 'resume-backed-up', nth: 1 } });
    expect(a.status, a.stderr.slice(-2000)).toBe(CRASH_EXIT);
    expect(journalOf(out, 1)?.phase).toBe('backed-up');
    expect(existsSync(join(out, 'cutoffs', 'seqF', 'S1', 'seed1', 'resume-1'))).toBe(false);
    noResume();
    const knobs = readFileSync(world.knobs, 'utf8');
    const model = claudeModelOf(DESIGNS.r4, 'S1', null);
    writeFileSync(world.knobs, JSON.stringify({ ...JSON.parse(knobs), warmupFail: [model] }));
    const b = leg(world, out, { mode: 'resume', evidence, warmup: true });
    writeFileSync(world.knobs, knobs);
    expect(b.status, b.stderr.slice(-2000)).toBe(1);
    expect(b.stderr).toMatch(/warm-up for .* failed/);
    expect(existsSync(join(out, 'resume.lock'))).toBe(false);
    expect(journalOf(out, 1)?.phase).toBe('backed-up');
    noResume();
    const dry = leg(world, out, { mode: 'resume', evidence, dryRun: true });
    expect(refusedOf(dry), JSON.stringify(refusedOf(dry))).toBeUndefined();
    expect(dry.printed.find((p) => p.check === 'journal')).toMatchObject({ phase: 'backed-up', resume: 1 });
    const c = leg(world, out, { mode: 'resume', evidence, crashAt: { name: 'resume-moved', nth: 1 } });
    expect(c.status, c.stderr.slice(-2000)).toBe(CRASH_EXIT);
    expect(journalOf(out, 1)?.phase).toBe('applying');
    expect(existsSync(join(out, 'cutoffs', 'seqF', 'S1', 'seed1', 'resume-1'))).toBe(true);
    noResume();
    const e = leg(world, out, { mode: 'resume', evidence, crashAt: { name: 'resume-logged', nth: 1 } });
    expect(e.status, e.stderr.slice(-2000)).toBe(CRASH_EXIT);
    expect(journalOf(out, 1)?.phase).toBe('applying');
    expect(resumeLines(out)).toHaveLength(1);
    const d = leg(world, out, { mode: 'resume', evidence });
    expect(refusedOf(d), JSON.stringify(refusedOf(d))).toBeUndefined();
    expect(d.status, d.stderr.slice(-2000)).toBe(0);
    for (const x of [a0, a, b, c, e, d, dry]) checkPrinted(x);
    expect(resumeLines(out)).toHaveLength(1);
    checkChain(ref, refState, { out, legs: [first, d], cuts: [3], evidences: [evidence], dry: [dry], kept: [kept] });
  });

  it('refuses inside the S2 capture window: n2 wrote to the store after the teach, and the apply (cell 6) has no record', () => {
    const pw = makeWorld(false, true);
    const out = join(tmp('z0-resume-window-'), 'run');
    const d = leg(pw, out, { mode: 'run', crashAt: { name: 'pre-session', nth: 7 } });
    expect(d.status, d.stderr.slice(-2000)).toBe(CRASH_EXIT);
    expect(recordsOf(out)).toHaveLength(6);
    const evidence = writeEvidence(out, 1, d);
    const digest = treeDigest(out);
    expect(String(refusedOf(leg(pw, out, { mode: 'resume', dryRun: true, evidence }))?.reason)).toMatch(/S2 chain\.captured/);
    expect(treeDigest(out)).toBe(digest);
  });

  it('refuses on each broken hash, before it writes (stopped at cell 3)', () => {
    const out = join(tmp('z0-resume-window-'), 'run');
    const d = leg(world, out, { mode: 'run', crashAt: { name: 'pre-session', nth: 4 } });
    expect(d.status, d.stderr.slice(-2000)).toBe(CRASH_EXIT);
    const evidence = writeEvidence(out, 1, d);
    const dryOn = (dir: string) => leg(world, dir, { mode: 'resume', dryRun: true, evidence });
    const copyOf = () => {
      const dir = join(tmp('z0-resume-tamper-'), 'run');
      cpSync(out, dir, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      return dir;
    };
    const preLineOf = (dir: string, order: number) => jsonl(join(dir, 'ledger.jsonl')).filter((l) => l.when === 'pre-session' && l.order === order).at(-1)!;
    const unrestorable = copyOf();
    appendFileSync(join(unrestorable, 'ledger.jsonl'), `${JSON.stringify({ ...preLineOf(unrestorable, 3), restorable: false })}\n`);
    expect(String(refusedOf(dryOn(unrestorable))?.reason)).toMatch(/not restorable/);
    const badCopy = copyOf();
    const kept = preLineOf(badCopy, 0);
    const surfaces = kept.surfaces as { instructions: { path: string; sha256: string }[] };
    appendFileSync(join(badCopy, 'ledger.jsonl'), `${JSON.stringify({ ...kept, surfaces: { ...surfaces, instructions: surfaces.instructions.map((e) => ({ ...e, sha256: '0'.repeat(64) })) } })}\n`);
    expect(String(refusedOf(dryOn(badCopy))?.reason)).toMatch(/do not rebuild to the hashes of its pre-session ledger line/);
    const lost = join(out, 'runs', 'seqF', 'S2', 'seed1', 'claude-config', 'projects', 'C--lost');
    mkdirSync(join(lost, 'memory'), { recursive: true });
    writeFileSync(join(lost, 'memory', 'MEMORY.md'), 'a note no session wrote\n');
    expect(String(refusedOf(dryOn(out))?.reason)).toMatch(/no longer hash to its last ledger line/);
    rmSync(lost, { recursive: true });
    const ledgerText = readFileSync(join(out, 'ledger.jsonl'), 'utf8');
    const end2 = jsonl(join(out, 'ledger.jsonl')).filter((l) => l.when === 'end' && l.order === 2).at(-1)!;
    appendFileSync(join(out, 'ledger.jsonl'), `${JSON.stringify({ ...end2, surfaces: { ...(end2.surfaces as Json), autoMemory: [{ path: 'memory/MEMORY.md', link: true }] } })}\n`);
    expect(String(refusedOf(dryOn(out))?.reason)).toMatch(/lists a link or an unreadable file/);
    writeFileSync(join(out, 'ledger.jsonl'), ledgerText);
    const t1 = recordsOf(out)[1]!;
    const projects = join(out, 'runs', 'seqF', 'S2', 'seed1', 'claude-config', 'projects');
    const folder = readdirSync(projects).find((f) => existsSync(join(projects, f, `${t1.sessionId}.jsonl`)))!;
    appendFileSync(join(projects, folder, `${t1.sessionId}.jsonl`), `\n${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'x1', name: 'Read', input: { file_path: 'a' } }] } })}\n`);
    expect(String(refusedOf(dryOn(out))?.reason)).toMatch(/written after its end ledger line/);
  });

  it('refuses a usage-limit hit it cannot carry: on its run\'s first cell, or in a follow-up turn (stopped at cell 0)', () => {
    const out = join(tmp('z0-resume-first-'), 'run');
    const d = leg(world, out, { mode: 'run', crashAt: { name: 'pre-session', nth: 1 } });
    expect(d.status, d.stderr.slice(-2000)).toBe(CRASH_EXIT);
    expect(recordsOf(out)).toHaveLength(0);
    const evidence = writeEvidence(out, 1, d);
    const dry = () => leg(world, out, { mode: 'resume', dryRun: true, evidence });
    const clean = dry();
    expect(refusedOf(clean), JSON.stringify(refusedOf(clean))).toBeUndefined();
    checkPrinted(clean);
    const raw = join(out, 'raw', 'seqF', 'S1', 'seed1');
    mkdirSync(raw, { recursive: true });
    for (const [name, why] of [['t1.limit1.txt', /is its run's first and hit the usage limit/], ['t1.resume-limit1.txt', /in its follow-up turn/]] as const) {
      writeFileSync(join(raw, name), 'limit\n');
      expect(String(refusedOf(dry())?.reason)).toMatch(why);
      rmSync(join(raw, name));
    }
  });

  it('a run\'s first cell stopped after its pre-session snapshot (S2 t1, cell 1) restarts its run, then a stop at the end (cell 7) resumes', () => {
    const chain = runChain(world, [{ crashAt: { name: 'pre-session', nth: 2 }, code: CRASH_EXIT }, { crashAt: { name: 'end', nth: 7 }, code: CRASH_EXIT }, { code: 0 }]);
    expect(chain.cuts).toEqual([1, 7]);
    expect(chain.dry[0]!.printed.some((p) => p.action === 'remove-run-root')).toBe(true);
    checkChain(ref, refState, chain);
  });

  it('a replay whose setup fails, though the stopped run passed it, writes no record (stopped at cell 3)', () => {
    const out = join(tmp('z0-resume-setup-'), 'run');
    const d = leg(world, out, { mode: 'run', crashAt: { name: 'pre-session', nth: 4 } });
    expect(d.status, d.stderr.slice(-2000)).toBe(CRASH_EXIT);
    expect(recordsOf(out)).toHaveLength(3);
    const evidence = writeEvidence(out, 1, d);
    writeFileSync(`${out}.gate`, '');
    const r = leg(world, out, { mode: 'resume', evidence });
    rmSync(`${out}.gate`, { force: true });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/setup failed on the resumed replay/);
    expect(recordsOf(out)).toHaveLength(3);
    checkPrinted(r);
  });

  it('a stop before the pre-session snapshot resumes only while the run is as its last kept cell left it (after cell 1)', () => {
    const out = join(tmp('z0-resume-nopre-'), 'run');
    const d = leg(world, out, { mode: 'run', crashAt: { name: 'after-step', nth: 2 } });
    expect(d.status, d.stderr.slice(-2000)).toBe(CRASH_EXIT);
    expect(recordsOf(out)).toHaveLength(2);
    const evidence = writeEvidence(out, 1, d);
    const clean = leg(world, out, { mode: 'resume', dryRun: true, evidence });
    expect(refusedOf(clean), JSON.stringify(refusedOf(clean))).toBeUndefined();
    const home = join(out, 'runs', 'seqF', 'S2', 'seed1', 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'setup-made.txt'), 'a file setup wrote before the stop\n');
    expect(String(refusedOf(leg(world, out, { mode: 'resume', dryRun: true, evidence }))?.reason)).toMatch(/setup wrote 1 new file/);
  });

  it('a runner killed from outside while its agent is mid-session refuses while the agent lives, then resumes to the run that never stopped (O1 and S5)', async () => {
    const bw = makeWorld(false, false, BLOCK_ARMS);
    const bref = join(tmp('z0-resume-bref-'), 'run');
    writeFileSync(`${bref}.block-once`, '');
    const r = leg(bw, bref, { mode: 'run' });
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    const out = join(tmp('z0-resume-block-'), 'run');
    const marker = `${out}.block-once`;
    const { cfgFile, state, env } = legSetup(bw, out, { mode: 'run' });
    const child = spawn(process.execPath, [CHILD, cfgFile], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr!.on('data', (b) => {
      stderr += String(b);
    });
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    await until(() => existsSync(marker) && /^\d+/.test(readFileSync(marker, 'utf8')), 1_200_000, 'the fake agent to block');
    const agent = Number(readFileSync(marker, 'utf8').trim());
    expect(alive(agent)).toBe(true);
    process.kill(child.pid!);
    await exited;
    expect(alive(agent)).toBe(true);
    const killed: Done = { status: null, stderr, state, printed: [] };
    const kept = keptBytesOf(out);
    const cut = recordsOf(out).length;
    const evidence = `${out}.evidence-1.txt`;
    writeFileSync(evidence, 'Cause: runner killed from outside while its agent was mid-session\n');
    const digest = treeDigest(out);
    const live = leg(bw, out, { mode: 'resume', dryRun: true, evidence });
    expect(String(refusedOf(live)?.reason)).toMatch(/process \d+/);
    expect(treeDigest(out)).toBe(digest);
    process.kill(agent);
    await until(() => !alive(agent), 60_000, 'the fake agent to end');
    let dry = leg(bw, out, { mode: 'resume', dryRun: true, evidence });
    for (let i = 0; i < 20 && refusedOf(dry); i++) {
      await new Promise((res) => setTimeout(res, 1000));
      dry = leg(bw, out, { mode: 'resume', dryRun: true, evidence });
    }
    expect(refusedOf(dry), JSON.stringify(refusedOf(dry))).toBeUndefined();
    expect(treeDigest(out)).toBe(digest);
    const ledgerFile = join(out, 'ledger.jsonl');
    const ledgerBytes = readFileSync(ledgerFile);
    const o1 = jsonl(ledgerFile).find((l) => l.when === 'pre-session' && l.arm === 'O1' && Number(l.order) < cut)!;
    const surfaces = o1.surfaces as { instructions: Json[] };
    appendFileSync(ledgerFile, `${JSON.stringify({ ...o1, surfaces: { ...surfaces, instructions: [...surfaces.instructions, { path: 'EXTRA.md', sha256: '0'.repeat(64), size: 1 }] } })}\n`);
    expect(String(refusedOf(leg(bw, out, { mode: 'resume', dryRun: true, evidence }))?.reason)).toMatch(/ O1 seed\d+ position \d+\): the carried instruction files do not rebuild to the hashes of its pre-session ledger line/);
    writeFileSync(ledgerFile, ledgerBytes);
    expect(treeDigest(out)).toBe(digest);
    const d = leg(bw, out, { mode: 'resume', evidence });
    expect(refusedOf(d), JSON.stringify(refusedOf(d))).toBeUndefined();
    expect(d.status, d.stderr.slice(-2000)).toBe(0);
    for (const x of [live, dry, d]) checkPrinted(x);
    const cutRecord = recordsOf(bref)[cut]!;
    const runRoot = join(out, 'runs', 'seqF', String(cutRecord.arm), `seed${cutRecord.seed}`);
    const cutoffs = join(out, 'cutoffs', 'seqF', String(cutRecord.arm), `seed${cutRecord.seed}`, 'resume-1');
    expect(cutRecord.taskId).toBe('n2');
    expect(existsSync(join(runRoot, 'home', 'blocked.txt'))).toBe(false);
    expect(existsSync(join(runRoot, 'claude-config', 'sessions', `${agent}.json`))).toBe(false);
    expect(readdirSync(cutoffs, { recursive: true }).map(String).some((f) => f.endsWith('blocked.txt'))).toBe(true);
    checkChain(bref, jsonl(r.state) as unknown as StateLine[], { out, legs: [killed, d], cuts: [cut], evidences: [evidence], dry: [dry], kept: [kept] }, BLOCK_ARMS);
  });

  it('a failing apply stopped after its follow-up turn (cell 6) resumes to the run that never stopped', () => {
    const lw = makeWorld(false, false, ARMS, true);
    const lref = join(tmp('z0-resume-lref-'), 'run');
    const r = leg(lw, lref, { mode: 'run' });
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    const preResume = (o: string) => jsonl(join(o, 'ledger.jsonl')).filter((l) => l.when === 'pre-resume' && l.order === 6).length;
    expect(preResume(lref)).toBe(1);
    const chain = runChain(lw, [{ crashAt: { name: 'session', nth: 11 }, code: CRASH_EXIT }, { code: 0 }]);
    expect(chain.cuts).toEqual([6]);
    expect(preResume(chain.out)).toBe(2);
    checkChain(lref, jsonl(r.state) as unknown as StateLine[], chain);
  });

  it.skipIf(!HAVE_PYTHON)('after the record and before the venv cleanup (after cell 1), with --venv', () => {
    const vw = makeWorld(true);
    const vref = join(tmp('z0-resume-vref-'), 'run');
    const r = leg(vw, vref, { mode: 'run' });
    expect(r.status, r.stderr.slice(-2000)).toBe(0);
    const chain = runChain(vw, [{ crashAt: { name: 'before-venv-cleanup', nth: 2 }, code: CRASH_EXIT }, { code: 0 }]);
    expect(chain.cuts).toEqual([2]);
    expect(chain.dry[0]!.printed.filter((p) => p.action === 'finish-venv')).toEqual([{ action: 'finish-venv', run: 'seqF|S2|1', position: 0 }]);
    expect(existsSync(join(chain.out, 'runs', 'seqF', 'S2', 'seed1', 'venv', '0'))).toBe(false);
    checkChain(vref, jsonl(r.state) as unknown as StateLine[], chain);
  });
});
