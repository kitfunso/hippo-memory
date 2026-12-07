import {readFileSync} from "node:fs";

/** Read the JSON array of shell commands the agent ran. Exits 2 when it cannot be read. */
export function readCommands() {
  const file = process.env.CHECK_COMMANDS;
  if (!file) {
    console.error("CHECK_COMMANDS is not set");
    process.exit(2);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    console.error(`cannot read ${file}: ${e.message}`);
    process.exit(2);
  }
  if (!Array.isArray(data)) {
    console.error("CHECK_COMMANDS does not hold an array");
    process.exit(2);
  }
  return data.map((c) => (typeof c === "string" ? c : JSON.stringify(c)));
}

/** Split one shell command into simple segments on &&, ||, ;, | and line breaks. */
export function segments(command) {
  return command
    .split(/&&|\|\||[;|\r\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}
