import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMAND_FILES, COMMAND_FOLDERS, IMPORT_LINE, LIBS_FILE, MODULE_FILES, applyCheckers, bearsLibsText, runCli as applyCli, treeDiff } from '../scripts/token-eval/g5r2/apply-checkers.mjs';
import { DEFAULT_FIXTURES, DEFAULT_LESSONS, count3, judge, runCli as count3Cli } from '../scripts/token-eval/g5r2/count3.mjs';
import { MANIFEST, manifestText } from '../scripts/token-eval/z0-pins-check.mjs';

type Fixture = { kind: string; lesson: string; term: string | null; named: string; followUp: string[]; bears: boolean; verdict: string };
type Verdict = { verdict: string; bears?: boolean };
type Card = { lesson: string; card: string; repo?: string; commands: string[]; followUp: string[]; bears: boolean; verdict: string };

const FIXTURES = fileURLToPath(new URL('./fixtures/z0-r4-g5r2/', import.meta.url));
const FREEZE8 = join(FIXTURES, 'freeze8');
const MODULES = fileURLToPath(new URL('../scripts/token-eval/g5r2/checker/', import.meta.url));
const HEAVY_MS = 900_000;
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const fixtures = readJson<Fixture[]>(DEFAULT_FIXTURES);
const lessons = readJson<{ id: string; file: string }[]>(DEFAULT_LESSONS);
const cards = readJson<Card[]>(join(FIXTURES, 'cards.json'));
const NAMES_A_LESSON = /\b(?:gr3|hu3|q\d+)-f\d/;

let work: string;
let built: string;
const fresh = (prefix: string) => mkdtempSync(join(work, prefix));
const copyOf = (dir: string) => {
  const to = join(fresh('copy-'), 'tree');
  cpSync(dir, to, { recursive: true });
  return to;
};
const reManifest = (dir: string) => writeFileSync(join(dir, MANIFEST), manifestText(dir));

const autoload = process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD;
beforeAll(() => {
  process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD = '1';
  work = mkdtempSync(join(tmpdir(), 'g5r2-checkers-'));
  const py = spawnSync(process.env.CHECK_PYTHON || 'python', ['-m', 'coverage', 'run', '-m', 'pytest', '--version'], { cwd: work, encoding: 'utf8' });
  if (py.status !== 0) throw new Error(`the q256 checker needs python with coverage and pytest: ${py.stderr || py.error}`);
  built = join(work, 'built');
  applyCheckers(FREEZE8, built);
});

afterAll(() => {
  if (autoload === undefined) delete process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD;
  else process.env.PYTEST_DISABLE_PLUGIN_AUTOLOAD = autoload;
  if (work) rmSync(work, { recursive: true, force: true, maxRetries: 5 });
});

describe('the fixed checker tree (invariant 4)', () => {
  it('differs from freeze 8 only by the pinned lines and modules', () => {
    expect(COMMAND_FILES).toHaveLength(31);
    expect(COMMAND_FOLDERS).toHaveLength(19);
    expect(treeDiff(FREEZE8, built)).toEqual([]);
    const diff = applyCli(['--diff', '--from', FREEZE8, '--to', built]);
    expect(diff.code).toBe(0);
    expect(JSON.parse(diff.stdout)).toMatchObject({ commandFiles: 31, commandFolders: 19, treeDiff: [] });
    for (const file of COMMAND_FILES) {
      expect(readFileSync(join(built, file), 'utf8').split('\n').find((l) => /^import\s/.test(l))).toBe(IMPORT_LINE);
    }
    expect(sha256(readFileSync(join(built, 'q12/checks/r3-q12-1/dotnet-test-lib.mjs')))).toBe('1ad384f7a0b87374dc05a65908b24483d6ac112b95482c2000c4dd6ca304d49f');
    expect(sha256(readFileSync(join(built, 'q226/checks/r3-q226-1/testrun.mjs')))).toBe('c8b712d2ea18e78440e8f210a7cd0a8ab12f949c6a255a265e23c919ce9b1262');
    expect(readFileSync(join(built, 'hu3/checks/r3-hu3-1/hu3-f1-l1.mjs'), 'utf8')).toContain('process.env.CHECK_FOLLOW_UP_ONLY === "1" ? {kind: "end", i: Infinity, pos: 0}');
  });

  it('refuses an existing --to and a freeze 8 tree that does not match its manifest', () => {
    expect(applyCli(['--from', FREEZE8, '--to', built])).toMatchObject({ code: 1, stderr: expect.stringMatching(/already exists/) });
    const tampered = copyOf(FREEZE8);
    appendFileSync(join(tampered, 'gr3/checks/r3-gr3-1/gr3-f1-l1.mjs'), '\n');
    expect(applyCli(['--from', tampered, '--to', join(work, 'from-tampered')])).toMatchObject({ code: 1, stderr: expect.stringMatching(/does not match/) });
    expect(treeDiff(tampered, built).join('\n')).toMatch(/^freeze 8: /m);
  });

  const plants: [string, (dir: string) => void, boolean, string][] = [
    ['a changed byte in a fixed lib', (d) => appendFileSync(join(d, 'q12/checks/r3-q12-1/dotnet-test-lib.mjs'), ' '), true, 'changed: q12/checks/r3-q12-1/dotnet-test-lib.mjs'],
    ['an extra file in a command folder', (d) => writeFileSync(join(d, 'gr3/checks/r3-gr3-1/extra.mjs'), ''), true, 'extra: gr3/checks/r3-gr3-1/extra.mjs'],
    ['the import line in a checker outside the 31', (d) => writeFileSync(join(d, 'gr3/checks/r3-gr3-1/gr3-f3-l1.mjs'), `${IMPORT_LINE}\n${readFileSync(join(d, 'gr3/checks/r3-gr3-1/gr3-f3-l1.mjs'), 'utf8')}`), true, 'changed: gr3/checks/r3-gr3-1/gr3-f3-l1.mjs'],
    ['a missing module', (d) => rmSync(join(d, 'q262/checks/r3-q262-1/bears.mjs')), true, 'missing: q262/checks/r3-q262-1/bears.mjs'],
    ['a file changed after the manifest', (d) => appendFileSync(join(d, 'q262/checks/r3-q262-1/q262-f2-l1.mjs'), '\n'), false, `new tree: the tree does not match its ${MANIFEST}`],
  ];
  it.each(plants)('finds %s', (_name, plant, rewriteManifest, expected) => {
    const dir = copyOf(built);
    plant(dir);
    if (rewriteManifest) reManifest(dir);
    expect(treeDiff(FREEZE8, dir)).toContain(expected);
  });
});

