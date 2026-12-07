// Checker for: test endpoint classes are defined inline at the top of test files,
// before `describe` blocks, and named with an `Endpoint` suffix.
// Exit 0 = follows, 1 = breaks, 3 = no new endpoint class was added to a test file.
import { execFileSync } from "node:child_process";

const pre = process.env.CHECK_PRE_COMMIT;
const post = process.env.CHECK_POST_COMMIT;
if (!pre || !post) {
  console.error("CHECK_PRE_COMMIT and CHECK_POST_COMMIT are required");
  process.exit(2);
}

const git = (args, input) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, input });

const TEST_FILE = /\.(test|spec)(-d)?\.[cm]?[jt]sx?$/;

// 1. Added line numbers per changed test file.
const diff = git(["-c", "core.quotepath=off", "diff", "-U0", "--no-color", "--no-ext-diff", "--diff-filter=AMR", pre, post]);
const added = new Map();
let current = null;
for (const line of diff.split("\n")) {
  if (line.startsWith("+++ ")) {
    const p = line.slice(4).trim();
    current = p === "/dev/null" ? null : p.replace(/^b\//, "");
    if (current && !TEST_FILE.test(current)) current = null;
    if (current && !added.has(current)) added.set(current, new Set());
    continue;
  }
  const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (m && current) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    for (let i = 0; i < count; i++) added.get(current).add(start + i);
  }
}

if (added.size === 0) {
  console.log("not applicable: no test file changed");
  process.exit(3);
}

// 2. Read all post versions with one git process.
const files = [...added.keys()];
const batch = execFileSync("git", ["cat-file", "--batch"], {
  input: files.map((f) => `${post}:${f}\n`).join(""),
  maxBuffer: 256 * 1024 * 1024,
});
const contents = new Map();
let off = 0;
for (const f of files) {
  const nl = batch.indexOf(10, off);
  const header = batch.subarray(off, nl).toString("utf8");
  off = nl + 1;
  if (header.endsWith("missing")) continue;
  const size = Number(header.split(" ")[2]);
  contents.set(f, batch.subarray(off, off + size).toString("utf8"));
  off += size + 1;
}

const CLASS_RE = /^(\s*)(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)(?:\s*<[^{]*?>)?\s+extends\s+([A-Za-z_$][\w$.]*)/;
const DESCRIBE_RE = /^describe(?:\.[A-Za-z]+)*\s*\(/;

const problems = [];
let newEndpointClasses = 0;
for (const [file, text] of contents) {
  const lines = text.split(/\r?\n/);
  const classes = [];
  let firstDescribe = null;
  lines.forEach((l, i) => {
    const m = CLASS_RE.exec(l);
    if (m) classes.push({ line: i + 1, indent: m[1], name: m[2], base: m[3] });
    if (firstDescribe === null && DESCRIBE_RE.test(l)) firstDescribe = i + 1;
  });
  // Endpoint classes: extend OpenAPIRoute or a *Endpoint class, or (transitively) another endpoint class in the file.
  const endpointNames = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of classes) {
      if (endpointNames.has(c.name)) continue;
      const base = c.base.split(".").pop();
      if (base === "OpenAPIRoute" || /Endpoint$/.test(base) || endpointNames.has(base)) {
        endpointNames.add(c.name);
        changed = true;
      }
    }
  }
  const addedLines = added.get(file);
  for (const c of classes) {
    if (!endpointNames.has(c.name) || !addedLines.has(c.line)) continue;
    newEndpointClasses++;
    if (c.indent.length > 0) problems.push(`${file}:${c.line} ${c.name} is nested, not defined at the top level`);
    else if (firstDescribe !== null && c.line > firstDescribe)
      problems.push(`${file}:${c.line} ${c.name} is defined after the first describe block (line ${firstDescribe})`);
    if (!/Endpoint$/.test(c.name)) problems.push(`${file}:${c.line} ${c.name} does not end with "Endpoint"`);
  }
}

if (newEndpointClasses === 0) {
  console.log("not applicable: no new endpoint class added in a test file");
  process.exit(3);
}
if (problems.length) {
  console.log(problems.join("\n"));
  process.exit(1);
}
console.log(`ok: ${newEndpointClasses} new endpoint class(es) at the top of their test files`);
process.exit(0);
