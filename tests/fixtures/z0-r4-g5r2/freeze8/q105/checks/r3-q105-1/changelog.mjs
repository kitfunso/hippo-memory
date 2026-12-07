import { refs, changedFiles, addedLines, show } from "./lib.mjs";

// mode "unreleased": every added CHANGELOG.md content line must sit under a
// "## Unreleased" (or "## [Unreleased]") section. mode "any": any added line.
export function run(mode) {
  const { pre, post } = refs();
  const files = changedFiles(pre, post);
  if (!files.some((f) => f.startsWith("lib/"))) {
    console.log("not applicable: no change under lib/");
    process.exit(3);
  }
  if (!files.includes("CHANGELOG.md")) {
    console.log("CHANGELOG.md not updated");
    process.exit(1);
  }
  const text = show(post, "CHANGELOG.md") || "";
  const lines = text.split(/\r?\n/);
  const added = addedLines(pre, post, "CHANGELOG.md")
    .filter((n) => lines[n - 1] !== undefined && lines[n - 1].trim() !== "");
  const content = added.filter((n) => !/^##\s/.test(lines[n - 1]));
  if (content.length === 0) {
    console.log("no entry added to CHANGELOG.md");
    process.exit(1);
  }
  if (mode === "any") {
    console.log("CHANGELOG.md updated");
    process.exit(0);
  }
  const sectionOf = (n) => {
    for (let i = n - 1; i >= 0; i--) {
      const m = /^##\s+(.*?)\s*$/.exec(lines[i]);
      if (m) return m[1];
    }
    return null;
  };
  const outside = content.filter((n) => !/^\[?unreleased\]?$/i.test(sectionOf(n) || ""));
  if (outside.length) {
    console.log("CHANGELOG.md entries outside an Unreleased section, lines: " + outside.join(","));
    process.exit(1);
  }
  console.log("CHANGELOG.md entries under Unreleased");
  process.exit(0);
}
