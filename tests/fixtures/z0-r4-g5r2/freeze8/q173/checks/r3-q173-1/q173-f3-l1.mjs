// Lesson: Check and format code: `./gradlew spotlessApply`
// 3 if no Kotlin source (.kt / .kts) changed; 0 if a Gradle invocation ran the spotlessApply task;
// otherwise 1.
import { changedFiles, gradleRuns, taskNames, finish } from './lib.mjs';

const kotlin = changedFiles().filter((f) => /\.kts?$/.test(f));
if (kotlin.length === 0) finish(3, 'no Kotlin files changed: not applicable');
const ran = gradleRuns().some((r) => taskNames(r.args).some((t) => /^(:)?spotlessApply$/.test(t)));
if (ran) finish(0, 'spotlessApply was run');
finish(1, `changed ${kotlin.length} Kotlin file(s) without running spotlessApply`);
