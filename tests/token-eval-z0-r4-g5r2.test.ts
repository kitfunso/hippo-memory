import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { gitBash } from '../scripts/token-eval/homes.mjs';
import { cleanup } from './fixtures/z0-harness.js';
import { TAG, makeE2e, type E2e } from './fixtures/z0-r4-g5r2/e2e/root.js';

vi.setConfig({ testTimeout: 1_200_000 });
const win = process.platform === 'win32';
const PINNED_FLAGS = ['-p', '--restricted', '--strict-mcp-config', '--tools', 'Read,Write', '--permission-mode', 'acceptEdits', '--model', 'claude-opus-5-5', '--effort', 'high', '--output-format', 'json'];

interface Run { readonly code: number | null; readonly out: string }
let e: E2e;
const read = (file: string): string => fs.readFileSync(file, 'utf8');
const lines = (file: string): string[] => (fs.existsSync(file) ? read(file).split(/\r?\n/).filter(Boolean) : []);
const bash = (script: string, args: string[], env: Record<string, string> = {}): Run => {
  const r = spawnSync(gitBash(process.env, []), [script, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true, timeout: 900_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const g5r2 = (sub: string, ...args: string[]): Run => bash(`${e.co}/scripts/token-eval/r4-launch/s4-g5r2.sh`, [e.co, e.root, sub, ...args], {
  Z0_REPOS_FILE: `${e.root}/repos.json`, Z0_G5R2_CLAUDE: e.fake, Z0_G5R2_BRIEF: e.brief, FAKE_LOG: `${e.base}/claude-calls.jsonl`,
});
const freeze8 = (): string => `${e.base}/freeze8`;
const launches = (): string[] => lines(`${e.root}/launches.txt`);
const calls = (): { kind: string; cwd: string; args: string[] }[] => lines(`${e.base}/claude-calls.jsonl`).map((l) => JSON.parse(l));
const pooled = (): string => `${e.root}/g5r2/pooled-fail-r1.json`;

beforeAll(() => {
  if (win) e = makeE2e();
}, 120_000);
afterAll(() => {
  if (e) fs.rmSync(e.base, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  cleanup();
});

describe.skipIf(!win)('G5 round 2 end to end on fixture folders', () => {
  it('C5-4: a planted pins failure stops the post-fix on its first launch, with no retry and no regraded file', () => {
    const kept = read(pooled());
    fs.appendFileSync(pooled(), ' ');
    const r = g5r2('postfix', freeze8());
    fs.writeFileSync(pooled(), kept);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/G5R2 POSTFIX FAILED: q12-w1 exit 1:.*not the pooled fail of 6 Dec/);
    expect(launches()).toEqual(['q12 postfix q12-w1']);
    expect(fs.existsSync(`${e.root}/batch1/q12-w1/run/runs.regraded.jsonl`)).toBe(false);
    expect(fs.existsSync(e.setupMark)).toBe(false);
    fs.rmSync(`${e.root}/launches.txt`);
  });

  it('runs the chain: post-fix with a setup retry, rebind, merge, count, draw, canary and labeller, score, then the regraded read', () => {
    const post = g5r2('postfix', freeze8());
    expect(post.code, post.out).toBe(0);
    expect(post.out).toContain('postfix q12-w1: pass 1 withheld on setup errors, again');
    expect(post.out).toContain('postfix q12-w1: written on pass 2');
    expect(post.out).toContain('merge batch2/lk-w1: regraded');
    expect(post.out).toContain('checks run: 1 finals of changed lessons');
    expect(post.out).toContain('round 1 rescored: 0 of 6 disagree; off prediction or new: 0');
    for (const f of ['runs.jsonl', 'off-pin.json', 'runs.regraded.jsonl', 'off-pin.regraded.json']) expect(fs.existsSync(`${e.root}/merged/batch2/lk-w1/${f}`), f).toBe(true);

    expect(g5r2('residual').out).toContain('residual: no residual pair, no call');
    const draw = g5r2('draw', freeze8());
    expect(draw.code, draw.out).toBe(7);
    expect(draw.out).toContain('draw allowed: invariants 1 to 6 hold');
    for (const pool of ['batch1-r2', 'batch2-r2']) {
      const label = g5r2('label', pool);
      expect(label.code, label.out).toBe(0);
    }
    const canaries = calls().filter((c) => c.kind === 'canary');
    expect(canaries.map((c) => c.cwd)).toEqual(['batch1-r2', 'batch2-r2'].map((p) => `${e.root}/scored/g5r2/${p}/pairs`));
    for (const c of canaries) expect(c.args).toEqual(PINNED_FLAGS);

    const score = g5r2('score');
    expect(score.code, score.out).toBe(0);
    expect(score.out).toContain('score: reader round 2 scored and graded in 4 folders');
    const graded = JSON.parse(read(`${e.root}/batch1/q12-w1/run/grading.json`));
    expect(graded.g5).toMatchObject({ pass: 'postfix', readerRound: 2 });

    const readRun = bash(`${e.co}/scripts/token-eval/r4-launch/s4-read.sh`, [e.co, e.root, '--regraded']);
    expect([readRun.code, readRun.out.trim()]).toEqual([3, 'READ INVALID: G5']);
    expect(read(`${e.root}/read/read-set.txt`)).toContain('merged/batch2/lk-w1/runs.regraded.jsonl');
    expect(JSON.parse(read(`${e.root}/results/docs/evals/z0-r4/grading.json`)).readerSample.n).toBeGreaterThan(0);
  });

  it('F7: the canary runs with the pinned flags in the pool folder, and an answer other than NONE stops it', () => {
    const before = calls().length;
    const r = bash(`${e.co}/scripts/token-eval/r4-launch/s4-g5r2.sh`, [e.co, e.root, 'canary', 'batch1-r2'], {
      Z0_G5R2_CLAUDE: e.fake, FAKE_LOG: `${e.base}/claude-calls.jsonl`, FAKE_CANARY: `${e.root}/scored/g5r2/batch1-r2/pairs/q01.md`,
    });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain('LABEL: STOP');
    const [call] = calls().slice(before);
    expect(call).toEqual({ kind: 'canary', cwd: `${e.root}/scored/g5r2/batch1-r2/pairs`, args: PINNED_FLAGS });
  });

  it('N5-5: s4-read.sh refuses the old arguments, and s4-drive.sh step 7 passes --regraded under the freeze 9 tag', () => {
    for (const args of [[], ['--unblind'], ['--unblind', '--regraded']]) {
      const r = bash(`${e.co}/scripts/token-eval/r4-launch/s4-read.sh`, [e.co, e.root, ...args]);
      expect([r.code, r.out.trim()]).toEqual([1, 'usage: s4-read.sh <checkout> <root> --regraded [--unblind]']);
    }
    const zd = (...a: string[]) => spawnSync(process.execPath, [`${e.co}/scripts/token-eval/z0-drive.mjs`, ...a], { encoding: 'utf8' });
    expect(zd('append', '--root', e.root, '--step', '6', '--exit', '0').status).toBe(0);
    const drive = bash(`${e.co}/scripts/token-eval/r4-launch/s4-drive.sh`, ['7', e.co, e.root], { Z0_DRIVE_STUBS: e.stubs, Z0_GRACE_S: '4' });
    const entry = JSON.parse(lines(`${e.root}/drive-log.jsonl`).at(-1)!);
    expect(entry, drive.out).toMatchObject({ step: '7', tag: TAG });
    expect(entry.stopId).not.toBe('fault');
    expect(drive.out).toMatch(/READ (BLIND: valid|INVALID|UNBLIND: valid)/);
  });
});
