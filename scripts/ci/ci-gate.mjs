#!/usr/bin/env node
import { isMainModule } from '../lib/is-main-module.mjs';

export const SKIPPABLE = {
  pull_request: ['micro-eval', 'node-floor', 'suite'],
  other: ['windows-pr'],
};

export function gateProblems(needs, eventName) {
  const ids = Object.keys(needs);
  if (ids.length === 0) return ['NEEDS holds no job; set NEEDS: ${{ toJSON(needs) }} on the ci-gate step'];
  const allowed = SKIPPABLE[eventName === 'pull_request' ? 'pull_request' : 'other'];
  return ids
    .filter((id) => {
      const result = needs[id]?.result;
      return result !== 'success' && !(result === 'skipped' && allowed.includes(id));
    })
    .map((id) => `${id} ended ${needs[id]?.result ?? 'with no result'}; open that job's log`);
}

function readNeeds(text) {
  let needs;
  try {
    needs = JSON.parse(text ?? '{}');
  } catch (error) {
    return { problem: `NEEDS is not JSON (${error.message}); set NEEDS: \${{ toJSON(needs) }} on the step` };
  }
  return needs instanceof Object && !Array.isArray(needs)
    ? { needs }
    : { problem: 'NEEDS is not a JSON object of jobs' };
}

if (isMainModule(import.meta.url)) {
  const { needs, problem } = readNeeds(process.env.NEEDS);
  const problems = needs ? gateProblems(needs, process.env.GITHUB_EVENT_NAME) : [problem];
  for (const problem of problems) console.error(`ci-gate: ${problem}`);
  if (problems.length === 0) console.log(`ci-gate: ${Object.keys(needs).length} jobs passed`);
  process.exit(problems.length === 0 ? 0 : 1);
}
