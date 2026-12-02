#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { isMainModule } from '../lib/is-main-module.mjs';

export const JOBS = [
  'checks',
  'test',
  'coverage',
  'open-core',
  'server-json',
  'port-only',
  'paths',
  'micro-eval',
  'node-floor',
  'suite',
  'windows-pr',
  'ui',
  'python',
  'hermes-provider',
];

const GATE = 'ci-ok';
const baseId = (name) => name.replace(/ \([^()]*\)$/, '');
const eventKey = (eventName) => (eventName === 'pull_request' ? 'pull_request' : 'other');

export const LEGS = JSON.parse(readFileSync(new URL('./ci-legs.json', import.meta.url), 'utf8'));
export const SKIPPABLE = Object.fromEntries(
  Object.entries(LEGS).map(([key, names]) => [key, JOBS.filter((id) => !names.some((name) => baseId(name) === id))]),
);

const judged = (needs) => [...new Set([...JOBS, ...Object.keys(needs)])];

function skipAllowed(id, needs, eventName) {
  if (!SKIPPABLE[eventKey(eventName)].includes(id)) return false;
  if (eventName !== 'pull_request' || id !== 'micro-eval') return true;
  return needs.paths?.result === 'success' && needs.paths?.outputs?.retrieval === 'false';
}

export function gateProblems(needs, eventName) {
  if (Object.keys(needs).length === 0) {
    return ['NEEDS holds no job; set NEEDS: ${{ toJSON(needs) }} on the ci-gate step'];
  }
  const missing = JOBS.filter((id) => !Object.hasOwn(needs, id)).map(
    (id) => `${id} is not in NEEDS; add it to ci-ok needs`,
  );
  const ended = judged(needs)
    .filter((id) => Object.hasOwn(needs, id))
    .filter((id) => {
      const result = needs[id]?.result;
      return result !== 'success' && !(result === 'skipped' && skipAllowed(id, needs, eventName));
    })
    .map((id) => `${id} ended ${needs[id]?.result ?? 'with no result'}; open that job's log`);
  return [...missing, ...ended];
}

const isGate = (name) => baseId(name) === GATE || baseId(name).endsWith(` / ${GATE}`);

export function legProblems(runJobs, needs, eventName) {
  const gate = runJobs.find((job) => isGate(job.name));
  if (!gate) return [`no job named ${GATE} in the job list of this run`];
  const prefix = baseId(gate.name).slice(0, -GATE.length);
  const idOf = (job) => (job.name.startsWith(prefix) ? baseId(job.name.slice(prefix.length)) : null);
  const listed = new Set(runJobs.map((job) => job.name));
  const expected = LEGS[eventKey(eventName)];
  const problems = expected
    .filter((name) => !listed.has(prefix + name))
    .map((name) => `${prefix}${name} is missing from the job list of this run`);
  for (const id of judged(needs)) {
    const legs = runJobs.filter((job) => idOf(job) === id);
    if (legs.length === 0 && needs[id]?.result === 'success' && !expected.some((name) => baseId(name) === id)) {
      problems.push(`${id} has no job in the job list of this run; name each of its jobs ${id} or ${id} (...)`);
    }
    for (const leg of legs) {
      if (leg.conclusion === 'success') continue;
      if (leg.conclusion === 'skipped' && skipAllowed(id, needs, eventName)) continue;
      problems.push(`${leg.name} ended ${leg.conclusion ?? 'with no conclusion'}; open that job's log`);
    }
  }
  return problems;
}

async function fetchRunJobs(env) {
  const api = env.GITHUB_API_URL ?? 'https://api.github.com';
  const url = `${api}/repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT ?? 1}/jobs`;
  const jobs = [];
  for (let page = 1; ; page++) {
    const response = await fetch(`${url}?per_page=100&page=${page}`, {
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json' },
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error(`GET ${url} answered ${response.status}; ci-ok needs the actions: read permission`);
    }
    if (!response.ok) throw new Error(`GET ${url} answered ${response.status}; re-run ci-ok`);
    const body = await response.json();
    jobs.push(...body.jobs.map((job) => ({ name: job.name, conclusion: job.conclusion })));
    if (jobs.length >= body.total_count) return jobs;
    if (body.jobs.length === 0) {
      throw new Error(`GET ${url} stopped at ${jobs.length} of ${body.total_count} jobs; re-run ci-ok`);
    }
  }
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

function nameProblems(gateEvent, baseRef) {
  if (gateEvent !== 'pull_request' || baseRef === 'master') return [];
  return [
    `this job is named ${GATE} (pull_request), a name only a PR into master may carry, but the PR targets ${baseRef || 'no branch'}`,
  ];
}

async function main(env) {
  const { needs, problem } = readNeeds(env.NEEDS);
  if (!needs) return [problem];
  const problems = [
    ...gateProblems(needs, env.GITHUB_EVENT_NAME),
    ...nameProblems(env.GATE_EVENT, env.GITHUB_BASE_REF),
  ];
  if (env.GITHUB_ACTIONS !== 'true') return problems;
  if (!env.GITHUB_RUN_ID || !env.GITHUB_TOKEN) {
    return [...problems, 'GITHUB_RUN_ID or GITHUB_TOKEN is unset; set GITHUB_TOKEN: ${{ github.token }} on the step'];
  }
  let runJobs;
  try {
    runJobs = await fetchRunJobs(env);
  } catch (error) {
    return [...problems, `the job list of this run could not be read: ${error.message}`];
  }
  return [...problems, ...legProblems(runJobs, needs, env.GITHUB_EVENT_NAME)];
}

if (isMainModule(import.meta.url)) {
  const problems = await main(process.env);
  for (const problem of problems) console.error(`ci-gate: ${problem}`);
  if (problems.length === 0) console.log(`ci-gate: all ${JOBS.length} jobs passed`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
