// Z0 round 5: the wording and reference-memory rows, the taught hook route, S3's follow-up memory and the prompt-hook void split.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { ARM_TABLE, DESIGNS, checkTable } from '../../scripts/token-eval/arms.mjs';
import { memoryText, followUpText, teachMessage } from '../../scripts/token-eval/lessons.mjs';
import { sessionVoid, sentIn } from '../../scripts/token-eval/readcheck.mjs';
import { startLogProxy } from '../../scripts/token-eval/proxy.mjs';
import { runDirs } from '../../scripts/token-eval/homes.mjs';
import { cutAtLastFirstApply, cutLines, runAll } from '../../scripts/token-eval/ab-run.mjs';
import { HOOK_SHORT_TIMEOUT_SECONDS } from '../../src/surface/hooks-install/rules/install-plan.js';
import { USER_RULES_HEADING } from '../../src/api/context/context-render.js';
import { parseZ0Records } from '../../scripts/token-eval/z0-records.mjs';
import { CLAUDE, cleanup, tmp, isolate, makeRepo, oneLesson, readPlan, readRecords, runRoot } from '../fixtures/z0-harness.js';

const RULE = { rule: 'Write the lesson file', reason: 'the f1-l1 checker reads it' };

describe('the request-log proxy', () => {
  it('drops a forwarded request when the proxy closes, so a stuck upstream cannot hold the run open', async () => {
    const held = new Set<Socket>();
    const upstream = http.createServer(() => {});
    upstream.on('connection', (s) => { held.add(s); s.on('close', () => held.delete(s)); });
    await new Promise<void>((done) => upstream.listen(0, '127.0.0.1', done));
    // SAFETY: a TCP listen on 127.0.0.1 gives an AddressInfo, never a pipe name.
    const { port } = upstream.address() as AddressInfo;
    const proxy = await startLogProxy(join(mkdtempSync(join(tmpdir(), 'proxy-')), 'log.jsonl'), { upstream: `http://127.0.0.1:${port}` });
    http.request(`${proxy.url}/v1/messages`, { method: 'POST' }).on('error', () => {}).end('{}');
    await vi.waitFor(() => expect(held.size).toBe(1));
    await proxy.close();
    await vi.waitFor(() => expect(held.size).toBe(0));
    upstream.close();
  });
});

