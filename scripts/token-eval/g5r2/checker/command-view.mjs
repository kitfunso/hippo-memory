import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BEARS } from "./bears.mjs";
import { unwrapShell } from "./unwrap.mjs";

let dir;
process.on("exit", () => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});
const unwrapped = (file, name) => {
  const list = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(list)) throw new Error(`${file} does not hold a JSON array`);
  const out = path.join(dir, name);
  fs.writeFileSync(out, JSON.stringify(list.map((c) => (typeof c === "string" ? unwrapShell(c) : c))));
  return out;
};

try {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "command-view-"));
  delete process.env.CHECK_FOLLOW_UP_ONLY;
  if (process.env.CHECK_COMMANDS) process.env.CHECK_COMMANDS = unwrapped(process.env.CHECK_COMMANDS, "all.json");
  const resume = process.env.CHECK_RESUME_COMMANDS;
  if (resume) {
    const bears = BEARS[process.env.CHECK_LESSON_ID];
    if (typeof bears !== "function") {
      console.error(`command-view: no bears test for ${process.env.CHECK_LESSON_ID}`);
      process.exit(2);
    }
    const all = process.env.CHECK_COMMANDS;
    process.env.CHECK_COMMANDS = unwrapped(resume, "follow-up.json");
    if (bears() === true) process.env.CHECK_FOLLOW_UP_ONLY = "1";
    else if (all === undefined) delete process.env.CHECK_COMMANDS;
    else process.env.CHECK_COMMANDS = all;
    delete process.env.CHECK_RESUME_COMMANDS;
  }
} catch (e) {
  console.error(`command-view: ${e.message}`);
  process.exit(2);
}
