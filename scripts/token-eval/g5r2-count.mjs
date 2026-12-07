#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readSealed } from './atomic-write.mjs';
import { checkerFiles } from './checker-identity.mjs';
import { Stop, linesOf, parseFlags, parseOrNull, readJson } from './free-cli.mjs';
import * as draw from './g5-draw.mjs';
import { lessonIndex } from './lessons.mjs';
import * as sample from './reader-sample.mjs';
import { listGrades, readRows, resumeCommandsOf, rowsFile, sha256 } from './regrade.mjs';
import { applyDrops } from './z0-filters.mjs';
import { readReadSet } from './z0-read-set.mjs';
import { sameOutsideFinal } from './z0-rebind.mjs';
import { cellKey, resolvedOf } from './z0-records.mjs';

export const RESIDUAL_PROMPT_SHA = '1c2596a21e3a1cb28b83120703f7210f91d69113abde2e479b1eb30c9ae46515';
export const RESIDUAL_MODEL = 'claude-opus-5-5';
export const RESIDUAL_EFFORT = 'high';
export const RESIDUAL_FLAGS = Object.freeze(['-p', '--restricted', '--tools', '', '--strict-mcp-config', '--output-format', 'json', '--model', RESIDUAL_MODEL, '--effort', RESIDUAL_EFFORT]);
export const CHANGED_LESSONS = new Set([
  'gr3-f1-l1', 'hu3-f1-l1', 'q105-f1-l1', 'q118-f1-l1', 'q118-f1-l2', 'q118-f2-l1', 'q12-f1-l1', 'q12-f1-l2', 'q132-f1-l1', 'q132-f3-l1', 'q135-f2-l1',
  'q135-f5-l1', 'q140-f1-l1', 'q140-f1-l2', 'q173-f1-l1', 'q173-f3-l1', 'q188-f1-l1', 'q188-f1-l2', 'q188-f2-l1', 'q203-f2-l1', 'q212-f2-l1', 'q212-f2-l2',
  'q222-f2-l1', 'q222-f3-l1', 'q226-f3-l1', 'q226-f3-l2', 'q226-f4-l1', 'q238-f4-l1', 'q253-f3-l1', 'q253-f3-l2', 'q256-f5-l1', 'q262-f1-l1',
]);
export const CUT_LESSON = 'gr3-f3-l1';
const VERDICTS = ['pass', 'fail', 'na'];
const CONDITIONS = ['c1', 'c2', 'c3'];
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PREDICTIONS_FILE = path.join(HERE, 'g5r2', 'predictions.json');
export const PROMPT_FILE = path.join(HERE, 'g5r2', 'residual-prompt.md');

const read = (file) => fs.readFileSync(file, 'utf8');
const slashed = (p) => p.split(path.sep).join('/');
const canon = (v) => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
const sameSet = (a, b) => canon([...new Set(a)].sort()) === canon([...new Set(b)].sort());
const said = (v) => typeof v === 'string' && v.trim() !== '';
const jsonLines = (file) => linesOf(read(file)).map((l, i) => {
  const v = parseOrNull(l);
  if (v === null) throw new Error(`${file} line ${i + 1}: not JSON`);
  return v;
});

export const g5r2Paths = (root) => {
  const dir = path.join(root, 'g5r2');
  const sealed = path.join(dir, 'sealed');
  const at = (name) => path.join(sealed, name);
  return {
    sealed, pooled: path.join(dir, 'pooled-fail-r1.json'), drops: path.join(dir, 'drops.json'), tasks: path.join(root, 'tasks'), pretag: at('pretag-counts.json'),
    residualPairs: at('residual-pairs.json'), start: at('residual-start.json'), residuals: at('residuals.json'), stdout: at('residual.stdout'),
    stdin: path.join(dir, 'residual', 'stdin.txt'), work: path.join(dir, 'residual', 'work'),
  };
};

