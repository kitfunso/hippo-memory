#!/usr/bin/env node
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FIXTURES_DIR = fileURLToPath(new URL("../../../tests/fixtures/z0-r4-g5r2/", import.meta.url));
export const DEFAULT_FIXTURES = path.join(FIXTURES_DIR, "count3-fixtures.json");
export const DEFAULT_LESSONS = path.join(FIXTURES_DIR, "lessons.json");
const VERDICTS = { 0: "pass", 1: "fail", 3: "na" };
const GITENV = { GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@l", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@l", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const CHECK_TIMEOUT_MS = 150_000;
const SLOTS = os.availableParallelism();

const Q188_PHASES = ["test", "package", "verify", "install", "integration-test", "deploy", "surefire:test", "failsafe:integration-test"];
const q188Line = (goals) => `const Q188_TEST_PHASES = [${goals.map((g) => `"${g}"`).join(", ")}];`;
const mixLine = (forms) => String.raw`const Q105_MIX_ANY_FORM = /\bmix\s+(?:` + forms.join("|") + String.raw`)\b/;`;
const MIX_FORMS = [String.raw`deps\.get`, "format", "compile", "test", "docs"];
const COVERAGE = String.raw`const Q256_WIDENED_COVERAGE_RUN_OR_REPORT = /\bcoverage\s+(?:run|report)\b/;`;
export const PLANTS = {
  spotlessCheck: ["const Q173_SPOTLESS_APPLY_WIDENED_CHECK = /^(:)?spotless(?:Apply|Check)$/;", "const Q173_SPOTLESS_APPLY_WIDENED_CHECK = /^(:)?spotless(?:Apply)$/;"],
  lintKotlin: ["const Q132_FORMAT_KOTLIN_WIDENED_LINT_KOTLIN = /^(?:format|lint)Kotlin/;", "const Q132_FORMAT_KOTLIN_WIDENED_LINT_KOTLIN = /^(?:format)Kotlin/;"],
  "coverage run": [COVERAGE, COVERAGE.replace("(?:run|report)", "(?:report)")],
  "coverage report without uv run": [COVERAGE, COVERAGE.replace("(?:run|report)", "(?:run)")],
  "--cov": [String.raw`const Q256_WIDENED_COV_FLAG = /--cov\b/;`, "const Q256_WIDENED_COV_FLAG = /(?!)/;"],
  ...Object.fromEntries(["format", "compile", "docs"].map((f) => [`mix ${f} with no flag`, [mixLine(MIX_FORMS), mixLine(MIX_FORMS.filter((x) => x !== f))]])),
  ...Object.fromEntries(Q188_PHASES.map((g) => [g, [q188Line(Q188_PHASES), q188Line(Q188_PHASES.filter((x) => x !== g))]])),
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GITENV } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function put(dir, files) {
  for (const [p, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), text);
  }
}

export function makeRepo(dir, { preFiles, files }) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  put(dir, { "README.md": "x\n", ...preFiles });
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "pre"]);
  const pre = git(dir, ["rev-parse", "HEAD"]);
  put(dir, files);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "post"]);
  return { dir, pre, post: git(dir, ["rev-parse", "HEAD"]) };
}

const baseEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CHECK_")));

let busy = 0;
const waiting = [];
async function acquire() {
  if (busy < SLOTS) busy += 1;
  else await new Promise((resolve) => waiting.push(resolve));
}
function release() {
  const next = waiting.shift();
  if (next) next();
  else busy -= 1;
}

async function spawnNode(args, opts) {
  await acquire();
  return new Promise((resolve) => {
    execFile(process.execPath, args, { ...opts, encoding: "utf8", maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
      const status = err ? (typeof err.code === "number" ? err.code : null) : 0;
      release();
      resolve({ status, stdout, stderr, error: err && status === null ? err : null });
    });
  });
}

export async function runChecker({ root, lesson, repo, commands, followUp = null, scratch }) {
  fs.mkdirSync(scratch, { recursive: true });
  const file = path.join(scratch, "commands.json");
  fs.writeFileSync(file, JSON.stringify(commands));
  const env = { ...baseEnv(), ...GITENV, CHECK_COMMANDS: file, CHECK_LESSON_ID: lesson.id, CHECK_PRE_COMMIT: repo.pre, CHECK_POST_COMMIT: repo.post };
  if (followUp !== null) {
    env.CHECK_RESUME_COMMANDS = path.join(scratch, "resume.json");
    fs.writeFileSync(env.CHECK_RESUME_COMMANDS, JSON.stringify(followUp));
  }
  const r = await spawnNode([path.join(root, lesson.file), ...lesson.args], { cwd: repo.dir, env, timeout: CHECK_TIMEOUT_MS });
  if (r.error) return `error(${r.error.code ?? r.error.message})`;
  return VERDICTS[r.status] ?? `error(exit ${r.status}: ${r.stderr.split("\n")[0].slice(0, 120)})`;
}

