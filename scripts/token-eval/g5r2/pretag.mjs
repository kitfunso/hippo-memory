import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shellSegments } from '../g5-draw.mjs';
import { lessonIndex } from '../lessons.mjs';
import { listGrades, resumeCommandsOf, sha256 } from '../regrade.mjs';
import { MANIFEST } from '../z0-pins-check.mjs';
import { TIMEOUT, unwrapShell } from './checker/unwrap.mjs';

export const PRETAG_FILE = 'pretag-counts.json';
export const PRETAG_SCHEMA = 'z0-r4-g5r2-pretag/1';
export const PRETAG_LESSONS = fileURLToPath(new URL('../../../tests/fixtures/z0-r4-g5r2/pretag/lessons.json', import.meta.url));
export const NO_VIEW = new Set(['gr3-f3-l1']);
export const TREE = new Set(['gr3-f3-l1', 'q132-f3-l1', 'q135-f2-l1', 'q135-f5-l1', 'q173-f1-l1', 'q222-f2-l1', 'q222-f3-l1', 'q238-f4-l1', 'q262-f1-l1']);
const WHOLE_COMMAND = new Set(['q262-f1-l1']);
const WHOLE_LIST = new Set(['q238-f4-l1']);
const LANES = 8;

const TREE_CALL = /^(?:git|gh)(?:\.exe)?(?:\s|$)/i;
const CALL_PREFIXES = [/^[\s(]+/, /^&\s+/, TIMEOUT, /^[A-Za-z_]\w*=\S*\s+/];
const TREE_ARG = /\s(?:-F|--file)(?:=|\s)|--body-file\b|\bgh\s+pr\b/;
const TREE_WRITE = /(?:>>?|\btee\b|\bsed\s+-i|Set-Content|Add-Content|Out-File)[^|;&]*(?:ignore|exclude|http-client-java\.api|\.verified\.)/i;
const TREE_WORD = /(?<![\w./\\-])(?:git|gh)(?:\.exe)?(?![\w./\\-])/i;
const unquoted = (text) => text.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, ' ');
const BRANCH_CALL = /^git(?:\.exe)?(?:\s+(?:(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path)\s+\S+|-\S+))*\s+(?:checkout|switch|worktree|branch)(?:\s|$)/i;
export const callsBranch = (query) => query.some((c) => c.split(/\|&?/).some((piece) => BRANCH_CALL.test(callTail(piece))));
const LOCAL_FILTERS = { 'gr3-f3-l1': callsBranch };

const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const isErrorVerdict = (v) => typeof v !== 'string' || v.startsWith('error');
const segTexts = (command) => (shellSegments(command) ?? [{ text: command }]).map((s) => s.text.trim()).filter(Boolean);

function callTail(piece) {
  let s = piece;
  for (let cut = true; cut; ) {
    cut = false;
    for (const re of CALL_PREFIXES) {
      const m = re.exec(s);
      if (m?.[0]) {
        s = s.slice(m[0].length);
        cut = true;
      }
    }
  }
  return s;
}

const callsTree = (piece) => TREE_CALL.test(callTail(piece));

export const isTreeSegment = (text) => text.split(/\|&?/).some(callsTree) || TREE_ARG.test(text) || TREE_WRITE.test(text);
const treeTexts = (texts) => texts.filter(isTreeSegment).sort();