export const liveDeps = {
  pins: { pooledFail: sample.POOLED_FAIL_SHA, drops: sample.DROPS_SHA },
  predictionsFile: PREDICTIONS_FILE,
  gradesOf: (out) => listGrades(out).map((e) => e.grade),
  treeDiff: async (freeze8, tree) => (await import('./g5r2/apply-checkers.mjs')).treeDiff(freeze8, tree),
  runPretag: async (opts) => (await import('./g5r2/pretag.mjs')).runPretag(opts),
  applyDrops,
};

function unitOf(root, gradingFile) {
  const out = path.dirname(path.resolve(gradingFile));
  const id = slashed(path.relative(path.resolve(root), path.dirname(out)));
  if (path.basename(out) !== 'run' || id === '' || id.startsWith('..') || path.isAbsolute(id)) throw new Error(`${gradingFile}: not <folder>/run/grading.json under ${root}`);
  return { id, out };
}

function pooledFolders(root, deps) {
  const file = g5r2Paths(root).pooled;
  sample.pooledFailWith(file, deps.pins.pooledFail);
  const pooled = readJson(file);
  return { n: pooled.readerSample.n, folders: pooled.g5.folders.map((f) => unitOf(root, f.file)) };
}

function recordCounts(out) {
  const files = ['runs.jsonl', 'runs.regraded.jsonl'].map((f) => path.join(out, f));
  for (const f of files) if (!fs.existsSync(f)) throw new Stop(`STOP: ${f} is missing; the post-fix has not written every folder`);
  const [a, b] = files.map(jsonLines);
  const c = { firstOrStale: 0, followed: 0, outside: Math.abs(a.length - b.length), resolved: 0, finals: [] };
  a.forEach((x, i) => {
    const y = b[i];
    if (y === undefined) return;
    const [l, m] = [x.lessons?.[0], y.lessons?.[0]];
    if (l?.first !== m?.first || l?.staleFollow !== m?.staleFollow) c.firstOrStale++;
    if (x.chain?.followed !== y.chain?.followed) c.followed++;
    if (!sameOutsideFinal(x, y)) c.outside++;
    if (Array.isArray(y.lessons) && y.resolved !== resolvedOf(y)) c.resolved++;
    if (l?.final !== m?.final) c.finals.push(m?.lessonId ?? l?.lessonId);
  });
  return c;
}

function cutCells(out, deps) {
  const grades = deps.gradesOf(out);
  const redact = draw.blindRedactor([fs.realpathSync.native(out), out], grades);
  const cut = (g) => {
    const resume = resumeCommandsOf(g);
    const all = [...(g.commandsFirst ?? []), ...(resume ?? [])];
    return resume !== null && canon(draw.readerCommands(all, redact)) !== canon(all);
  };
  return new Set(grades.filter((g) => g.lessonId === CUT_LESSON && g.finalChecked === true && g.verdicts?.first !== null && cut(g)).map(cellKey));
}

function rowCounts(out, deps) {
  const rows = [...readRows(rowsFile(out, 'postfix')).history.values()].flat();
  const c = { acceptance: 0, changed: 0, cut: 0, stray: [] };
  let cuts = null;
  for (const row of rows) {
    if (row.acceptance !== null) c.acceptance++;
    for (const check of row.checks ?? []) {
      if (check.ran !== true) continue;
      const final = check.which === 'final' && row.finalChecked === true;
      if (final && CHANGED_LESSONS.has(check.lessonId)) {
        c.changed++;
        continue;
      }
      if (final && check.lessonId === CUT_LESSON) {
        cuts ??= cutCells(out, deps);
        if (cuts.has(row.key)) {
          c.cut++;
          continue;
        }
      }
      c.stray.push(`${check.which} ${check.lessonId}`);
    }
  }
  return c;
}