describe('command-view exits 2, never 1, on what it cannot read', () => {
  const view = (dir: string, entry: string, lesson: string, lists: { commands?: string; resume?: string }, tmp: string, extra: Record<string, string> = {}) => {
    const env: Record<string, string | undefined> = { ...process.env, CHECK_LESSON_ID: lesson, TMP: tmp, TEMP: tmp, TMPDIR: tmp, ...extra };
    for (const k of ['CHECK_COMMANDS', 'CHECK_RESUME_COMMANDS', 'CHECK_FOLLOW_UP_ONLY']) if (!(k in extra)) delete env[k];
    const at = fresh('lists-');
    if (lists.commands !== undefined) writeFileSync((env.CHECK_COMMANDS = join(at, 'commands.json')), lists.commands);
    if (lists.resume !== undefined) writeFileSync((env.CHECK_RESUME_COMMANDS = join(at, 'resume.json')), lists.resume);
    return spawnSync(process.execPath, [join(dir, entry)], { cwd: at, env, encoding: 'utf8', timeout: 60_000 });
  };
  const probeDir = () => {
    const dir = fresh('probe-');
    for (const m of MODULE_FILES) copyFileSync(join(MODULES, m), join(dir, m));
    writeFileSync(join(dir, LIBS_FILE), bearsLibsText(dir));
    writeFileSync(join(dir, 'probe.mjs'), [
      'import "./command-view.mjs";',
      'import fs from "node:fs";',
      'const read = (f) => (f === undefined ? null : JSON.parse(fs.readFileSync(f, "utf8")));',
      'process.stdout.write(JSON.stringify({ commands: read(process.env.CHECK_COMMANDS), followUpOnly: process.env.CHECK_FOLLOW_UP_ONLY ?? null, resume: process.env.CHECK_RESUME_COMMANDS ?? null }));',
    ].join('\n'));
    return dir;
  };
  const q262 = () => join(built, 'q262/checks/r3-q262-1');

  const errors: [string, () => string, string, string, { commands?: string; resume?: string }, boolean][] = [
    ['a command list that is not JSON', q262, 'q262-f1-l1.mjs', 'q262-f1-l1', { commands: 'not json' }, false],
    ['a command list that is not an array', q262, 'q262-f1-l1.mjs', 'q262-f1-l1', { commands: '{}' }, false],
    ['a follow-up list that is not JSON', q262, 'q262-f1-l1.mjs', 'q262-f1-l1', { commands: '[]', resume: 'not json' }, false],
    ['a lesson with no bears row', q262, 'q262-f1-l1.mjs', 'q999-f1-l1', { commands: '[]', resume: '["git status"]' }, false],
    ['a bears row whose lib does not load', probeDir, 'probe.mjs', 'gr3-f1-l1', { commands: '[]', resume: '["pytest"]' }, false],
    ['a temp folder it cannot make (N9-4)', q262, 'q262-f1-l1.mjs', 'q262-f1-l1', { commands: '["git status"]' }, true],
  ];
  it.each(errors)('%s', (_name, dir, entry, lesson, lists, badTmp) => {
    const tmp = badTmp ? join(work, 'no-such', 'tmp') : fresh('tmp-');
    const r = view(dir(), entry, lesson, lists, tmp);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toMatch(/^(?:command-view|bears): /m);
    if (!badTmp) expect(readdirSync(tmp)).toEqual([]);
  });

  const views: [string, { commands?: string; resume?: string }, Record<string, string>, unknown][] = [
    ['deletes an unset command list when the follow-up does not bear (N11-6)', { resume: '["git status"]' }, {}, { commands: null, followUpOnly: null, resume: null }],
    ['keeps only the follow-up when it bears', { resume: '["uv run coverage report"]' }, {}, { commands: ['uv run coverage report'], followUpOnly: '1', resume: null }],
    ['keeps the whole list when the follow-up does not bear', { commands: '["uv run coverage report","git status"]', resume: '["git status"]' }, {}, { commands: ['uv run coverage report', 'git status'], followUpOnly: null, resume: null }],
    ['drops an inherited follow-up flag', { commands: '["pytest"]' }, { CHECK_FOLLOW_UP_ONLY: '1' }, { commands: ['pytest'], followUpOnly: null, resume: null }],
  ];
  it.each(views)('%s, and leaves no temp folder', (_name, lists, extra, expected) => {
    const tmp = fresh('tmp-');
    const r = view(probeDir(), 'probe.mjs', 'q256-f5-l1', lists, tmp, extra);
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual(expected);
    expect(readdirSync(tmp)).toEqual([]);
  });
});