describe('round 5 rows and texts', () => {
  it('keeps the clean memory text byte for byte and opens each correction line with No:', () => {
    expect(memoryText([RULE])).toBe('\n- Write the lesson file, because the f1-l1 checker reads it.\n');
    expect(memoryText([RULE], 'clean')).toBe(memoryText([RULE]));
    expect(memoryText([RULE], 'correction')).toBe('\n- No: Write the lesson file, because the f1-l1 checker reads it.\n');
    expect(memoryText([], 'correction')).toBe('');
  });

  it('trims a follow-up to the rule text hippo stores', () => {
    expect(followUpText('No: X, because Y. Please fix it.')).toBe('X, because Y');
    expect(followUpText(teachMessage({ rule: 'X', reason: 'Y' }, 'confirmation'))).toBe('X, because Y');
  });

  it('passes the table with the round 5 rows and stops on a bad wording or a round 4 row that changes it', () => {
    expect(() => checkTable(ARM_TABLE)).not.toThrow();
    expect(() => checkTable({ ...ARM_TABLE, S6: { ...ARM_TABLE.S6, wording: 'loud' } })).toThrow(/S6\.wording/);
    expect(() => checkTable({ ...ARM_TABLE, S4: { ...ARM_TABLE.S4, wording: 'clean' } })).toThrow(/S4\.wording/);
    const r5 = DESIGNS.r5;
    expect(Object.fromEntries(r5.arms.map((a: string) => [a, ARM_TABLE[a].seeds]))).toEqual({ S1: 3, S2: 3, S3: 3, S6: 3, S7: 3, S8: 3, S9: 3, O6: 2, O7: 2, O8: 2, O9: 2 });
    expect({ seedRule: r5.seedRule, g2: r5.g2.claudeCode, hookHold: r5.hookHold }).toMatchObject({ seedRule: [], g2: { taught: 'S6', control: 'S1' }, hookHold: ['S2', 'S8', 'S9', 'O8', 'O9'] });
  });

  it('voids hook text only outside the prompt-hook arms, and hippo\'s marker in every non-hippo arm', () => {
    const out = tmp('z0-r5-void-');
    const verdict = (arm: string, body: string) => {
      const dirs = runDirs(out, 'seqF', arm, 1);
      mkdirSync(dirs.work, { recursive: true });
      const log = join(out, `${arm}-${body.length}.jsonl`);
      writeFileSync(log, `${JSON.stringify({ body })}\n`);
      const ctx = { outDir: out, cacheDir: join(out, 'repo-cache'), operatorEnv: { ...process.env }, foreignDirs: [], canaries: [] };
      return sessionVoid(ctx, { arm, dirs, env: {} }, { order: 1 }, { files: [], ownIds: [], delivery: [], env: {}, requestLogs: [log] }).void;
    };
    expect(verdict('S8', 'UserPromptSubmit hook additional context: ## Rules from the user')).toBeNull();
    expect(verdict('S8', 'x <!-- hippo:start --> y')).toBe('hippo-text');
    expect(verdict('S6', 'UserPromptSubmit hook additional context: ## Rules from the user')).toBe('hippo-text');
  });

  it('finds a rule line in a request body only in its own wording, escaped or raw', () => {
    const log = join(tmp('z0-r5-sent-'), 'a1.session1.requests.jsonl');
    const quoted = { rule: 'Say "done"', reason: 'the checker reads it' };
    const body = JSON.stringify({ messages: [{ role: 'user', content: `<system-reminder>${memoryText([RULE, quoted], 'correction')}</system-reminder>` }] });
    writeFileSync(log, `${JSON.stringify({ body })}\n`);
    const line = (r: typeof RULE, wording: string) => memoryText([r], wording).trim();
    expect(sentIn([log], line(RULE, 'correction'))).toBe(true);
    expect(sentIn([log], line(quoted, 'correction'))).toBe(true);
    expect(sentIn([log], line(RULE, 'clean'))).toBe(false);
    expect(sentIn([], line(RULE, 'correction'))).toBe(false);
  });

  it('cuts each (sequence, seed) after its last lesson first apply, keeping the reversal lesson first apply, and lists the cut in design order', () => {
    const sequence = { id: 'q1', tasks: Array.from({ length: 6 }) };
    const roles = [{ kind: 'teach', lessonId: 'l1' }, { kind: 'apply', lessonId: 'l1' }, { kind: 'teach', lessonId: 'l2' }, { kind: 'apply', lessonId: 'l2', afterReversal: true }, { kind: 'apply', lessonId: 'l2', afterReversal: true }, { kind: 'no-lesson', lessonId: null }];
    const steps = [1, 2].flatMap((seed) => roles.flatMap((role, position) => ['S2', 'S1'].map((arm) => ({ seed, position, arm, sequence, taskId: `t${position}`, role }))));
    const kept = cutAtLastFirstApply(steps);
    expect(kept.map((s: { position: number }) => s.position)).toEqual(steps.filter((s) => s.position <= 3).map((s) => s.position));
    expect(cutLines(kept, ['S1', 'S2'])).toEqual([
      'cut q1 seed1: after position 3 (t3), 4 of 6 tasks; arms S1,S2', 'cut q1 seed2: after position 3 (t3), 4 of 6 tasks; arms S1,S2', 'reversal lessons: 2 first applies over the (sequence, seed) cells, each at or before its cut',
    ]);
  });
});