function rescorePairs(folder) {
  const key = readSealed(path.join(folder.out, 'g5', 'sealed', 'reader-r1.key.json'));
  if (key === null) throw new Stop(`STOP: ${folder.id} has no reader round 1 key`);
  return sample.rescoreRound1Pairs(folder.out).pairs.map((p, i) => {
    if (key.pairs[i]?.file !== p.pair) throw new Error(`${folder.id}: the round 1 key and its rescore list other pairs`);
    return { pairId: `${folder.id}:${p.pair}`, folder: folder.id, pair: p.pair, check: p.which, lessonId: p.lessonId, round1: key.pairs[i].verdict, label: p.label, verdict: p.verdict };
  });
}

export function readPredictions(file) {
  const { expectedRescore, pairs } = readJson(file);
  if (!pairs.every((q) => VERDICTS.includes(q.predicted) && VERDICTS.includes(q.round1?.checker) && VERDICTS.includes(q.round1?.reader))) throw new Error(`${file}: a verdict is not pass, fail or na`);
  const stays = pairs.filter((q) => q.predicted !== q.round1.reader).length;
  if (stays !== expectedRescore) throw new Error(`${file}: ${stays} predictions stay in disagreement, expectedRescore is ${expectedRescore}`);
  const lacking = pairs.filter((q) => !said(q.folder) || !said(q.pair));
  if (lacking.length) throw new Stop(`STOP: ${file}: ${lacking.length} of ${pairs.length} predictions lack a folder or a pair; fill them from the blind dumps before the count`);
  const ids = pairs.map((q) => `${q.folder}:${q.pair}`);
  if (new Set(ids).size !== ids.length) throw new Error(`${file}: a pair is predicted twice`);
  return new Map(pairs.map((q, i) => [ids[i], q]));
}

function rescore(pairs, n, predicted) {
  const faults = [];
  if (pairs.length !== n) faults.push(`${pairs.length} pairs in the folders, the pooled fail holds ${n}`);
  const named = (q, p) => q !== undefined && q.check === p.check && q.lessonId === p.lessonId && q.round1.checker === p.round1 && q.round1.reader === p.label;
  const round1 = pairs.filter((p) => p.label !== p.round1);
  const unmatched = [...round1.filter((p) => !named(predicted.get(p.pairId), p)).map((p) => p.pairId), ...[...predicted.keys()].filter((id) => !round1.some((p) => p.pairId === id))];
  if (unmatched.length) faults.push(`the predictions do not name exactly the round 1 disagreements: ${unmatched.slice(0, 5).join(', ')}`);
  const residual = pairs.filter((p) => (predicted.has(p.pairId) ? p.verdict !== predicted.get(p.pairId).predicted : p.verdict !== p.label));
  const disagreements = pairs.filter((p) => p.verdict !== p.label).length;
  if (disagreements * 10 > pairs.length) faults.push(`round 1 rescored over 10%: ${disagreements} of ${pairs.length}`);
  return { faults, disagreements, residual: residual.map(({ pairId, folder, pair, check, lessonId, label, verdict }) => ({ pairId, folder, pair, check, lessonId, label, verdict })) };
}

function bearsPinned(tree, pretag) {
  const shas = new Set(fs.readdirSync(tree, { recursive: true }).filter((f) => path.basename(f) === 'bears.mjs').map((f) => sha256(fs.readFileSync(path.join(tree, f)))));
  return shas.size === 1 && said(pretag?.bearsSha256) && shas.has(pretag.bearsSha256);
}

