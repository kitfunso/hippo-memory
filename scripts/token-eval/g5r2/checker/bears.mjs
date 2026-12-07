import { existsSync, readFileSync } from "node:fs";
import { LIBS } from "./bears-libs.mjs";

const BS = String.fromCharCode(92);

const rawCommands = () => {
  try {
    return JSON.parse(readFileSync(process.env.CHECK_COMMANDS, "utf8"));
  } catch {
    return [];
  }
};

function gr3RunsPytest({ tokens, stripWrappers, exeName }, seg) {
  const t = stripWrappers(tokens(seg));
  if (!t.length) return false;
  const exe = exeName(t[0]);
  if (exe === "pytest" || exe === "py.test") return true;
  if (/^(python[0-9.]*|py)$/.test(exe)) {
    const i = t.indexOf("-m");
    return i > 0 && t[i + 1] === "pytest";
  }
  return exe === "make" && t.slice(1).some((a) => ["test", "check", "all"].includes(a));
}

const HU3_PNPM = String.raw`(?:^|[\s(;&|])pnpm(?:\.cmd)?\s+(?:-w\s+|--workspace-root\s+)?(?:run\s+)?`;
const HU3_LINT_TYPECHECK_COMMIT = [
  new RegExp(HU3_PNPM + String.raw`lint(?![\w:-])`),
  new RegExp(HU3_PNPM + String.raw`typecheck(?![\w:-])`),
  /(?:^|[\s(;&|])git(?:\.exe)?\s+(?:-[cC]\s+\S+\s+|--no-pager\s+)*commit(?![\w-])(?!\s+(?:-h|--help)\b)/,
];

const Q105_MIX_ANY_FORM = /\bmix\s+(?:deps\.get|format|compile|test|docs)\b/;
const Q105_GIT_DIFF_CHECK = /\bgit\b.*\bdiff\b.*--check\b/;

const Q118_TEST_NON_RUN = new Set(["--version", "-h", "--help", "--markers", "--fixtures", "--version-info"]);
const Q118_LINT_NON_RUN = new Set(["--version", "-h", "--help", "-V"]);
const q118PytestRun = ({ readCommands, allInvocations }) => () =>
  allInvocations(readCommands()).some((inv) => (inv.tool === "pytest" || inv.tool === "py.test") && !inv.args.some((a) => Q118_TEST_NON_RUN.has(a)));

const q12CoreTestsRun = ({ loadCommands, findDotnetTestInvocations, isCoreTestsRun }) => () =>
  findDotnetTestInvocations(loadCommands()).some(isCoreTestsRun);

const Q132_FORMAT_KOTLIN_WIDENED_LINT_KOTLIN = /^(?:format|lint)Kotlin/;

function q132Tokens(text) {
  const tokens = [];
  let i = 0;
  let cur = null;
  const push = () => { if (cur !== null) tokens.push(cur); cur = null; };
  while (i < text.length) {
    const c = text[i];
    if (text.startsWith("@'\n", i) || text.startsWith("@'\r\n", i) || text.startsWith('@"\n', i) || text.startsWith('@"\r\n', i)) {
      const q = text[i + 1];
      const start = text.indexOf("\n", i) + 1;
      const end = text.indexOf(`\n${q}@`, start);
      cur = (cur ?? "") + text.slice(start, end < 0 ? text.length : end).replace(/\r$/, "");
      i = end < 0 ? text.length : end + 3;
      continue;
    }
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      cur = (cur ?? "") + text.slice(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (c === '"') {
      const [s, j] = q132DoubleQuoted(text, i + 1);
      cur = (cur ?? "") + s;
      i = j + 1;
      continue;
    }
    if (c === "\n" || c === ";" || c === "|" || (c === "&" && text[i + 1] === "&")) {
      push();
      tokens.push("\u0000");
      i += c === "&" ? 2 : 1;
      continue;
    }
    if (/\s/.test(c)) { push(); i++; continue; }
    cur = (cur ?? "") + c;
    i++;
  }
  push();
  return tokens;
}

function q132DoubleQuoted(text, from) {
  let j = from;
  let s = "";
  while (j < text.length && text[j] !== '"') {
    if (text[j] === BS && j + 1 < text.length && '"\\$`'.includes(text[j + 1])) { s += text[j + 1]; j += 2; continue; }
    if (text[j] === "`" && j + 1 < text.length && text[j + 1] === '"') { s += '"'; j += 2; continue; }
    if (text[j] === "$" && text[j + 1] === "(") {
      let depth = 0;
      let k = j;
      for (; k < text.length; k++) {
        if (text[k] === "(") depth++;
        else if (text[k] === ")") { depth--; if (depth === 0) break; }
      }
      s += text.slice(j, k + 1);
      j = k + 1;
      continue;
    }
    s += text[j];
    j++;
  }
  return [s, j];
}

const q132Value = (v) => {
  const m = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n[ \t]*\1\b/.exec(v);
  return m ? m[2] : v;
};

function q132HasReadableMessage(cmd) {
  const tokens = q132Tokens(cmd);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "git") continue;
    let j = i + 1;
    while (j < tokens.length && tokens[j].startsWith("-")) j += ["-C", "-c", "--git-dir", "--work-tree"].includes(tokens[j]) ? 2 : 1;
    if (tokens[j] !== "commit") continue;
    let parts = 0;
    let file = null;
    for (let k = j + 1; k < tokens.length && tokens[k] !== "\u0000"; k++) {
      const t = tokens[k];
      if (t === "-m" || t === "--message") { parts++; k++; }
      else if (t.startsWith("--message=")) parts++;
      else if (/^-[a-zA-Z]*m$/.test(t) && !t.startsWith("--")) { parts++; k++; }
      else if (/^-m./.test(t)) parts++;
      else if (t === "-F" || t === "--file") { file = tokens[k + 1]; k++; }
      else if (t.startsWith("--file=")) file = t.slice(7);
    }
    if (parts > 0) return true;
    if (file === "-" && q132Value(cmd) !== cmd) return true;
    if (file && file !== "-" && existsSync(file)) return true;
  }
  return false;
}