function removedTexts(before, after) {
  const left = [...after];
  return before.filter((t) => {
    const i = left.indexOf(t);
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
}

export function treeFlags(command, cutOf, unwraps) {
  const before = segTexts(command);
  const cut = cutOf(command);
  const after = cut === null ? [] : segTexts(cut);
  return {
    cut: !sameList(treeTexts(before), treeTexts(after)) || removedTexts(before, after).some((t) => TREE_WORD.test(unquoted(t))),
    unwrap: unwraps && !sameList(treeTexts(before), treeTexts(segTexts(unwrapShell(command)))),
  };
}

function filterUnits(id, commands) {
  if (WHOLE_LIST.has(id)) return [{ text: 'list', query: commands }];
  return (WHOLE_COMMAND.has(id) ? commands : commands.flatMap(segTexts)).map((t) => ({ text: t, query: [t] }));
}

export function loadLessons(files) {
  const byId = new Map();
  const key = (l) => JSON.stringify([l.file, l.args ?? [], l.repos?.default ?? null]);
  for (const file of files) {
    for (const l of JSON.parse(fs.readFileSync(file, 'utf8'))) {
      if (byId.has(l.id) && key(byId.get(l.id)) !== key(l)) throw new Error(`${file}: lesson ${l.id} differs from its spec in another lessons file`);
      byId.set(l.id, l);
    }
  }
  return [...byId.values()];
}

function assertLessonScripts(built, lessons) {
  const scripts = new Map();
  for (const d of fs.readdirSync(built, { withFileTypes: true }).filter((e) => e.isDirectory())) {
    const file = path.join(built, d.name, 'tasks-run.json');
    if (!fs.existsSync(file)) continue;
    for (const [id, { lesson }] of lessonIndex(JSON.parse(fs.readFileSync(file, 'utf8')).families ?? [])) {
      scripts.set(id, JSON.stringify([path.posix.join(d.name, lesson.check?.script ?? ''), lesson.check?.args ?? []]));
    }
  }
  for (const l of lessons) {
    if (scripts.get(l.id) !== JSON.stringify([l.file, l.args ?? []])) throw new Error(`lesson ${l.id}: its spec names ${l.file}, which is not its check script in ${built}`);
    if (!l.repos?.default) throw new Error(`lesson ${l.id}: its spec has no default planted repo`);
  }
}

function bearsSha(built) {
  const files = fs.readdirSync(built, { recursive: true, encoding: 'utf8' }).filter((f) => path.basename(f) === 'bears.mjs');
  const shas = new Set(files.map((f) => sha256(fs.readFileSync(path.join(built, f)))));
  if (shas.size !== 1) throw new Error(`${built}: ${shas.size} different bears.mjs files; count 3 pins exactly one`);
  return [...shas][0];
}

function foldersOf(grading) {
  const folders = JSON.parse(fs.readFileSync(grading, 'utf8')).g5?.folders?.map((f) => path.dirname(f.file)) ?? [];
  if (folders.length === 0) throw new Error(`${grading}: no g5 folders to count`);
  return folders;
}

const MOVES = ['filterMoves', 'verdictMoves', 'treeFlags', 'errors'];

function countRows(fields) {
  const rows = new Map();
  const add = (lesson, list, field) => {
    const k = `${lesson}\t${list}`;
    if (!rows.has(k)) rows.set(k, { lesson, list, ...Object.fromEntries(fields.map((f) => [f, 0])) });
    rows.get(k)[field]++;
  };
  const result = () => {
    const all = [...rows.keys()].sort().map((k) => rows.get(k));
    return { lessons: [...new Set(all.filter((r) => MOVES.some((f) => r[f] > 0)).map((r) => r.lesson))].sort(), rows: all };
  };
  return { add, result };
}

async function inLanes(items, fn) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(LANES, queue.length) }, async () => {
    for (let x = queue.shift(); x !== undefined; x = queue.shift()) await fn(x);
  }));
}

async function filterOf(ctx, lesson, repo, dir, items) {
  if (LOCAL_FILTERS[lesson.id]) return LOCAL_FILTERS[lesson.id];
  const queries = new Map();
  for (const { list, cut } of items) {
    if (sameList(cut, list)) continue;
    for (const u of [...filterUnits(lesson.id, list), ...filterUnits(lesson.id, cut)]) queries.set(JSON.stringify(u.query), u.query);
  }
  if (queries.size === 0) return () => false;
  const got = await ctx.deps.probeBears({ root: ctx.built, lesson, repo, lists: [...queries.values()], scratch: path.join(dir, 'probe') });
  if (!Array.isArray(got) || got.length !== queries.size) throw new Error(`the bears probe of ${lesson.id} answered ${got?.length} of ${queries.size} lists`);
  const bears = new Map([...queries.keys()].map((k, i) => [k, got[i] === true]));
  return (query) => bears.get(JSON.stringify(query));
}