async function postfixCounts(opts, deps) {
  const root = path.resolve(opts.root);
  const paths = g5r2Paths(root);
  const { n, folders } = pooledFolders(root, deps);
  const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);
  const records = folders.map((f) => recordCounts(f.out));
  const rows = folders.map((f) => rowCounts(f.out, deps));
  const diff = await deps.treeDiff(path.resolve(opts.freeze8), paths.tasks);
  const pinned = bearsPinned(paths.tasks, readSealed(paths.pretag));
  const finals = records.flatMap((r) => r.finals);
  const outsideFinals = [...new Set(finals.filter((id) => !CHANGED_LESSONS.has(id) && id !== CUT_LESSON))].sort();
  const stray = [...new Set(rows.flatMap((r) => r.stray))].sort();
  const six = rescore(folders.flatMap(rescorePairs), n, readPredictions(deps.predictionsFile));
  const c = { firstOrStale: sum(records, (r) => r.firstOrStale), followed: sum(records, (r) => r.followed), acceptance: sum(rows, (r) => r.acceptance), outside: sum(records, (r) => r.outside), resolved: sum(records, (r) => r.resolved) };
  const failed = [
    [1, c.firstOrStale + c.followed > 0], [2, c.acceptance > 0], [3, c.outside + c.resolved > 0], [4, diff.length > 0 || !pinned],
    [5, stray.length > 0 || outsideFinals.length > 0], [6, six.faults.length > 0],
  ].filter(([, bad]) => bad).map(([k]) => k);
  const lines = [
    `first or stale grade changed: ${c.firstOrStale}; chain.followed changed: ${c.followed}`,
    `post-fix rows with an acceptance run: ${c.acceptance}; lines outside final and resolved changed: ${c.outside}; resolved not resolvedOf(): ${c.resolved}`,
    `checker tree against freeze 8: ${diff.length} differences${diff.length ? ` (${diff.slice(0, 5).join('; ')})` : ''}; bears.mjs sha256 pinned in pretag-counts.json: ${pinned ? 'yes' : 'no'}`,
    `checks run: ${sum(rows, (r) => r.changed)} finals of changed lessons, ${sum(rows, (r) => r.cut)} ${CUT_LESSON} finals with a cut list; others run: ${stray.length}${stray.length ? ` (${stray.join(', ')})` : ''}`,
    `final grades changed: ${finals.length}, outside command lessons: ${outsideFinals.length}${outsideFinals.length ? ` (${outsideFinals.join(', ')})` : ''}`,
    `round 1 rescored: ${six.disagreements} of ${n} disagree; off prediction or new: ${six.residual.length}`,
    ...six.faults.map((f) => `invariant 6: ${f}`),
  ];
  return { paths, failed, lines, residual: six.residual };
}

const stopOn = (failed, lines) => {
  if (failed.length) throw new Stop(`STOP: invariants failed: ${failed.join(', ')}`, `${lines.join('\n')}\n`);
};

async function postfixStage(opts, deps) {
  const { paths, failed, lines, residual } = await postfixCounts(opts, deps);
  stopOn(failed, lines);
  const text = `${JSON.stringify({ pairs: residual }, null, 2)}\n`;
  const old = fs.existsSync(paths.residualPairs) ? read(paths.residualPairs) : null;
  if (old !== null && old !== text) throw new Stop(`STOP: ${paths.residualPairs} exists with other pairs; one post-fix gives one residual list`, `${lines.join('\n')}\n`);
  if (old === null) {
    fs.mkdirSync(paths.sealed, { recursive: true });
    fs.writeFileSync(paths.residualPairs, text, { flag: 'wx' });
  }
  return `${lines.join('\n')}\nresidual-pairs.json: ${residual.length} pairs\n`;
}

function lineFault(line, p) {
  if (line.verdict !== 'reader-error') return `verdict ${line.verdict}`;
  const off = CONDITIONS.find((k) => line[k] !== true || !said(line[`${k}Reason`]));
  if (off !== undefined) return `${off} is not true with a reason`;
  if (line.checkerVerdict !== p.verdict || !said(line.checkerReason)) return 'checkerVerdict is not the post-fix verdict with a reason';
  if (line.ruleVerdict !== p.verdict || !said(line.ruleReason)) return 'ruleVerdict is not the post-fix verdict with a reason';
  if (p.label === p.verdict) return 'the reader label is the post-fix verdict';
  return null;
}

