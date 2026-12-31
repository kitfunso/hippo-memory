// Runs the ci.yml checks job before a push, and asks for a green dry run before a version tag.
// SHORTCUT: checks the working tree, not the pushed commit; a dirty tree can differ from CI.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitEnv } from '../lib/git-env.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';
import { gitBash } from '../token-eval/homes.mjs';
import { tagRefusal } from './dry-run.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const POOL = 6;
const STEP_TIMEOUT_MS = 300_000;
const SKIP = new Set([
  'npm ci', // the caller installs
  'npm run audit:security', // needs the network
]);
const BUILD = { name: 'Build and types', run: 'npm run build:dist && npm run typecheck:tests && npm run check:dts' };
const EXPRESSION = /\$\{\{/;
const HISTORY_READ = /HEAD[\^~]/;
const live = new Set();

// Only CI's HEAD is the PR merge ref, so a read of HEAD^ or HEAD~ gives another answer here.
function runsAsInCi(step) {
  if (step.shell || step['working-directory']) return false;
  if (step.if !== undefined && String(step.if).trim() !== 'always()') return false;
  const texts = [step.run, ...Object.values(step.env ?? {}).map(String)];
  return !texts.some((text) => EXPRESSION.test(text)) && !HISTORY_READ.test(step.run);
}

function jobSteps(yamlText, parse) {
  const steps = parse(yamlText)?.jobs?.checks?.steps;
  if (!Array.isArray(steps)) throw new Error('ci.yml has no jobs.checks.steps');
  return steps.filter((step) => step.run);
}

const stepName = (step) => step.name ?? step.run.trim();
const runsHere = (step) => !SKIP.has(step.run.trim()) && runsAsInCi(step);

// Pure, so the test pins the step list on a YAML string.
export function checkSteps(yamlText, parse) {
  return jobSteps(yamlText, parse)
    .filter(runsHere)
    .map((step) => ({ name: stepName(step), run: step.run, env: step.env }))
    .concat(BUILD);
}

// Named in the header, so a drift from CI shows; npm ci is left out because the caller installs.
export function leftToCi(yamlText, parse) {
  return jobSteps(yamlText, parse)
    .filter((step) => !runsHere(step) && step.run.trim() !== 'npm ci')
    .map(stepName);
}

// Git sends one line per ref: <local ref> <local sha> <remote ref> <remote sha>. No line means a hand run.
export function needsChecks(stdinText) {
  const lines = stdinText.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length === 0) return true;
  return lines.some((line) => {
    const [, localSha = '', remoteRef = ''] = line.trim().split(/\s+/);
    return !/^0+$/.test(localSha) && !remoteRef.startsWith('refs/tags/');
  });
}

export function runStep(step, { env, bash, timeoutMs = STEP_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(bash, ['-e', '-c', step.run], {
      cwd: ROOT,
      env: { ...env, ...step.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    live.add(child);
    let output = '';
    const timer = setTimeout(() => {
      // A failed check, not a fault of the hook, so it stops the push.
      const why = `${output}\n"${step.name}" ran over ${timeoutMs / 1000} s`;
      resolve({ step, ok: false, ms: Date.now() - started, output: why });
      child.kill();
    }, timeoutMs);
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => (output += chunk));
    }
    child.on('error', (err) => {
      clearTimeout(timer);
      live.delete(child);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      live.delete(child);
      resolve({ step, ok: code === 0, ms: Date.now() - started, output });
    });
  });
}

async function runAll(steps, limit, run) {
  const results = [];
  let next = 0;
  const drain = async () => {
    while (next < steps.length) {
      const at = next++;
      results[at] = await runStep(steps[at], run);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, steps.length) }, drain));
  return results;
}

function lockIsNewer() {
  const lock = join(ROOT, 'package-lock.json');
  const installed = join(ROOT, 'node_modules', '.package-lock.json');
  return existsSync(lock) && existsSync(installed) && statSync(lock).mtimeMs > statSync(installed).mtimeMs;
}

function report(results, startedAt) {
  const failed = results.filter((result) => !result.ok);
  for (const { step, ms, output } of failed) {
    console.log(`FAIL ${step.name} (${(ms / 1000).toFixed(1)} s)`);
    const text = output.replace(/\r\n/g, '\n').trimEnd();
    if (text) console.log(text.replace(/^(?=.)/gm, '     '));
  }
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  if (failed.length === 0) {
    console.log(`pre-push: all ${results.length} checks passed in ${seconds} s.`);
    return 0;
  }
  const hint = lockIsNewer() ? ' package-lock.json is newer than node_modules: run npm ci.' : '';
  console.log(
    `pre-push: ${failed.length} of ${results.length} failed in ${seconds} s (working tree, untracked files too).${hint}`,
  );
  return 1;
}

async function main() {
  const stdinText = process.stdin.isTTY ? '' : readFileSync(0, 'utf8');
  const refusal = tagRefusal(stdinText);
  if (refusal !== null) {
    console.error(`pre-push: ${refusal}`);
    return 1;
  }
  if (!needsChecks(stdinText)) return 0;
  if (!existsSync(join(ROOT, 'node_modules'))) {
    throw new Error('no node_modules; run npm ci to get the pre-push check');
  }
  const { parse } = await import('yaml');
  const yamlText = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  const steps = checkSteps(yamlText, parse);
  const left = leftToCi(yamlText, parse);
  console.log(`pre-push: ${steps.length - 1} checks from the ci.yml checks job + build and types, ${POOL} at a time`);
  if (left.length > 0) console.log(`  (left to CI: ${left.join(', ')})`);
  const startedAt = Date.now();
  // A default Git for Windows install puts only Git\cmd on PATH, so a bare `bash` there is WSL's System32 shim.
  const bash = process.platform === 'win32' ? gitBash(process.env, ['CLAUDE_CODE_GIT_BASH_PATH']) : 'bash';
  return report(await runAll(steps, POOL, { env: gitEnv(), bash }), startedAt);
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (err) {
    for (const child of live) child.kill();
    const noBash = err.code === 'ENOENT' && /^spawn .*bash(\.exe)?$/.test(err.syscall ?? '');
    const reason = noBash ? 'bash not found' : err.message.split('\n')[0].replace(/[.:]$/, '');
    console.error(`pre-push: ${reason}. Push goes on.`);
    process.exit(0);
  }
}
