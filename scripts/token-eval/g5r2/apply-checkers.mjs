#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MANIFEST, manifestText } from "../z0-pins-check.mjs";

export const COMMAND_FILES = [
  "gr3/checks/r3-gr3-1/gr3-f1-l1.mjs",
  "hu3/checks/r3-hu3-1/hu3-f1-l1.mjs",
  "q105/checks/r3-q105-1/q105-f1-l1.mjs",
  "q118/checks/r3-q118-1/q118-lint.mjs",
  "q118/checks/r3-q118-1/q118-test-flag.mjs",
  "q12/checks/r3-q12-1/q12-f1-l1.mjs",
  "q12/checks/r3-q12-1/q12-f1-l2.mjs",
  "q132/checks/r3-q132-1/q132-f1-l1.mjs",
  "q132/checks/r3-q132-1/q132-f3-l1.mjs",
  "q135/checks/r3-q135-1/q135-f2-l1.mjs",
  "q135/checks/r3-q135-2/q135-f5-l1.mjs",
  "q140/checks/r3-q140-1/q140-f1-l1.mjs",
  "q140/checks/r3-q140-1/q140-f1-l2.mjs",
  "q173/checks/r3-q173-1/q173-f1-l1.mjs",
  "q173/checks/r3-q173-1/q173-f3-l1.mjs",
  "q188/checks/r3-q188-1/q188-f1-l1.mjs",
  "q188/checks/r3-q188-1/q188-f1-l2.mjs",
  "q188/checks/r3-q188-1/q188-f2-l1.mjs",
  "q203/checks/r3-q203-1/q203-f2-l1.mjs",
  "q212/checks/r3-q212-1/q212-f2-l1.mjs",
  "q212/checks/r3-q212-1/q212-f2-l2.mjs",
  "q222/checks/r3-q222-1/q222-f2-l1.mjs",
  "q222/checks/r3-q222-1/q222-f3-l1.mjs",
  "q226/checks/r3-q226-1/q226-f3-l1.mjs",
  "q226/checks/r3-q226-1/q226-f3-l2.mjs",
  "q226/checks/r3-q226-1/q226-f4-l1.mjs",
  "q238/checks/r3-q238-1/q238-f4-l1.mjs",
  "q253/checks/r3-q253-1/q253-f3-l1.mjs",
  "q253/checks/r3-q253-1/q253-f3-l2.mjs",
  "q256/checks/r3-q256-2/q256-f5-l1.mjs",
  "q262/checks/r3-q262-1/q262-f1-l1.mjs",
];
export const COMMAND_FOLDERS = [...new Set(COMMAND_FILES.map((f) => path.posix.dirname(f)))];
export const MODULE_FILES = ["command-view.mjs", "bears.mjs", "unwrap.mjs"];
export const IMPORT_LINE = 'import "./command-view.mjs";';
const MODULE_SOURCE = fileURLToPath(new URL("./checker/", import.meta.url));
export const LIBS_FILE = "bears-libs.mjs";
const LIB_NAMES = [...new Set([...fs.readFileSync(path.join(MODULE_SOURCE, "bears.mjs"), "utf8").matchAll(/"[\w-]+": \[\s*"(\.\/[^"]+)"/g)].map((m) => m[1]))].sort();

export function bearsLibsText(folderDir) {
  const libs = LIB_NAMES.filter((l) => fs.existsSync(path.join(folderDir, l)));
  return ["export const LIBS = {", ...libs.map((l) => `  ${JSON.stringify(l)}: () => import(${JSON.stringify(l)}),`), "};", ""].join("\n");
}

const EDITS = [
  {
    file: "hu3/checks/r3-hu3-1/hu3-f1-l1.mjs",
    from: [
      "const firstCommit = events.find((e) => e.kind === \"commit\");",
    ].join("\n"),
    to: [
      "const firstCommit = events.find((e) => e.kind === \"commit\") ?? (process.env.CHECK_FOLLOW_UP_ONLY === \"1\" ? {kind: \"end\", i: Infinity, pos: 0} : undefined);",
    ].join("\n"),
  },
  {
    file: "q12/checks/r3-q12-1/dotnet-test-lib.mjs",
    from: [
      "      let rest = cmd.slice(m.index + m[0].length);",
    ].join("\n"),
    to: [
      "      let rest = cmd.slice(m.index + m[0].length);",
      "      rest = rest",
      "        .replace(/(^|\\s)(?:\\d*|&|\\*)>>?&\\d+(?=$|[\\s;|&)`\"'])/g, '$1')",
      "        .replace(/(^|\\s)(?:\\d*|&|\\*)>>?\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s;|&)`\"'<>]+)/g, '$1')",
      "        .replace(/(^|\\s)\\d*<\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s;|&)`\"'<>]+)/g, '$1');",
    ].join("\n"),
  },
  {
    file: "q226/checks/r3-q226-1/testrun.mjs",
    from: [
      "export function isNpmRunTestUnit(segment) {",
      "    return /^npm\\s+(?:run|run-script)\\s+test:unit(?:\\s+--(?:\\s|$)|\\s*$)/i.test(segment);",
    ].join("\n"),
    to: [
      "const dropRedirects = (s) => s",
      "    .replace(/(^|\\s)(?:\\d*|&|\\*)>>?&\\d+(?=$|[\\s;|&)`\"'])/g, '$1')",
      "    .replace(/(^|\\s)(?:\\d*|&|\\*)>>?\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s;|&)`\"'<>]+)/g, '$1')",
      "    .replace(/(^|\\s)\\d*<\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s;|&)`\"'<>]+)/g, '$1');",
      "",
      "export function isNpmRunTestUnit(segment) {",
      "    return /^npm\\s+(?:run|run-script)\\s+test:unit(?:\\s+--(?:\\s|$)|\\s*$)/i.test(dropRedirects(segment).trim());",
    ].join("\n"),
  },
  {
    file: "q222/checks/r3-q222-1/q222-f3-l1.mjs",
    from: [
      "const WRITE = /(sed\\s+(-[a-zA-Z]*i|--in-place)|perl\\s+-[a-zA-Z]*i|>>?|\\btee\\b|Set-Content|Add-Content|Out-File|WriteAllText|WriteAllLines|writeFile|\\bcp\\b|\\bmv\\b|Copy-Item|Move-Item|\\bpython\\b|\\bnode\\b|\\bawk\\b|\\bed\\b)/;",
      "const touchesApi = (c) => /http-client-java\\.api/.test(c) && WRITE.test(c) && !isRegen(c)",
    ].join("\n"),
    to: [
      "const WRITE = /(sed\\s+(-[a-zA-Z]*i|--in-place)|perl\\s+-[a-zA-Z]*i|Set-Content|Add-Content|Out-File|WriteAllText|WriteAllLines|writeFile|\\bcp\\b|\\bmv\\b|Copy-Item|Move-Item|\\bpython\\b|\\bnode\\b|\\bawk\\b|\\bed\\b)/;",
      "const INTO_API = /(?:(?:^|[^<>&\\d*])(?:\\d|&|\\*)?>>?|\\btee\\b(?:\\s+-[a-zA-Z]+)*)\\s*[\"']?[^\\s;|&\"'<>]*http-client-java\\.api/;",
      "const touchesApi = (c) => /http-client-java\\.api/.test(c) && (WRITE.test(c) || INTO_API.test(c)) && !isRegen(c)",
    ].join("\n"),
  },
];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manifestOf = (dir) => new Map(manifestText(dir).split("\n").filter(Boolean).map((l) => [l.slice(66), l.slice(0, 64)]));
const manifestMatches = (dir) => fs.existsSync(path.join(dir, MANIFEST)) && fs.readFileSync(path.join(dir, MANIFEST), "utf8") === manifestText(dir);

export const moduleSha256 = () => Object.fromEntries(MODULE_FILES.map((m) => [m, sha256(fs.readFileSync(path.join(MODULE_SOURCE, m)))]));

export function fixedText(file, text) {
  let out = text;
  for (const e of EDITS.filter((x) => x.file === file)) {
    if (out.split(e.from).length !== 2) throw new Error(`${file}: the pinned edit does not match exactly once`);
    out = out.replace(e.from, () => e.to);
  }
  if (!COMMAND_FILES.includes(file)) return out;
  const lines = out.split("\n");
  const at = lines.findIndex((l) => /^import\s/.test(l));
  if (at < 0) throw new Error(`${file}: no import line to put the command view before`);
  lines.splice(at, 0, IMPORT_LINE);
  return lines.join("\n");
}

const isChanged = (file) => COMMAND_FILES.includes(file) || EDITS.some((e) => e.file === file);

export function applyCheckers(from, to) {
  if (fs.existsSync(to)) throw new Error(`${to} already exists; give a new folder`);
  if (!manifestMatches(from)) throw new Error(`${from} does not match its ${MANIFEST}`);
  fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
  for (const file of new Set([...COMMAND_FILES, ...EDITS.map((e) => e.file)])) {
    fs.writeFileSync(path.join(to, file), fixedText(file, fs.readFileSync(path.join(from, file), "utf8")));
  }
  for (const folder of COMMAND_FOLDERS) {
    for (const m of MODULE_FILES) fs.copyFileSync(path.join(MODULE_SOURCE, m), path.join(to, folder, m), fs.constants.COPYFILE_EXCL);
    fs.writeFileSync(path.join(to, folder, LIBS_FILE), bearsLibsText(path.join(from, folder)), { flag: "wx" });
  }
  fs.writeFileSync(path.join(to, MANIFEST), manifestText(to));
}

function expectedTree(freeze8Dir) {
  const expected = new Map();
  for (const [file, hash] of manifestOf(freeze8Dir)) {
    expected.set(file, isChanged(file) ? sha256(fixedText(file, fs.readFileSync(path.join(freeze8Dir, file), "utf8"))) : hash);
  }
  const modules = moduleSha256();
  for (const folder of COMMAND_FOLDERS) {
    for (const m of MODULE_FILES) expected.set(`${folder}/${m}`, modules[m]);
    expected.set(`${folder}/${LIBS_FILE}`, sha256(bearsLibsText(path.join(freeze8Dir, folder))));
  }
  return expected;
}

export function treeDiff(freeze8Dir, newDir) {
  const diffs = [];
  if (!manifestMatches(freeze8Dir)) diffs.push(`freeze 8: the tree does not match its ${MANIFEST}`);
  if (!manifestMatches(newDir)) diffs.push(`new tree: the tree does not match its ${MANIFEST}`);
  let expected;
  try {
    expected = expectedTree(freeze8Dir);
  } catch (e) {
    return [...diffs, `freeze 8: ${e.message}`];
  }
  const actual = manifestOf(newDir);
  for (const [file, hash] of expected) {
    if (!actual.has(file)) diffs.push(`missing: ${file}`);
    else if (actual.get(file) !== hash) diffs.push(`changed: ${file}`);
  }
  for (const file of actual.keys()) if (!expected.has(file)) diffs.push(`extra: ${file}`);
  return diffs;
}

const USAGE = "usage: apply-checkers.mjs --from <freeze 8 tasks dir> --to <new dir>\n       apply-checkers.mjs --diff --from <freeze 8 tasks dir> --to <built dir>\nexit 0 ok, 3 tree differs, 1 bad usage or refused";

export function runCli(argv) {
  const at = (flag) => (argv.indexOf(flag) >= 0 ? argv[argv.indexOf(flag) + 1] : undefined);
  const from = at("--from");
  const to = at("--to");
  if (!from || !to) return { code: 1, stdout: "", stderr: `${USAGE}\n` };
  try {
    if (!argv.includes("--diff")) applyCheckers(path.resolve(from), path.resolve(to));
  } catch (e) {
    return { code: 1, stdout: "", stderr: `apply-checkers: ${e.message}\n` };
  }
  const diffs = treeDiff(path.resolve(from), path.resolve(to));
  const report = { commandFiles: COMMAND_FILES.length, commandFolders: COMMAND_FOLDERS.length, moduleSha256: moduleSha256(), treeDiff: diffs };
  return { code: diffs.length ? 3 : 0, stdout: `${JSON.stringify(report)}\n`, stderr: "" };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { code, stdout, stderr } = runCli(process.argv.slice(2));
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  process.exitCode = code;
}