export function residualFaults(paths, residual) {
  const start = readSealed(paths.start);
  const res = readSealed(paths.residuals);
  if (residual.length === 0) return res === null ? [] : ['residuals.json exists, and no pair is residual'];
  if (start === null || res === null) return ['residual-start.json or residuals.json is missing; run the residual step'];
  const faults = [];
  if (res.promptSha256 !== RESIDUAL_PROMPT_SHA || start.promptSha256 !== RESIDUAL_PROMPT_SHA) faults.push('the prompt sha256 is not RESIDUAL_PROMPT_SHA');
  if (res.model !== RESIDUAL_MODEL) faults.push(`model ${res.model}, not ${RESIDUAL_MODEL}`);
  if (res.effort !== RESIDUAL_EFFORT) faults.push(`effort ${res.effort}, not ${RESIDUAL_EFFORT}`);
  if (!said(res.dumpSha256) || res.dumpSha256 !== start.dumpSha256) faults.push('the dump sha256 is not the one in residual-start.json');
  const want = new Map(residual.map((p) => [p.pairId, p]));
  const seen = new Set();
  (Array.isArray(res.lines) ? res.lines : []).forEach((text, i) => {
    const line = parseOrNull(text);
    if (line === null || typeof line !== 'object' || !said(line.pairId)) return faults.push(`line ${i + 1} does not parse`);
    if (seen.has(line.pairId)) return faults.push(`line ${i + 1}: ${line.pairId} again`);
    seen.add(line.pairId);
    if (!want.has(line.pairId)) return faults.push(`line ${i + 1}: ${line.pairId} is not in residual-pairs.json`);
    const why = lineFault(line, want.get(line.pairId));
    return why === null ? null : faults.push(`${line.pairId}: ${why}`);
  });
  for (const id of want.keys()) if (!seen.has(id)) faults.push(`${id}: no line`);
  return faults;
}

async function drawStage(opts, deps) {
  const { paths, failed, lines, residual } = await postfixCounts(opts, deps);
  const listed = readSealed(paths.residualPairs);
  const faults = listed === null ? ['residual-pairs.json is missing; run the post-fix count'] : sameSet(listed.pairs.map((p) => p.pairId), residual.map((p) => p.pairId)) ? [] : ['the residual pairs are not the ones in residual-pairs.json'];
  faults.push(...residualFaults(paths, residual));
  const out = [...lines, ...faults.map((f) => `invariant 6: ${f}`)];
  if (fs.existsSync(paths.residuals)) out.push(`residuals.json sha256 ${sha256(fs.readFileSync(paths.residuals))}`);
  stopOn([...new Set([...failed, ...(faults.length ? [6] : [])])].sort(), out);
  return `${out.join('\n')}\ndraw allowed: invariants 1 to 6 hold\n`;
}

function lessonPaths(tasksDir) {
  const found = new Map();
  for (const key of fs.readdirSync(tasksDir)) {
    const file = path.join(tasksDir, key, 'tasks-run.json');
    if (!fs.existsSync(file)) continue;
    for (const [id, { lesson }] of lessonIndex(readJson(file).families ?? [])) if (!found.has(id)) found.set(id, path.resolve(path.dirname(file), lesson.check.script));
  }
  return found;
}

function checkerSource(entry, tasksDir, sources) {
  const real = fs.realpathSync(entry);
  return ['## Checker source', ...checkerFiles(real).map(([label, sha]) => {
    const file = label === '' ? real : path.join(path.dirname(real), label);
    sources[slashed(path.relative(tasksDir, file))] = sha;
    return `### ${label || path.basename(real)}\n${draw.fenced(read(file), 'js')}`;
  })].join('\n');
}