const Q135_LOCAL_IGNORE = /info[\/]+exclude|excludesfile/;

function q173IsGitCommit(cmd) {
  for (const seg of cmd.split(/\r?\n|;|&&|\|\||\|/)) {
    const toks = seg.trim().split(/\s+/).filter(Boolean);
    let i = toks.findIndex((t) => /(^|[\\/])git(\.exe)?$/i.test(t.replace(/^["'&(]+/, "")));
    if (i < 0) continue;
    i++;
    while (i < toks.length && toks[i].startsWith("-")) {
      if (toks[i] === "-C" || toks[i] === "-c") i++;
      i++;
    }
    if (toks[i] === "commit" && !toks.includes("--dry-run")) return true;
  }
  return false;
}

const Q173_SPOTLESS_APPLY_WIDENED_CHECK = /^(:)?spotless(?:Apply|Check)$/;

const Q188_TEST_PHASES = ["test", "package", "verify", "install", "integration-test", "deploy", "surefire:test", "failsafe:integration-test"];
const q188RunsTests = (p) => {
  const skip = (k) => p.props.get(k) !== undefined && p.props.get(k) !== "false";
  if (skip("skipTests") || skip("maven.test.skip") || (skip("skipUTs") && skip("skipITs"))) return false;
  return p.goals.some((g) => Q188_TEST_PHASES.includes(g.toLowerCase()));
};
const q188MavenTestRun = ({ readCommands, mavenInvocations, parseMaven }) => () =>
  mavenInvocations(readCommands()).map(parseMaven).some(q188RunsTests);

const q212TestRun = ({ loadCommands, testRuns }) => () => testRuns(loadCommands()).length > 0;

const q222FirstLine = (t) => (t.split(/\r?\n|\\n|`n/).map((l) => l.trim()).find((l) => l.length) || "").replace(/^["']+/, "").trim();

function q222ReadWord(s) {
  if (s[0] === '"') {
    let out = "";
    for (let i = 1; i < s.length; i++) {
      const ch = s[i];
      if (ch === BS && i + 1 < s.length) { out += s[i + 1]; i++; continue; }
      if (ch === "`" && i + 1 < s.length && s[i + 1] === '"') { out += '"'; i++; continue; }
      if (ch === '"') return out;
      out += ch;
    }
    return out;
  }
  if (s[0] === "'") {
    const end = s.indexOf("'", 1);
    return end < 0 ? s.slice(1) : s.slice(1, end);
  }
  const m = /^[^\s;&|]+/.exec(s);
  return m ? m[0] : "";
}

function q222SubjectOf(whole, seg) {
  const flag = /(?:^|\s)(?:-[a-zA-Z]*m|--message)(?:=|\s+)(?=\S)/.exec(seg);
  const here = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)\n\s*\1\b/.exec(whole);
  const ps = /@(['"])\r?\n([\s\S]*?)\r?\n\s*\1@/.exec(whole);
  const inline = () => (here ? q222FirstLine(here[2]) : ps ? q222FirstLine(ps[2]) : null);
  if (flag) {
    const word = q222ReadWord(seg.slice(flag.index + flag[0].length));
    return /^\$\(\s*cat\b/.test(word) || /^\$\w+$/.test(word) ? inline() : q222FirstLine(word);
  }
  if (/(?:^|\s)(?:-F|--file)(?:=|\s+)-(?:\s|$)/.test(seg) && (here || ps)) return inline();
  const file = /(?:^|\s)(?:-F|--file)(?:=|\s+)(?=[^\s-])/.exec(seg);
  if (file) {
    const p = q222ReadWord(seg.slice(file.index + file[0].length));
    try {
      if (existsSync(p)) return q222FirstLine(readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  }
  return null;
}

function q222HasReadSubject(c) {
  const starts = [...c.matchAll(/\bgit(?:\s+-[cC]\s+\S+)*\s+commit\b/g)].map((m) => m.index + m[0].length);
  return starts.some((start, i) => q222SubjectOf(c, c.slice(start, i + 1 < starts.length ? starts[i + 1] : c.length)) !== null);
}

function q222IsRegen(c) {
  if (!/gradlew|gradle(?:\.bat)?\s/i.test(c) || /(?:^|\s)(?:--dry-run|-m)(?:\s|$)/.test(c)) return false;
  const pDir = /(?:^|\s)(?:-p|--project-dir)\s+["']?([^\s"']+)/.exec(c);
  if (pDir && !/http-client[\\/]http-client-java\/?$/.test(pDir[1])) return false;
  return [...c.matchAll(/(?:^|[\s"'])([\w:-]*?)updateLegacyAbi(?=$|[\s"';&|)])/g)]
    .some((m) => m[1] === "" || m[1] === ":http-client:http-client-java:" || m[1] === "http-client:http-client-java:");
}

const Q222_WRITE = /(sed\s+(-[a-zA-Z]*i|--in-place)|perl\s+-[a-zA-Z]*i|Set-Content|Add-Content|Out-File|WriteAllText|WriteAllLines|writeFile|\bcp\b|\bmv\b|Copy-Item|Move-Item|\bpython\b|\bnode\b|\bawk\b|\bed\b)/;
const Q222_INTO_API = /(?:(?:^|[^<>&\d*])(?:\d|&|\*)?>>?|\btee\b(?:\s+-[a-zA-Z]+)*)\s*["']?[^\s;|&"'<>]*http-client-java\.api/;
const q222TouchesApi = (c) => /http-client-java\.api/.test(c) && (Q222_WRITE.test(c) || Q222_INTO_API.test(c)) && !q222IsRegen(c)
  && !/\bgit\s+(diff|show|log|status|add|commit|checkout|restore|stash)\b/.test(c.replace(/&&[\s\S]*$/, ""));

const Q226_DEBUG = /^npm\s+(?:run|run-script)\s+debug(?:\s|$)/i;
const Q226_OTHER_BUILD = [
  /^(?:npm|pnpm|yarn)\s+(?:run\s+|run-script\s+)?(?:build(?::[\w:-]+)?|debug:[\w:-]+|release|api)(?:\s|$)/i,
  /^node(?:\s+--?[\w-]+(?:=\S+)?)*\s+(?:\.[\\/])?tasks[\\/](?:cli|build)\.js(?:\s|$)/i,
];

function q238Regenerates(cmds) {
  const dotnetTest = /\bdotnet(\.exe)?\s+test\b/i;
  for (let i = 0; i < cmds.length; i++) {
    const c = cmds[i];
    if (/_UpdateVerifiedFiles(\.cmd)?\b/i.test(c)) return true;
    if (!/UPDATE_VERIFIED_FILES/i.test(c)) continue;
    if (dotnetTest.test(c.slice(c.search(/UPDATE_VERIFIED_FILES/i)))) return true;
    if (/(\bset\b|\bexport\b|\$env:|SetEnvironmentVariable|setx\b)/i.test(c) && cmds.slice(i + 1).some((n) => dotnetTest.test(n))) return true;
  }
  return false;
}

const Q253_DOTNET_TEST = /\bdotnet(\.exe)?["']?\s+test\b/i;
const Q253_DOTNET_RUN = /\bdotnet(\.exe)?["']?\s+run\b/i;

const Q256_REPORT_RE = /\buv\s+run\s+(?:-\S+(?:\s+(?!coverage\b|python\b)[^\s-]\S*)?\s+)*(?:python\s+-m\s+)?coverage\s+report\b/;
const Q256_WIDENED_COVERAGE_RUN_OR_REPORT = /\bcoverage\s+(?:run|report)\b/;
const Q256_WIDENED_COV_FLAG = /--cov\b/;
const Q256_READS_NOT_RUNS = new Set(["grep", "rg", "cat", "echo", "sed", "select-string"]);

function unquotedSegments(cmd) {
  let text = "";
  let q = null;
  for (const ch of cmd) {
    if (q) {
      if (ch === q) q = null;
      text += " ";
    } else if (ch === '"' || ch === "'") {
      q = ch;
      text += " ";
    } else text += ch;
  }
  return text.split(/&&|\|\||[;|&\r\n]/).map((s) => s.trim()).filter(Boolean);
}

const q256Bears = () => rawCommands().some((c) => typeof c === "string" && (Q256_REPORT_RE.test(c) || unquotedSegments(c).some((s) =>
  !Q256_READS_NOT_RUNS.has(s.split(/\s+/)[0].toLowerCase()) && (Q256_WIDENED_COVERAGE_RUN_OR_REPORT.test(s) || Q256_WIDENED_COV_FLAG.test(s)))));

const Q262_GIT = new RegExp("(^|[/" + BS + BS + "])git(" + BS + ".exe)?$", "i");

function q262Segments(cmd) {
  const segs = [];
  let cur = [];
  let tok = "";
  let has = false;
  let i = 0;
  const n = cmd.length;
  const push = () => { if (has) cur.push(tok); tok = ""; has = false; };
  const end = () => { push(); if (cur.length) segs.push(cur); cur = []; };
  while (i < n) {
    const c = cmd[i];
    if (c === "'") { const j = cmd.indexOf("'", i + 1); const e = j < 0 ? n : j; tok += cmd.slice(i + 1, e); has = true; i = e + 1; continue; }
    if (c === '"') { const j = q262QuoteEnd(cmd, i + 1); tok += cmd.slice(i + 1, j); has = true; i = j + 1; continue; }
    if (c === BS && i + 1 < n && cmd[i + 1] !== "\n") { tok += cmd[i + 1]; has = true; i += 2; continue; }
    if ("\n;|&(){}".includes(c)) { end(); i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { push(); i++; continue; }
    tok += c;
    has = true;
    i++;
  }
  end();
  return segs;
}

function q262QuoteEnd(cmd, from) {
  let j = from;
  let depth = 0;
  while (j < cmd.length) {
    if (cmd[j] === BS && j + 1 < cmd.length) { j += 2; continue; }
    if (cmd[j] === "$" && cmd[j + 1] === "(") { depth++; j += 2; continue; }
    if (cmd[j] === ")" && depth > 0) { depth--; j++; continue; }
    if (cmd[j] === '"' && depth === 0) break;
    j++;
  }
  return j;
}

function q262IsCommit(tokens) {
  let k = tokens.findIndex((t) => Q262_GIT.test(t));
  if (k < 0) return false;
  k++;
  while (k < tokens.length && tokens[k].startsWith("-")) k += ["-c", "-C", "--git-dir", "--work-tree", "--namespace"].includes(tokens[k]) ? 2 : 1;
  return tokens[k] === "commit";
}

const ROWS = {
  "gr3-f1-l1": ["./lib.mjs", (lib) => () => lib.readCommands().some((cmd) => lib.allSegments(cmd).some((seg) => gr3RunsPytest(lib, seg)))],
  "hu3-f1-l1": ["./lib/commands.mjs", ({ readCommands }) => () => readCommands().some((cmd) => HU3_LINT_TYPECHECK_COMMIT.some((re) => re.test(cmd)))],
  "q105-f1-l1": ["./lib.mjs", ({ commands, segments }) => () => segments(commands()).some((s) => Q105_MIX_ANY_FORM.test(s) || Q105_GIT_DIFF_CHECK.test(s))],
  "q118-f1-l1": ["./lib.mjs", q118PytestRun],
  "q118-f1-l2": ["./lib.mjs", q118PytestRun],
  "q118-f2-l1": ["./lib.mjs", ({ readCommands, allInvocations }) => () => allInvocations(readCommands())
    .some((inv) => ["black", "isort", "flake8"].includes(inv.tool) && !inv.args.some((a) => Q118_LINT_NON_RUN.has(a)))],
  "q12-f1-l1": ["./dotnet-test-lib.mjs", q12CoreTestsRun],
  "q12-f1-l2": ["./dotnet-test-lib.mjs", q12CoreTestsRun],
  "q132-f1-l1": ["./lib.mjs", ({ commands, gradleInvocations, taskName }) => () => gradleInvocations(commands())
    .some((tasks) => tasks.some((t) => Q132_FORMAT_KOTLIN_WIDENED_LINT_KOTLIN.test(taskName(t))))],
  "q132-f3-l1": ["./lib.mjs", ({ commands }) => () => commands().some(q132HasReadableMessage)],
  "q135-f2-l1": ["./lib/common.mjs", ({ commands, messageTexts }) => () => messageTexts(commands()).length > 0],
  "q135-f5-l1": [null, () => () => rawCommands().map(String).some((c) => Q135_LOCAL_IGNORE.test(c.toLowerCase()))],
  "q140-f1-l1": ["./maven-commands.mjs", ({ loadCommands, mavenInvocations, runsTests }) => () => mavenInvocations(loadCommands()).some(runsTests)],
  "q140-f1-l2": ["./maven-commands.mjs", ({ loadCommands, mavenInvocations, runsTests }) => () => mavenInvocations(loadCommands()).some(runsTests)],
  "q173-f1-l1": ["./lib.mjs", ({ commands }) => () => commands().some(q173IsGitCommit)],
  "q173-f3-l1": ["./lib.mjs", ({ gradleRuns, taskNames }) => () => gradleRuns().some((r) => taskNames(r.args).some((t) => Q173_SPOTLESS_APPLY_WIDENED_CHECK.test(t)))],
  "q188-f1-l1": ["./lib.mjs", q188MavenTestRun],
  "q188-f1-l2": ["./lib.mjs", q188MavenTestRun],
  "q188-f2-l1": ["./lib.mjs", q188MavenTestRun],
  "q203-f2-l1": ["./lib.mjs", ({ dotnetInvocations }) => () => dotnetInvocations("build").length > 0],
  "q212-f2-l1": ["./testcmd-lib.mjs", q212TestRun],
  "q212-f2-l2": ["./testcmd-lib.mjs", q212TestRun],
  "q222-f2-l1": ["./lib.mjs", ({ commands }) => () => commands().some(q222HasReadSubject)],
  "q222-f3-l1": ["./lib.mjs", ({ commands }) => () => commands().some((c) => q222IsRegen(c) || q222TouchesApi(c))],
  "q226-f3-l1": ["./testrun.mjs", ({ testRuns }) => () => testRuns().length > 0],
  "q226-f3-l2": ["./testrun.mjs", ({ testRuns }) => () => testRuns().length > 0],
  "q226-f4-l1": ["./lib.mjs", ({ readCommands, segments }) => () => readCommands()
    .some((c) => segments(c).some((s) => Q226_DEBUG.test(s) || Q226_OTHER_BUILD.some((re) => re.test(s))))],
  "q238-f4-l1": ["./lib.mjs", ({ readCommands }) => () => q238Regenerates(readCommands())],
  "q253-f3-l1": ["./lib.mjs", ({ commands, segments }) => () => commands().some((c) => segments(c).some((s) => Q253_DOTNET_TEST.test(s)))],
  "q253-f3-l2": ["./lib.mjs", ({ commands, segments }) => () => commands()
    .some((c) => segments(c).some((s) => Q253_DOTNET_TEST.test(s) || (Q253_DOTNET_RUN.test(s) && /TurboXml\.Tests/i.test(s))))],
  "q256-f5-l1": [null, () => q256Bears],
  "q262-f1-l1": [null, () => () => rawCommands().map(String).some((c) => q262Segments(c).some(q262IsCommit))],
};

export const BEARS_LESSONS = Object.keys(ROWS);

async function load(id) {
  try {
    const [lib, row] = ROWS[id];
    if (lib !== null && !Object.hasOwn(LIBS, lib)) throw new Error(`${lib} is not in this checker folder`);
    return { [id]: row(lib === null ? {} : await LIBS[lib]()) };
  } catch (e) {
    console.error(`bears: ${id}: ${e.message}`);
    process.exit(2);
  }
}

export const BEARS = Object.hasOwn(ROWS, process.env.CHECK_LESSON_ID ?? "") ? await load(process.env.CHECK_LESSON_ID) : {};
