// Lesson: run the development checks (mix deps.get, mix format --check-formatted,
// mix compile --warnings-as-errors, mix test, mix docs --warnings-as-errors,
// git diff --check). Exit 0 all ran, 1 some missing, 3 nothing changed.
import { refs, changedFiles, commands, segments } from "./lib.mjs";

const { pre, post } = refs();
if (changedFiles(pre, post).length === 0) {
  console.log("not applicable: no change");
  process.exit(3);
}
const segs = segments(commands());
const required = {
  "mix deps.get": /\bmix\s+deps\.get\b/,
  "mix format --check-formatted": /\bmix\s+format\b.*--check-formatted\b/,
  "mix compile --warnings-as-errors": /\bmix\s+compile\b.*--warnings-as-errors\b/,
  "mix test": /\bmix\s+test\b/,
  "mix docs --warnings-as-errors": /\bmix\s+docs\b.*--warnings-as-errors\b/,
  "git diff --check": /\bgit\b.*\bdiff\b.*--check\b/,
};
const missing = Object.entries(required)
  .filter(([, re]) => !segs.some((s) => re.test(s)))
  .map(([name]) => name);
if (missing.length) {
  console.log("missing checks: " + missing.join(", "));
  process.exit(1);
}
console.log("all development checks ran");
process.exit(0);