function residualDump(root, pairs) {
  const tasksDir = g5r2Paths(root).tasks;
  const lessons = lessonPaths(tasksDir);
  const sources = {};
  const blocks = pairs.map((p) => {
    const pairFile = path.join(root, ...p.folder.split('/'), 'run', 'g5', 'reader-r1', `${p.pair}.md`);
    const run = [`==== pair ${p.pairId}`, `lesson: ${p.lessonId}`, `check: ${p.check}`, `reader label: ${p.label}`, `post-fix verdict: ${p.verdict}`, '', '## Pair file', draw.modelRedact(read(pairFile)).trimEnd(), ''].join('\n');
    const leaks = draw.blindLeaks(run, draw.FORBIDDEN, { models: true });
    if (leaks.length) throw new Stop(`STOP: the dump of ${p.pairId} still holds ${leaks.length} blind words; fix the redaction before the residual step`);
    if (!lessons.has(p.lessonId)) throw new Error(`lesson ${p.lessonId} is in no tasks-run.json under ${tasksDir}`);
    return `${run}\n${checkerSource(lessons.get(p.lessonId), tasksDir, sources)}`;
  });
  return { dump: `# Residual pairs: ${pairs.length}\n\n${blocks.join('\n')}`, sources };
}

export function residualStart(root, { claudeVersion, flags }) {
  const paths = g5r2Paths(root);
  if (fs.existsSync(paths.start) || fs.existsSync(paths.residuals)) throw new Stop('STOP: the residual step already started; a second start is a stop for the founder');
  if (canon(flags) !== canon(RESIDUAL_FLAGS)) throw new Error(`the residual call flags are not the pinned ones: ${flags.join(' ')}`);
  const prompt = fs.readFileSync(PROMPT_FILE);
  if (sha256(prompt) !== RESIDUAL_PROMPT_SHA) throw new Stop(`STOP: ${PROMPT_FILE} is not the prompt at RESIDUAL_PROMPT_SHA`);
  const pairs = readSealed(paths.residualPairs)?.pairs ?? [];
  if (pairs.length === 0) throw new Error('residual-pairs.json lists no pair; the residual step runs only for a residual pair');
  const { dump, sources } = residualDump(root, pairs);
  const start = { promptSha256: RESIDUAL_PROMPT_SHA, dumpSha256: sha256(dump), claudeVersion, flags, pairs: pairs.map((p) => p.pairId), sources };
  fs.writeFileSync(paths.start, `${JSON.stringify(start, null, 2)}\n`, { flag: 'wx' });
  fs.rmSync(path.dirname(paths.work), { recursive: true, force: true });
  fs.mkdirSync(paths.work, { recursive: true });
  fs.writeFileSync(paths.stdin, `${prompt.toString('utf8').trimEnd()}\n\n${dump}`);
  return `residual start: ${pairs.length} pairs, dump sha256 ${start.dumpSha256}\n`;
}

export function residualSeal(root, exitCode) {
  const paths = g5r2Paths(root);
  const start = readSealed(paths.start);
  if (start === null) throw new Error(`${paths.start} is missing; the residual call has no start record`);
  if (fs.existsSync(paths.residuals)) throw new Stop('STOP: residuals.json is written once');
  if (exitCode !== 0) throw new Stop(`STOP: the residual call exited ${exitCode}; a second start is a stop for the founder`);
  const result = fs.existsSync(paths.stdout) ? parseOrNull(read(paths.stdout)) : null;
  if (result === null || typeof result.result !== 'string' || result.is_error === true) throw new Stop('STOP: the residual call gave no claude result; a second start is a stop for the founder');
  const models = Object.keys(result.modelUsage ?? {}).sort();
  if (canon(models) !== canon([RESIDUAL_MODEL])) throw new Stop(`STOP: the residual call used ${models.join(', ') || 'no model'}, not only ${RESIDUAL_MODEL}`);
  const lines = result.result.split(/\r?\n/).filter((l) => l.trim() !== '');
  const text = `${JSON.stringify({ promptSha256: start.promptSha256, model: models[0], effort: start.flags[start.flags.indexOf('--effort') + 1], dumpSha256: start.dumpSha256, lines }, null, 2)}\n`;
  fs.writeFileSync(paths.residuals, text, { flag: 'wx' });
  return `residuals.json: ${lines.length} lines, sha256 ${sha256(text)}\n`;
}