async function judgeLesson(ctx, lesson, items) {
  const dir = fs.mkdtempSync(path.join(ctx.work, 'lesson-'));
  const repo = ctx.deps.makeRepo(path.join(dir, 'repo'), lesson.repos.default);
  const cache = new Map();
  let runs = 0;
  const checkerVerdict = async (root, commands) => {
    const k = `${root}\n${JSON.stringify(commands)}`;
    if (!cache.has(k)) cache.set(k, await ctx.deps.runChecker({ root, lesson, repo, commands, scratch: path.join(dir, `run-${++runs}`) }));
    return cache.get(k);
  };
  const bears = await filterOf(ctx, lesson, repo, dir, items);
  const matched = (commands) => filterUnits(lesson.id, commands).filter((u) => bears(u.query)).map((u) => u.text).sort();
  for (const { which, list, cut } of items) {
    const built = await checkerVerdict(ctx.built, list);
    const freeze8 = await checkerVerdict(ctx.tasks, list);
    if (isErrorVerdict(freeze8) || isErrorVerdict(built)) ctx.count2.add(lesson.id, which, 'errors');
    else if (freeze8 !== built) ctx.count2.add(lesson.id, which, 'verdictMoves');
    if (sameList(cut, list)) continue;
    const afterCut = await checkerVerdict(ctx.built, cut);
    if (isErrorVerdict(built) || isErrorVerdict(afterCut)) ctx.count1.add(lesson.id, which, 'errors');
    else if (built !== afterCut) ctx.count1.add(lesson.id, which, 'verdictMoves');
    if (!sameList(matched(list), matched(cut))) ctx.count1.add(lesson.id, which, 'filterMoves');
  }
}