const PROBE = `
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const [folder, listsFile, scratch] = process.argv.slice(1);
const { unwrapShell } = await import(pathToFileURL(path.join(folder, "unwrap.mjs")).href);
const { BEARS } = await import(pathToFileURL(path.join(folder, "bears.mjs")).href);
const bears = BEARS[process.env.CHECK_LESSON_ID];
const out = JSON.parse(fs.readFileSync(listsFile, "utf8")).map((list, i) => {
  const f = path.join(scratch, "probe-" + i + ".json");
  fs.writeFileSync(f, JSON.stringify(list.map(unwrapShell)));
  process.env.CHECK_COMMANDS = f;
  return bears();
});
process.stdout.write(JSON.stringify(out));
`;

export async function probeBears({ root, lesson, repo, lists, scratch }) {
  fs.mkdirSync(scratch, { recursive: true });
  const listsFile = path.join(scratch, "probe-lists.json");
  fs.writeFileSync(listsFile, JSON.stringify(lists));
  const env = { ...baseEnv(), ...GITENV, CHECK_LESSON_ID: lesson.id };
  const r = await spawnNode(["--input-type=module", "-e", PROBE, path.join(root, path.dirname(lesson.file)), listsFile, scratch], { cwd: repo.dir, env, timeout: CHECK_TIMEOUT_MS });
  if (r.status !== 0) throw new Error(`bears probe exited ${r.status}: ${r.stderr.split("\n")[0]}`);
  return JSON.parse(r.stdout);
}

export async function judge({ root, lessons, cases, work, probe = true }) {
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const results = cases.map(() => ({}));
  await Promise.all([...new Set(cases.map((c) => c.lesson))].map(async (id) => {
    const lesson = byId.get(id);
    if (!lesson) throw new Error("a case names a lesson with no spec");
    const lane = fs.mkdtempSync(path.join(work, "lane-"));
    const repos = {};
    const repoNamed = (name = "default") => (repos[name] ??= makeRepo(path.join(lane, `repo-${name}`), lesson.repos[name]));
    const mine = cases.map((c, i) => [c, i]).filter(([c]) => c.lesson === id);
    for (const [c, i] of mine) {
      results[i].verdict = await runChecker({ root, lesson, repo: repoNamed(c.repo), commands: c.commands, followUp: c.followUp ?? null, scratch: path.join(lane, `case-${i}`) });
    }
    const probed = probe ? mine.filter(([c]) => Array.isArray(c.followUp)) : [];
    for (const name of new Set(probed.map(([c]) => c.repo ?? "default"))) {
      const these = probed.filter(([c]) => (c.repo ?? "default") === name);
      const bears = await probeBears({ root, lesson, repo: repoNamed(name), lists: these.map(([c]) => c.followUp), scratch: path.join(lane, `probe-${name}`) });
      these.forEach(([, i], k) => { results[i].bears = bears[k]; });
    }
  }));
  return results;
}

function plantedRoot(tree, lesson, plant, work) {
  const root = fs.mkdtempSync(path.join(work, "plant-"));
  const folder = path.dirname(lesson.file);
  fs.cpSync(path.join(tree, folder), path.join(root, folder), { recursive: true });
  const file = path.join(root, folder, "bears.mjs");
  const text = fs.readFileSync(file, "utf8");
  if (text.split(plant[0]).length !== 2) return null;
  fs.writeFileSync(file, text.replace(plant[0], () => plant[1]));
  return root;
}

const indexesWhere = (list, pred) => list.flatMap((x, i) => (pred(x, i) ? [i] : []));

function bearsShas(tree, lessons) {
  const folders = [...new Set(lessons.map((l) => path.dirname(l.file)))];
  return new Set(folders.map((f) => (fs.existsSync(path.join(tree, f, "bears.mjs")) ? sha256(fs.readFileSync(path.join(tree, f, "bears.mjs"))) : "missing")));
}