function derivedDrops(tasksDir, lessons) {
  const tasks = new Set();
  const supersedes = {};
  for (const key of fs.readdirSync(tasksDir)) {
    const file = path.join(tasksDir, key, 'tasks-run.json');
    if (!fs.existsSync(file)) continue;
    const spec = readJson(file);
    for (const s of spec.sequences ?? []) for (const t of s.tasks ?? []) if (lessons.includes(t.lessonId)) tasks.add(t.id);
    for (const f of spec.families ?? []) for (const l of f.lessons ?? []) {
      if (l.supersedes === undefined || l.supersedes === null) continue;
      if (Object.hasOwn(supersedes, l.id) && supersedes[l.id] !== l.supersedes) throw new Error(`lesson ${l.id} supersedes two lessons across the tasks files`);
      supersedes[l.id] = l.supersedes;
    }
  }
  return { tasks: [...tasks], supersedes };
}

function heldRecords(lines, grading, drops, deps) {
  const tasks = new Set(drops.tasks);
  const lessons = new Set(drops.lessons);
  const gone = new Set([...drops.lessons, ...(grading.flippedLessons ?? [])]);
  const c = { records: 0, task: 0, lesson: 0, stale: 0 };
  for (const { runs } of lines) {
    for (const r of deps.applyDrops(jsonLines(runs), grading, null)) {
      c.records++;
      if (tasks.has(r.taskId)) c.task++;
      for (const l of r.lessons ?? []) {
        if (lessons.has(l.lessonId)) c.lesson++;
        if (l.staleFollow !== null && l.staleFollow !== undefined && Object.hasOwn(drops.supersedes, l.lessonId) && gone.has(drops.supersedes[l.lessonId])) c.stale++;
      }
    }
  }
  return c;
}

function readStage(opts, deps) {
  const root = path.resolve(opts.root);
  const paths = g5r2Paths(root);
  const grading = readJson(opts.grading);
  const withRuns = readReadSet(opts.readSet).pairs.filter((p) => p.runs !== null);
  const raw = withRuns.filter((p) => path.basename(p.runs) !== 'runs.regraded.jsonl').length;
  const { folders } = pooledFolders(root, deps);
  const read2 = (grading.g5?.folders ?? []).map((f) => ({ ...unitOf(root, f.file), round: f.g5?.readerRound }));
  const round2 = read2.filter((f) => f.round === 2).length;
  const same = read2.length === folders.length && sameSet(read2.map((f) => f.id), folders.map((f) => f.id));
  const drops = sample.pinnedDrops(paths.drops, deps.pins.drops);
  const derived = derivedDrops(paths.tasks, drops.lessons);
  const flipped = new Set(grading.flippedLessons ?? []);
  const faults = [
    [!Array.isArray(grading.parserDroppedLessons) || !sameSet(grading.parserDroppedLessons, drops.lessons), 'parserDroppedLessons is not the drops.json lessons'],
    [!drops.lessons.every((l) => flipped.has(l)), 'a drops.json lesson is not in flippedLessons'],
    [!Array.isArray(grading.droppedTasks) || !sameSet(grading.droppedTasks, drops.tasks), 'droppedTasks is not the drops.json tasks'],
    [canon(grading.supersedes ?? null) !== canon(drops.supersedes), 'supersedes is not the drops.json supersedes'],
    [!sameSet(derived.tasks, drops.tasks), 'the tasks of the dropped lessons in each tasks-run.json are not the drops.json tasks'],
    [canon(derived.supersedes) !== canon(drops.supersedes), 'the lesson.supersedes map of each tasks-run.json is not the drops.json supersedes'],
  ].filter(([bad]) => bad).map(([, why]) => why);
  const held = heldRecords(withRuns, grading, drops, deps);
  const failed = [[7, raw > 0 || !same || round2 !== folders.length], [8, faults.length > 0 || held.task + held.lesson + held.stale > 0]].filter(([, bad]) => bad).map(([k]) => k);
  const lines = [
    `read set: ${withRuns.length} lines with a runs file; regraded in ${withRuns.length - raw} of ${withRuns.length}`,
    `G5 round 2 in ${round2} of ${folders.length} folders${same ? '' : '; the folders are not the pooled fail folders'}`,
    `drops.json: ${drops.lessons.length} lessons (${[...drops.lessons].sort().join(', ')}), ${drops.tasks.length} tasks, ${Object.keys(drops.supersedes).length} supersedes`,
    `scored records: ${held.records}; with a dropped task: ${held.task}, with a dropped lesson: ${held.lesson}; stale verdicts of a dropped or flipped replaced lesson: ${held.stale}`,
    ...faults.map((f) => `invariant 8: ${f}`),
  ];
  stopOn(failed, lines);
  return `${lines.join('\n')}\ninvariants 7 and 8 hold\n`;
}