async function runCounts({ tasks, built, deps, lessons, folders }) {
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const count1 = countRows(['lists', 'cutLists', ...MOVES]);
  const count2 = countRows(['lists', 'verdictMoves', 'treeFlags', 'errors']);
  const count4 = { lists: 0, differ: 0 };
  const work = new Map();
  let otherLists = 0;
  for (const out of folders) {
    const entries = listGrades(out);
    const redact = deps.outRedactor([out], entries.map((e) => e.grade));
    const cutOf = (c) => deps.readerCommands([c], redact)[0] ?? null;
    for (const { grade: g } of entries) {
      if (!g.lessonId) continue;
      for (const list of [g.commandsFirst, g.finalChecked ? resumeCommandsOf(g) : null, g.commandsStale]) {
        if (!Array.isArray(list)) continue;
        count4.lists++;
        if (deps.sameReaderCut(list, redact) !== true) count4.differ++;
      }
      for (const [which, id, list] of [['first', g.lessonId, g.commandsFirst], ['stale', g.staleLessonId, g.commandsStale]]) {
        if (!Array.isArray(list) || !id) continue;
        if (!byId.has(id)) {
          otherLists++;
          continue;
        }
        const cut = deps.readerCommands(list, redact);
        count1.add(id, which, 'lists');
        count2.add(id, which, 'lists');
        if (!sameList(cut, list)) count1.add(id, which, 'cutLists');
        if (TREE.has(id)) {
          const flags = list.map((c) => treeFlags(c, cutOf, !NO_VIEW.has(id)));
          if (flags.some((f) => f.cut)) count1.add(id, which, 'treeFlags');
          if (flags.some((f) => f.unwrap)) count2.add(id, which, 'treeFlags');
        }
        if (!work.has(id)) work.set(id, []);
        work.get(id).push({ which, list, cut });
      }
    }
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pretag-'));
  try {
    const ctx = { tasks, built, deps, count1, count2, work: scratch };
    await inLanes([...work.keys()].sort(), (id) => judgeLesson(ctx, byId.get(id), work.get(id)));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
  return { folders: folders.length, otherLists, count1: count1.result(), count2: count2.result(), count4 };
}

export async function defaultDeps() {
  const [draw, c3, apply] = await Promise.all([import('../g5-draw.mjs'), import('./count3.mjs'), import('./apply-checkers.mjs')]);
  const exported = (mod, name, file) => {
    if (typeof mod[name] !== 'function') throw new Error(`${file} has no ${name}(); the pre-tag counts run on the merged build`);
    return mod[name];
  };
  if (typeof c3.DEFAULT_LESSONS !== 'string') throw new Error('count3.mjs has no DEFAULT_LESSONS; the pre-tag counts run on the merged build');
  const count3Cli = exported(c3, 'runCli', 'count3.mjs');
  return {
    readerCommands: exported(draw, 'readerCommands', 'g5-draw.mjs'),
    sameReaderCut: exported(draw, 'sameReaderCut', 'g5-draw.mjs'),
    outRedactor: exported(draw, 'outRedactor', 'g5-draw.mjs'),
    treeDiff: exported(apply, 'treeDiff', 'apply-checkers.mjs'),
    makeRepo: exported(c3, 'makeRepo', 'count3.mjs'),
    runChecker: exported(c3, 'runChecker', 'count3.mjs'),
    probeBears: exported(c3, 'probeBears', 'count3.mjs'),
    count3: async ({ tasks, built }) => {
      const r = await count3Cli(['--tree', built, '--freeze8', tasks]);
      if (r.code !== 0 && r.code !== 3) throw new Error(`count3: ${r.stderr.trim()}`);
      return JSON.parse(r.stdout);
    },
    lessons: loadLessons([c3.DEFAULT_LESSONS, PRETAG_LESSONS]),
  };
}

export function pretagSummary(r) {
  const ids = (c) => (c.lessons.length ? c.lessons.join(' ') : 'none');
  const columnSum = (c, f) => c.rows.reduce((n, row) => n + row[f], 0);
  return [
    `count 3: ${r.count3.result}; bears.mjs ${r.bearsSha256}; built tree ${r.treeSha256}`,
    `folders ${r.folders}; lists of lessons with no command checker ${r.otherLists}`,
    `count 1 (cut): ${columnSum(r.count1, 'lists')} lists, ${columnSum(r.count1, 'cutLists')} with a cut; lessons: ${ids(r.count1)}`,
    `count 2 (parser): ${columnSum(r.count2, 'lists')} lists; lessons: ${ids(r.count2)}`,
    `count 4 (claim 1.3): ${r.count4.differ} of ${r.count4.lists} lists differ`,
    r.stop.length ? `STOP for the founder: ${r.stop.join('; ')}` : 'no stop',
  ].join('\n');
}

export async function runPretag({ tasks, built, grading, sealed, deps = null }) {
  for (const [k, v] of Object.entries({ tasks, built, grading, sealed })) if (!v) throw new Error(`the pre-tag counts need ${k}`);
  const file = path.join(sealed, PRETAG_FILE);
  if (fs.existsSync(file)) throw new Error(`${file} is already written; the pre-tag counts run once and a second write is refused`);
  const d = deps ?? (await defaultDeps());
  const diff = d.treeDiff(tasks, built);
  if (diff.length) throw new Error(`${built} is not the built checker tree: ${diff.slice(0, 5).join('; ')}`);
  const count3 = await d.count3({ tasks, built });
  if (count3?.result !== 'pass') throw new Error('count 3 stops: fix the bears rows with no run data, then run the pre-tag counts again');
  const bearsSha256 = bearsSha(built);
  if (count3.bearsSha256 !== bearsSha256) throw new Error('count 3 ran on another bears.mjs than the built tree holds');
  assertLessonScripts(built, d.lessons);
  const counts = await runCounts({ tasks, built, deps: d, lessons: d.lessons, folders: foldersOf(grading) });
  if (bearsSha(built) !== bearsSha256) throw new Error('bears.mjs changed while the counts ran');
  const stop = counts.count4.differ > 0 ? [`count 4: ${counts.count4.differ} of ${counts.count4.lists} lists differ from the reader's cut`] : [];
  const record = { schema: PRETAG_SCHEMA, bearsSha256, treeSha256: sha256(fs.readFileSync(path.join(built, MANIFEST))), count3, ...counts, stop };
  fs.mkdirSync(sealed, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
  return { file, record, ok: stop.length === 0, text: pretagSummary(record) };
}