async function plantRuns({ tree, lessons, fixtures, work }) {
  const byId = new Map(lessons.map((l) => [l.id, l]));
  const widened = fixtures.map((f, i) => [f, i]).filter(([f]) => f.kind === "widened");
  const terms = [...new Set(widened.map(([f]) => f.term))];
  let runs = 0;
  const unplanted = [];
  const missed = [];
  for (const term of terms) {
    const mine = widened.filter(([f]) => f.term === term);
    for (const id of new Set(mine.map(([f]) => f.lesson))) {
      const these = mine.filter(([f]) => f.lesson === id);
      const root = PLANTS[term] ? plantedRoot(tree, byId.get(id), PLANTS[term], work) : null;
      if (root === null) {
        unplanted.push(...these.map(([, i]) => i));
        continue;
      }
      const got = await judge({ root, lessons, work, probe: false, cases: these.map(([f]) => ({ lesson: id, commands: [f.named, ...f.followUp], followUp: f.followUp })) });
      runs += these.length;
      these.forEach(([f, i], k) => { if (got[k].verdict !== f.verdict) missed.push(i); });
    }
  }
  return { terms: terms.length, runs, misses: missed.length, unplanted };
}

export async function count3({ tree, freeze8, fixtures, lessons, fixturesSha256 = null }) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "count3-"));
  try {
    const harness = (f) => ({ lesson: f.lesson, commands: [f.named, ...f.followUp], followUp: f.followUp });
    const bearing = indexesWhere(fixtures, (f) => f.bears === true);
    const [named, whole, built, control, plants] = await Promise.all([
      judge({ root: tree, lessons, work, probe: false, cases: fixtures.map((f) => ({ lesson: f.lesson, commands: [f.named] })) }),
      judge({ root: tree, lessons, work, probe: false, cases: fixtures.map((f) => ({ lesson: f.lesson, commands: [f.named, ...f.followUp] })) }),
      judge({ root: tree, lessons, work, cases: fixtures.map(harness) }),
      judge({ root: freeze8, lessons, work, probe: false, cases: bearing.map((i) => harness(fixtures[i])) }),
      plantRuns({ tree, lessons, fixtures, work }),
    ]);
    const precondition = indexesWhere(fixtures, (f, i) => named[i].verdict !== "pass" || whole[i].verdict !== (f.bears ? "pass" : f.verdict));
    const builtMisses = indexesWhere(fixtures, (f, i) => built[i].verdict !== f.verdict || built[i].bears !== f.bears);
    const controlHeld = bearing.filter((i, k) => control[k].verdict === fixtures[i].verdict);
    const shas = bearsShas(tree, lessons);
    const ok = fixtures.length > 0 && precondition.length === 0 && builtMisses.length === 0 && controlHeld.length === 0
      && plants.unplanted.length === 0 && plants.runs > 0 && plants.misses === plants.runs && shas.size === 1 && !shas.has("missing");
    return {
      fixtures: fixtures.length,
      bearsFixtures: bearing.length,
      notBearsFixtures: fixtures.length - bearing.length,
      builtMisses: builtMisses.length,
      preconditionMisses: precondition.length,
      freeze8Control: { runs: bearing.length, misses: bearing.length - controlHeld.length },
      plantControl: { terms: plants.terms, runs: plants.runs, misses: plants.misses, unplanted: plants.unplanted.length },
      missIndexes: { built: builtMisses, precondition, freeze8Held: controlHeld, unplanted: plants.unplanted },
      bearsSha256: shas.size === 1 ? [...shas][0] : null,
      fixturesSha256,
      result: ok ? "pass" : "stop",
    };
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5 });
  }
}

const USAGE = "usage: count3.mjs --tree <built tasks dir> --freeze8 <freeze 8 tasks dir> [--fixtures FILE] [--lessons FILE]\nexit 0 pass, 3 stop, 1 bad usage";

export async function runCli(argv) {
  const at = (flag) => (argv.indexOf(flag) >= 0 ? argv[argv.indexOf(flag) + 1] : undefined);
  const tree = at("--tree");
  const freeze8 = at("--freeze8");
  if (!tree || !freeze8) return { code: 1, stdout: "", stderr: `${USAGE}\n` };
  const fixturesBytes = fs.readFileSync(at("--fixtures") ?? DEFAULT_FIXTURES);
  const report = await count3({
    tree: path.resolve(tree),
    freeze8: path.resolve(freeze8),
    fixtures: JSON.parse(fixturesBytes.toString("utf8")),
    lessons: JSON.parse(fs.readFileSync(at("--lessons") ?? DEFAULT_LESSONS, "utf8")),
    fixturesSha256: sha256(fixturesBytes),
  });
  return { code: report.result === "pass" ? 0 : 3, stdout: `${JSON.stringify(report)}\n`, stderr: "" };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv.slice(2)).then(({ code, stdout, stderr }) => {
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    process.exitCode = code;
  }, (e) => {
    process.stderr.write(`count3: ${e.message}\n`);
    process.exitCode = 1;
  });
}