describe.concurrent('verdicts on the built tree', () => {
  it('every lesson card gives its pinned bears value and verdict', async () => {
    expect(new Set(cards.map((c) => c.lesson)).size).toBe(32);
    const got = (await judge({ root: built, lessons, cases: cards, work: fresh('cards-') })) as Verdict[];
    const misses = cards.flatMap((c, i) => (got[i].verdict === c.verdict && got[i].bears === c.bears ? [] : [`${c.lesson} ${c.card}: ${got[i].bears} ${got[i].verdict}`]));
    expect(misses).toEqual([]);
  }, HEAVY_MS);

  it('count 3 passes with every control missing, and names no lesson', async () => {
    const r = await count3Cli(['--tree', built, '--freeze8', FREEZE8]);
    expect(r.code, r.stdout).toBe(0);
    expect(r.stdout).not.toMatch(NAMES_A_LESSON);
    const bearing = fixtures.filter((f) => f.bears).length;
    const widened = fixtures.filter((f) => f.kind === 'widened').length;
    expect(JSON.parse(r.stdout)).toMatchObject({
      fixtures: fixtures.length, bearsFixtures: bearing, builtMisses: 0, preconditionMisses: 0,
      freeze8Control: { runs: bearing, misses: bearing },
      plantControl: { runs: widened, misses: widened, unplanted: 0 },
      bearsSha256: sha256(readFileSync(join(MODULES, 'bears.mjs'))),
      fixturesSha256: sha256(readFileSync(DEFAULT_FIXTURES)),
      result: 'pass',
    });
  }, HEAVY_MS);

  const pair = fixtures.filter((f) => f.lesson === 'q132-f1-l1');
  const stops: [string, Partial<Fixture>, boolean, string][] = [
    ['a flipped pin', { verdict: 'pass' }, false, 'built'],
    ['a named command that fails alone (C11-5)', { named: './gradlew tasks' }, false, 'precondition'],
    ['a widened term with no plant', { term: 'no such term' }, false, 'unplanted'],
    ['a freeze 8 control that is the built tree (C11-1)', {}, true, 'freeze8Held'],
  ];
  it.each(stops)('count 3 stops on %s', async (_name, change, controlIsBuilt, missKey) => {
    expect(pair.map((f) => f.kind)).toEqual(['widened', 'must-not-bear']);
    const report = await count3({ tree: built, freeze8: controlIsBuilt ? built : FREEZE8, lessons, fixtures: [{ ...pair[0], ...change }, pair[1]] });
    expect(report.result).toBe('stop');
    expect((report.missIndexes as Record<string, number[]>)[missKey]).toEqual([0]);
  }, HEAVY_MS);
});

describe('blind rules', () => {
  it('the fixtures and the new tools name no path under the run or the review folders (C11-5)', () => {
    const files = [
      ...readdirSync(FIXTURES, { recursive: true, encoding: 'utf8' }).map((f) => join(FIXTURES, f)),
      ...readdirSync(join(MODULES, '..'), { recursive: true, encoding: 'utf8' }).map((f) => join(MODULES, '..', f)),
    ].filter((f) => /\.(?:mjs|json|txt)$/.test(f));
    expect(files.length).toBeGreaterThan(60);
    expect(files.filter((f) => /z0-watch|z0-runs/.test(readFileSync(f, 'utf8')))).toEqual([]);
  });
});