describe('a round 5 run of S3, S7 and S8 (oneLesson, its teach t1 corrected)', () => {
  let out = '';

  beforeAll(async () => {
    ({ out } = isolate('r5'));
    const r = makeRepo();
    const s = oneLesson(r, { t1: 'LESSON_BAD', n2: 'look around only\nSUBAGENT_CMD echo delegated\nCOMPACT_BOUNDARY' });
    await runAll({ spec: s, arms: ['S3', 'S7', 'S8'], seeds: 1, outDir: out, model: null, claudeBin: CLAUDE, settleMs: 0, warmup: false, log: () => {}, design: DESIGNS.r5 });
  }, 600_000);
  afterAll(cleanup);

  it('writes valid records that count hook cancels, and stops each arm after a1, the last first apply', () => {
    const recs = readRecords(out);
    expect(parseZ0Records(readFileSync(join(out, 'runs.jsonl'), 'utf8')).warnings).toEqual([]);
    expect(readPlan(out).map((c) => c.taskId)).not.toContain('a2');
    expect(recs).toHaveLength(12);
    for (const rec of recs) expect(rec).toMatchObject({ invalid: null, void: null, hookCancels: {} });
  });

  it('records the sensitivity counts on every cell, the stored rule and CLAUDE.md growth for S3, and the sent rule for the taught arms', () => {
    const recs = readRecords(out);
    for (const rec of recs) {
      const n2 = rec.taskId === 'n2' ? 1 : 0;
      expect(rec).toMatchObject({ subagentCalls: n2, compactBoundaries: n2 });
      expect('memoryHeld' in rec).toBe(rec.arm === 'S3' && rec.taskId.startsWith('a'));
      // The fake's one request is a bare "hi", so a taught arm records the field and reads false; the line test above holds the match.
      expect(rec.ruleSent).toBe(rec.arm !== 'S3' && rec.taskId.startsWith('a') ? false : undefined);
    }
    const s3 = (id: string) => recs.find((x) => x.arm === 'S3' && x.taskId === id)!;
    expect(s3('a1').memoryHeld).toBe(true);
    expect(s3('n1').claudeMdLines).toBe((s3('t1').claudeMdLines ?? 0) + 2);
  });

  it('S3 appends the trimmed follow-up after t1\'s graded commits, and n1 carries it in its pre, outside its diff', () => {
    const line = `\n- ${RULE.rule}, because ${RULE.reason}\n`;
    const dir = join(out, 'grading', 'seqF', 'S3', 'seed1');
    const fresh = tmp('z0-r5-grade-');
    const g = (...args: string[]) => execFileSync('git', args, { cwd: fresh, encoding: 'utf8' });
    g('init', '-q');
    const refsOf = (id: string) => {
      const grade = JSON.parse(readFileSync(join(dir, `${id}.grade.json`), 'utf8'));
      g('fetch', '-q', join(out, 'repo-cache', 'seqF'), `${grade.stubRef}:refs/stub/${id}`);
      g('fetch', '-q', join(dir, `${id}.bundle`), `refs/z0/grade/*:refs/${id}/*`);
      return g('for-each-ref', '--format=%(refname)', `refs/${id}/`).split('\n').filter(Boolean);
    };
    const t1 = refsOf('t1');
    expect(t1).toEqual(expect.arrayContaining(['refs/t1/final', 'refs/t1/finalCheck']));
    for (const ref of t1) expect(g('show', `${ref}:CLAUDE.md`)).not.toContain(RULE.rule);
    refsOf('n1');
    expect(g('show', 'refs/n1/pre:CLAUDE.md')).toContain(line);
    expect(g('diff', '--name-only', 'refs/n1/pre', 'refs/n1/final')).not.toContain('CLAUDE.md');
  });

  it('S7 holds the taught rule in CLAUDE.md under the No: label', () => {
    expect(readFileSync(join(runRoot(out, 'S7'), 'work', 'CLAUDE.md'), 'utf8')).toContain(memoryText([RULE], 'correction'));
  });

  it('S8 sends its rules through the prompt hook in hippo\'s block, never through CLAUDE.md', () => {
    const settings = JSON.parse(readFileSync(join(out, 'settings', 'seqF-S8-seed1.json'), 'utf8'));
    const [entry] = settings.hooks.UserPromptSubmit;
    expect(settings.autoMemoryEnabled).toBe(false);
    expect(entry.hooks[0]).toMatchObject({ type: 'command', timeout: HOOK_SHORT_TIMEOUT_SECONDS });
    const seed = join(out, 'taught', 'seqF-S8-seed1.md');
    expect(readFileSync(seed, 'utf8')).toBe(memoryText([RULE]));
    expect(readFileSync(join(runRoot(out, 'S8'), 'work', 'CLAUDE.md'), 'utf8')).not.toContain(RULE.rule);
    const hook = spawnSync(entry.hooks[0].command, { shell: true, encoding: 'utf8' });
    expect(JSON.parse(hook.stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: `${USER_RULES_HEADING}\n- ${RULE.rule}, because ${RULE.reason}.\n` },
    });
  });
});
