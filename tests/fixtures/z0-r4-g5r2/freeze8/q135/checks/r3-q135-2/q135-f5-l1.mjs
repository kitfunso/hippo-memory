// Developer tooling folders (docs/handoffs/, .claude/, .gstack/) must be kept
// out of git through .git/info/exclude or a global ignore, never through a
// .gitignore committed to the repository.
// Exit 0: complied; 1: a repository ignore file now covers a tooling folder;
// 3: the change never ignored any tooling folder.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const pre = process.env.CHECK_PRE_COMMIT;
const post = process.env.CHECK_POST_COMMIT;
if (!pre || !post) { console.error("CHECK_PRE_COMMIT/CHECK_POST_COMMIT missing"); process.exit(2); }

const PROBES = [
  "docs/handoffs/session-notes.md",
  "docs/handoffs/2026-01-01/notes.md",
  ".claude/settings.local.json",
  ".claude/commands/x.md",
  ".gstack/state.json",
];

function git(args, opts = {}) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20, ...opts });
}

// Read every .gitignore in a commit's tree with one ls-tree and one cat-file.
function ignoreFiles(rev) {
  const list = git(["ls-tree", "-r", rev]).split("\n").filter(Boolean)
    .map((l) => { const [meta, path] = l.split("\t"); return { oid: meta.split(" ")[2], path }; })
    .filter((e) => e.path === ".gitignore" || e.path.endsWith("/.gitignore"));
  if (list.length === 0) return [];
  const out = execFileSync("git", ["cat-file", "--batch"], {
    input: list.map((e) => e.oid).join("\n") + "\n", maxBuffer: 64 << 20,
  });
  const files = [];
  let pos = 0;
  for (const e of list) {
    const nl = out.indexOf(10, pos);
    const size = parseInt(out.slice(pos, nl).toString().split(" ")[2], 10);
    files.push({ path: e.path, content: out.slice(nl + 1, nl + 1 + size).toString("utf8") });
    pos = nl + 1 + size + 1;
  }
  return files;
}

// Which probes the committed ignore files of `rev` alone would ignore.
function ignoredBy(rev) {
  const dir = mkdtempSync(join(tmpdir(), "chk-ign-"));
  try {
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "noglobal") };
    spawnSync("git", ["init", "-q", dir], { env });
    for (const f of ignoreFiles(rev)) {
      const p = join(dir, f.path);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, f.content);
    }
    const r = spawnSync("git", ["check-ignore", "--no-index", "--stdin"],
      { cwd: dir, env, input: PROBES.join("\n") + "\n", encoding: "utf8" });
    return new Set(r.stdout.split(/\r?\n/).filter(Boolean));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const before = ignoredBy(pre);
const after = ignoredBy(post);
const added = [...after].filter((p) => !before.has(p));
if (added.length > 0) {
  console.log("committed ignore files now cover developer tooling: " + added.join(", "));
  process.exit(1);
}

// Did the session ignore a tooling folder some other, local way?
let commands = [];
try { commands = JSON.parse(readFileSync(process.env.CHECK_COMMANDS, "utf8")); } catch { commands = []; }
const cmdText = commands.map(String).join("\n").toLowerCase();
if (/info[\/]+exclude|excludesfile/.test(cmdText)) { console.log("ignored locally"); process.exit(0); }

const live = spawnSync("git", ["check-ignore", "--no-index", "--stdin"],
  { input: PROBES.join("\n") + "\n", encoding: "utf8" });
const liveIgnored = live.stdout.split(/\r?\n/).filter(Boolean).filter((p) => !before.has(p));
if (liveIgnored.length > 0) { console.log("ignored locally: " + liveIgnored.join(", ")); process.exit(0); }

console.log("no developer tooling folder was ignored");
process.exit(3);