async function pretagStage(opts, deps) {
  const result = await deps.runPretag(opts);
  if (!result.ok) throw new Stop(`STOP: ${result.record.stop.join('; ')}`, result.text);
  return result.text;
}

const USAGE = [
  'usage: g5r2-count.mjs --stage pretag --tasks DIR --built DIR --grading FILE --sealed DIR',
  '       g5r2-count.mjs --stage postfix|draw --root DIR --freeze8 DIR',
  '       g5r2-count.mjs --stage residual-start --root DIR --claude-version TEXT -- <claude flags>',
  '       g5r2-count.mjs --stage residual-seal --root DIR --exit N',
  '       g5r2-count.mjs --stage read --root DIR --grading FILE --read-set FILE',
].join('\n');
const SPECS = {
  pretag: ['--tasks', '--built', '--grading', '--sealed'], postfix: ['--root', '--freeze8'], draw: ['--root', '--freeze8'],
  'residual-start': ['--root', '--claude-version'], 'residual-seal': ['--root', '--exit'], read: ['--root', '--grading', '--read-set'],
};
const wholeNumber = (v, flag) => {
  if (!/^\d+$/.test(v)) throw new Error(`${flag} must be a whole number\n${USAGE}`);
  return Number(v);
};

async function run(argv, deps) {
  if (argv[0] !== '--stage' || argv[1] === undefined) throw new Error(USAGE);
  const [stage, rest] = [argv[1], argv.slice(2)];
  if (!Object.hasOwn(SPECS, stage)) throw new Error(`unknown stage ${stage}\n${USAGE}`);
  const cut = rest.indexOf('--');
  if (cut >= 0 && stage !== 'residual-start') throw new Error(`stage ${stage} takes no -- list\n${USAGE}`);
  const flags = cut < 0 ? [] : rest.slice(cut + 1);
  const opts = parseFlags(cut < 0 ? rest : rest.slice(0, cut), { values: SPECS[stage], required: SPECS[stage] }, USAGE);
  if (stage === 'pretag') return pretagStage(opts, deps);
  if (stage === 'postfix') return postfixStage(opts, deps);
  if (stage === 'draw') return drawStage(opts, deps);
  if (stage === 'residual-start') return residualStart(path.resolve(opts.root), { claudeVersion: opts.claudeVersion, flags });
  if (stage === 'residual-seal') return residualSeal(path.resolve(opts.root), wholeNumber(opts.exit, '--exit'));
  return readStage(opts, deps);
}

export async function runCli(argv, deps = liveDeps) {
  try {
    return { code: 0, stdout: await run(argv, deps), stderr: '' };
  } catch (e) {
    return { code: e instanceof Stop ? 3 : 1, stdout: e instanceof Stop ? e.stdout : '', stderr: `${e.message}\n` };
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, stdout, stderr } = await runCli(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
