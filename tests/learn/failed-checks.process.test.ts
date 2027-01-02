/** `hippo learn --git` saves what a failed check of the user's own branch said, once. */
import { describe, expect, it } from 'vitest';
import {
  exitCodeOf,
  logIsGone,
  parseReadRuns,
  parseRunList,
  plainCheckLog,
} from '../../src/domain/learn/failed-checks.js';
import type { JsonObject } from '../../src/base/util/json.js';

const SHA = 'a'.repeat(40);
const row = (over: JsonObject): JsonObject => ({
  databaseId: 7,
  headSha: SHA,
  workflowName: 'ci',
  event: 'push',
  updatedAt: '2027-01-02T10:00:00Z',
  ...over,
});
const SINCE = Date.parse('2027-01-01T00:00:00Z');
const list = (...rows: JsonObject[]): ReturnType<typeof parseRunList> => parseRunList(JSON.stringify(rows), SINCE);

describe('the run list gh prints', () => {
  it('keeps a failed run of the branch', () => {
    expect(list(row({}))).toEqual([{ id: 7, sha: SHA, workflow: 'ci', event: 'push' }]);
  });

  it.each([
    ['an event that runs on a stranger\u2019s input', { event: 'pull_request_target' }],
    ['a comment event', { event: 'issue_comment' }],
    ['a run older than the window', { updatedAt: '2026-12-01T00:00:00Z' }],
    ['a time that is no time', { updatedAt: 'soon' }],
    ['an id that is no whole number', { databaseId: '7; rm' }],
    ['a commit that is no sha', { headSha: '--all' }],
  ])('drops %s', (_why, over) => {
    expect(list(row(over))).toEqual([]);
  });

  it('puts the workflow name on one short line with no address or key', () => {
    const name = `deploy\nfor bob@alder.dev token=ghp_${'A'.repeat(36)} ${'x'.repeat(200)}`;
    const [run] = list(row({ workflowName: name })) ?? [];
    expect(run?.workflow).toMatch(/^deploy for \[email\] /);
    expect(run?.workflow).not.toContain('ghp_');
    expect(run?.workflow.length).toBeLessThanOrEqual(100);
    expect(list(row({ workflowName: '' }))?.[0]?.workflow).toBe('check');
  });

  it.each(['not json', '{"message":"Bad credentials"}', ''])('reads %j as no list', (text) => {
    expect(parseRunList(text, SINCE)).toBeNull();
  });
});

const at = (job: string, text: string): string => `${job}\tRun tests\t2027-01-02T10:00:00.1234567Z ${text}`;
const untimed = (job: string, text: string): string => `${job}\tRun tests\t${text}`;

describe('the log gh prints', () => {
  it('takes away job, step, time and marks, and what follows the last error of each job', () => {
    const raw = [
      `test\tRun tests\t\uFEFF2027-01-02T10:00:00.1234567Z ##[group]Run npm test`,
      at('test', '##[endgroup]'),
      at('test', ''),
      at('test', '##[error]AssertionError: pence must be whole'),
      untimed('test', 'expected 10.5 to be 11'),
      at('test', '##[error]Process completed with exit code 2.'),
      untimed('test', 'second line of that error'),
      at('test', 'Post job cleanup.'),
      at('lint', 'lint says no'),
      at('lint', '##[error]Process completed with exit code 1.'),
      at('lint', 'Cleaning up orphan processes'),
    ].join('\n');
    expect(plainCheckLog(raw)).toBe(
      [
        'Run npm test',
        'AssertionError: pence must be whole',
        'expected 10.5 to be 11',
        'Process completed with exit code 2.',
        'second line of that error',
        'lint says no',
        'Process completed with exit code 1.',
      ].join('\n'),
    );
    expect(exitCodeOf(plainCheckLog(raw))).toBe(1);
    expect(exitCodeOf('no such line')).toBe(1);
    expect(exitCodeOf('Process completed with exit code 2.')).toBe(2);
  });

  it('keeps a job that has no error mark whole', () => {
    expect(plainCheckLog([at('test', 'one'), at('test', 'two')].join('\n'))).toBe('one\ntwo');
  });

  it.each([
    ['a key', `key sk-ant-api03-${'b'.repeat(40)}`, 'b'.repeat(20)],
    ['an address', 'sent to carol@birch.dev today', 'carol@'],
    ['an address with a colour code in it', 'by dan\u001b[31m@cedar.dev', '@cedar'],
    ['a URL password', 'dial postgres://app:hunter2!Xy9zQ@db.example.com/x', 'Xy9zQ'],
    ['the start of that password', 'dial postgres://app:hunter2!Xy9zQ@db.example.com/x', 'hunter2'],
  ])('masks %s', (_what, line, secret) => {
    const plain = plainCheckLog(at('test', line));
    expect(plain).not.toContain(secret);
    expect(plain).not.toContain('\u001b');
  });
});

describe('what is remembered about runs', () => {
  it('reads its own file and refuses anything else', () => {
    expect(parseReadRuns('{"runs":[{"id":1},{"id":2,"saved":"x ci"}]}')).toEqual([{ id: 1 }, { id: 2, saved: 'x ci' }]);
    for (const bad of ['', 'no', '[]', '{"runs":{}}', '{"runs":[{"id":"1"}]}']) {
      expect(parseReadRuns(bad), bad).toBeNull();
    }
  });

  it.each([
    ['failed to get run log: log not found', true],
    ['HTTP 410: Server Error', true],
    ['too large', true],
    ['HTTP 502: Bad Gateway', false],
    ['spawnSync gh ETIMEDOUT', false],
  ])('says whether %j can ever give the log', (error, gone) => {
    expect(logIsGone(error)).toBe(gone);
  });
});
