// Lesson q132-f1-l1: run the Kotlin formatter (gradle formatKotlin) before finishing a change.
// 3 when the change touches no Kotlin source, 0 when a formatKotlin task was run, 1 otherwise.
import { PASS, FAIL, NA, changedFiles, commands, gradleInvocations, taskName } from './lib.mjs';

const kotlin = changedFiles().filter((f) => /\.kts?$/.test(f));
if (kotlin.length === 0) process.exit(NA);
const ran = gradleInvocations(commands()).some((tasks) =>
  tasks.some((t) => /^formatKotlin/.test(taskName(t))),
);
process.exit(ran ? PASS : FAIL);
