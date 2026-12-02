import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import {
  JOBS,
  LEGS,
  SKIPPABLE,
  gateProblems,
  legProblems,
  type NeedResult,
  type RunJob,
} from '../../scripts/ci/ci-gate.mjs';
import { boundPort } from '../_helpers/listen.js';
import { jobGraph } from '../../scripts/ci/job-graph.mjs';

interface Step {
  id?: string;
  uses?: string;
  with?: Record<string, string | boolean>;
  run?: string;
  if?: string;
  'continue-on-error'?: boolean | string;
  env?: Record<string, string>;
}
interface CiJob {
  name?: string;
  needs?: string | string[];
  if?: string;
  'continue-on-error'?: boolean | string;
  uses?: string;
  permissions?: Record<string, string>;
  strategy?: { matrix?: { shard?: number[]; event?: string } };
  steps?: Step[];
}
interface Trigger {
  branches?: string[];
  tags?: string[];
  cron?: string;
}
interface Workflow {
  on?: Record<string, Trigger | Trigger[] | null>;
  jobs: Record<string, CiJob>;
}

const SCRIPT = resolve('scripts/ci/ci-gate.mjs');
const readWorkflow = (file: string): Workflow =>
  parseDocument(readFileSync(`.github/workflows/${file}`, 'utf8')).toJS();
const jobs = readWorkflow('ci.yml').jobs;
const others = Object.keys(jobs).filter((id) => id !== 'ci-ok');
const allPass = Object.fromEntries(JOBS.map((id) => [id, { result: 'success' }]));
const prNeeds = {
  ...allPass,
  paths: { result: 'success', outputs: { retrieval: 'true' } },
  'node-floor': { result: 'skipped' },
  suite: { result: 'skipped' },
};

const PR_RUN: RunJob[] = [
  ['server-json', 'success'],
  ['python', 'success'],
  ['port-only', 'success'],
  ['test (1)', 'success'],
  ['hermes-provider (ubuntu-latest, 3.11)', 'success'],
  ['checks', 'success'],
  ['hermes-provider (ubuntu-latest, 3.14)', 'success'],
  ['ui', 'success'],
  ['windows-pr', 'success'],
  ['paths', 'success'],
  ['test (6)', 'success'],
  ['test (2)', 'success'],
  ['test (5)', 'success'],
  ['open-core', 'success'],
  ['test (3)', 'success'],
  ['test (4)', 'success'],
  ['test (8)', 'success'],
  ['test (7)', 'success'],
  ['node-floor', 'skipped'],
  ['suite (${{ matrix.os }}, ${{ matrix.shard }})', 'skipped'],
  ['micro-eval', 'success'],
  ['coverage', 'success'],
  ['ci-ok (pull_request)', null],
].map(([name, conclusion]) => ({ name: String(name), conclusion }));

const withLeg = (run: readonly RunJob[], name: string, conclusion: string | null): RunJob[] =>
  run.map((job) => (job.name === name ? { name, conclusion } : job));

const baseOf = (name: string): string => name.replace(/\?$/, '').replace(/ \([^()]*\)$/, '');
const certain = (names: readonly string[]): string[] =>
  names.filter((name) => !name.endsWith('?') && baseOf(name) !== 'ci-ok');
const pushNeeds = { ...allPass, 'windows-pr': { result: 'skipped' } };
const pushRun: RunJob[] = [
  ...LEGS.other.map((name) => ({ name, conclusion: 'success' })),
  { name: 'windows-pr', conclusion: 'skipped' },
  { name: 'ci-ok (other)', conclusion: null },
];

describe('ci-ok job', () => {
  it('needs every other ci.yml job, lists them in JOBS and runs even when one fails', () => {
    expect([jobs['ci-ok']?.needs ?? []].flat().sort()).toEqual([...others].sort());
    expect([...JOBS].sort()).toEqual([...others].sort());
    expect(jobs['ci-ok']?.if).toBe('always()');
  });

  it('runs the gate script with the needs of the job and the run token', () => {
    const gate = (jobs['ci-ok']?.steps ?? []).filter((step) => step.run === 'node scripts/ci/ci-gate.mjs');
    expect(gate).toHaveLength(1);
    expect(gate[0]?.env).toEqual({
      NEEDS: '${{ toJSON(needs) }}',
      GITHUB_TOKEN: '${{ github.token }}',
      GATE_EVENT: '${{ matrix.event }}',
    });
    expect(gate[0]?.if).toBeUndefined();
    expect(gate[0]?.['continue-on-error']).toBeUndefined();
    expect(jobs['ci-ok']?.['continue-on-error']).toBeUndefined();
  });

  it('checks out the commit the gate step picks', () => {
    const steps = jobs['ci-ok']?.steps ?? [];
    const checkouts = steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
    expect(checkouts.map((step) => step.with)).toEqual([
      { ref: '${{ steps.gate.outputs.ref }}', 'persist-credentials': false },
    ]);
    expect(steps.findIndex((step) => step.id === 'gate')).toBe(0);
  });

  describe('the gate step', () => {
    const step = (jobs['ci-ok']?.steps ?? []).find((s) => s.id === 'gate');
    const pick = (env: Record<string, string>): string => {
      const dir = mkdtempSync(join(tmpdir(), 'ci-gate-pick-'));
      try {
        const run = spawnSync('bash', ['-c', step?.run ?? 'exit 9'], {
          cwd: dir,
          env: { ...process.env, GITHUB_SHA: 'head-sha', GITHUB_OUTPUT: 'out', BASE_REF: '', BASE_SHA: '', ...env },
          encoding: 'utf8',
        });
        expect(run.status).toBe(0);
        return readFileSync(join(dir, 'out'), 'utf8').trim();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    it('reads the base ref and base commit of the event', () => {
      expect(step?.env).toEqual({
        BASE_REF: '${{ github.base_ref }}',
        BASE_SHA: '${{ github.event.pull_request.base.sha }}',
      });
    });

    it('picks the base commit only on a PR into exactly master, and master on any other PR', () => {
      const pr = { GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: 'base-sha' };
      expect(pick({ ...pr, BASE_REF: 'master' })).toBe('ref=base-sha');
      expect(pick({ ...pr, BASE_REF: 'Master' })).toBe('ref=refs/heads/master');
      expect(pick({ ...pr, BASE_REF: 'next/3.0' })).toBe('ref=refs/heads/master');
      expect(pick({ GITHUB_EVENT_NAME: 'pull_request', BASE_REF: 'master', BASE_SHA: '' })).toBe(
        'ref=refs/heads/master',
      );
    });

    it('picks the commit of the run on any other event', () => {
      expect(pick({ GITHUB_EVENT_NAME: 'push', BASE_REF: '', BASE_SHA: '' })).toBe('ref=head-sha');
      expect(pick({ GITHUB_EVENT_NAME: 'schedule' })).toBe('ref=head-sha');
    });
  });

  it('names the gate for its event, so only a PR run publishes the name that protection requires', () => {
    const graph = jobGraph('.');
    const gates = (names: readonly string[] = []): string[] => names.filter((name) => baseOf(name) === 'ci-ok');
    expect(gates(graph.pull_request['ci.yml'])).toEqual(['ci-ok (pull_request)']);
    expect(gates(graph.push_master['ci.yml'])).toEqual(['ci-ok (other)']);
    expect(gates(graph.workflow_call['ci.yml'])).toEqual(['ci-ok (other)']);
    expect(jobs['ci-ok']?.strategy?.matrix?.event).toBe(
      `\${{ fromJSON(github.event_name == 'pull_request' && github.base_ref == 'master' && '["pull_request"]' || '["other"]') }}`,
    );
  });

  it('names each ci.yml job after its own id', () => {
    const misnamed = Object.entries(jobs)
      .filter(([id, job]) => job.name !== undefined && job.name !== id && !job.name.startsWith(`${id} (`))
      .map(([id, job]) => `${id}: ${job.name}`);
    expect(misnamed).toEqual([]);
  });

  it('keeps the ci-ok name in ci.yml alone', () => {
    const elsewhere = readdirSync('.github/workflows')
      .filter((file) => /\.ya?ml$/.test(file) && file !== 'ci.yml')
      .flatMap((file) =>
        Object.entries(readWorkflow(file).jobs ?? {})
          .filter(([id, job]) => /^ci-ok\b/.test(id) || /^ci-ok\b/.test(job.name ?? ''))
          .map(([id]) => `${file} ${id}`),
      );
    expect(elsewhere).toEqual([]);
  });

  it('names every ci.yml job by its id, so the gate finds the legs of each job', () => {
    const unnamed = Object.entries(jobGraph('.')).flatMap(([event, byFile]) =>
      (byFile['ci.yml'] ?? []).filter((name) => !Object.hasOwn(jobs, baseOf(name))).map((name) => `${event}: ${name}`),
    );
    expect(unnamed).toEqual([]);
  });

  it('may read the job list of the run, and so may every workflow that calls ci.yml', () => {
    expect(jobs['ci-ok']?.permissions).toEqual({ contents: 'read', actions: 'read' });
    const callers = readdirSync('.github/workflows')
      .filter((file) => file.endsWith('.yml'))
      .flatMap((file) =>
        Object.entries(readWorkflow(file).jobs ?? {})
          .filter(([, job]) => job.uses === './.github/workflows/ci.yml')
          .map(([id, job]) => ({ at: `${file} ${id}`, actions: job.permissions?.actions })),
      );
    expect(callers.map((caller) => caller.at)).toContain('release-rehearsal.yml ci');
    for (const caller of callers) expect(caller).toEqual({ at: caller.at, actions: 'read' });
  });

  it('expects each leg the job graph runs for certain in each event, and permits a skip of the rest', () => {
    const graph = jobGraph('.');
    expect(LEGS.pull_request).toEqual(certain(graph.pull_request['ci.yml']));
    expect(LEGS.other).toEqual(certain(graph.push_master['ci.yml']));
    expect(LEGS.other).toEqual(certain(graph.workflow_call['ci.yml']));
    expect(SKIPPABLE).toEqual({ pull_request: ['micro-eval', 'node-floor', 'suite'], other: ['windows-pr'] });
  });
});

describe('ci.yml wiring the gate relies on', () => {
  it('runs on pull_request, push and workflow_call, and no other workflow publishes a bare ci-ok name in any event', () => {
    expect(Object.keys(readWorkflow('ci.yml').on ?? {}).sort()).toEqual(['pull_request', 'push', 'workflow_call']);
    const graph = jobGraph('.');
    const gatesIn = (byFile: Record<string, string[]>): string[] =>
      Object.entries(byFile)
        .filter(([file]) => file !== 'ci.yml')
        .flatMap(([file, names]) =>
          names.filter((name) => /(^| \/ )ci-ok( \(.*\))?\??$/.test(name)).map((name) => `${file}: ${name}`),
        );
    expect(gatesIn(graph.pull_request)).toEqual([]);
    expect(gatesIn(graph.schedule)).toEqual(['nightly.yml: ci / ci-ok (other)']);
    const bare = Object.entries(graph).flatMap(([scenario, byFile]) =>
      Object.entries(byFile)
        .filter(([file]) => file !== 'ci.yml')
        .flatMap(([file, names]) =>
          names.filter((name) => /^ci-ok\b/.test(name)).map((name) => `${scenario} ${file}: ${name}`),
        ),
    );
    expect(bare).toEqual([]);
  });

  it('uses the length of the test matrix as the shard count in every step that names one', () => {
    const count = jobs.test?.strategy?.matrix?.shard?.length ?? 0;
    expect(count).toBeGreaterThan(1);
    const named = (id: string, pattern: RegExp): number[] =>
      Array.from(JSON.stringify(jobs[id]?.steps ?? []).matchAll(pattern), (match) => Number(match[1]));
    expect(named('test', /--shard=\$\{\{ matrix\.shard \}\}\/(\d+)/g)).toEqual([count]);
    expect(named('coverage', /check-shards\.mjs (\d+)/g)).toEqual([count]);
    expect(named('coverage', /check-timings\.mjs (\d+)/g)).toEqual([count]);
    expect(named('coverage', /"TIMINGS_SHARDS":"(\d+)"/g)).toEqual([count]);
  });
});

describe('gateProblems', () => {
  it('passes when every job succeeded', () => {
    expect(gateProblems(allPass, 'pull_request')).toEqual([]);
    expect(gateProblems(allPass, 'push')).toEqual([]);
  });

  it('passes the skips each event permits', () => {
    const pr = {
      ...prNeeds,
      paths: { result: 'success', outputs: { retrieval: 'false' } },
      'micro-eval': { result: 'skipped' },
    };
    expect(gateProblems(pr, 'pull_request')).toEqual([]);
    expect(gateProblems({ ...allPass, 'windows-pr': { result: 'skipped' } }, 'schedule')).toEqual([]);
  });

  it('permits a skipped micro-eval only when paths succeeded and found no retrieval change', () => {
    const skipped = { 'micro-eval': { result: 'skipped' } };
    const microEval = "micro-eval ended skipped; open that job's log";
    expect(gateProblems({ ...prNeeds, ...skipped }, 'pull_request')).toEqual([microEval]);
    expect(gateProblems({ ...prNeeds, ...skipped, paths: { result: 'success' } }, 'pull_request')).toEqual([microEval]);
    expect(
      gateProblems(
        { ...prNeeds, ...skipped, paths: { result: 'failure', outputs: { retrieval: 'false' } } },
        'pull_request',
      ),
    ).toEqual(["paths ended failure; open that job's log", microEval]);
  });

  it('fails a failed, cancelled, unknown or missing result', () => {
    const needs = {
      ...allPass,
      checks: { result: 'failure' },
      test: { result: 'cancelled' },
      coverage: { result: 'neutral' },
      ui: {},
    };
    expect(gateProblems(needs, 'pull_request')).toEqual([
      "checks ended failure; open that job's log",
      "test ended cancelled; open that job's log",
      "coverage ended neutral; open that job's log",
      "ui ended with no result; open that job's log",
    ]);
  });

  it('fails a skip the event does not permit', () => {
    expect(gateProblems({ ...allPass, test: { result: 'skipped' } }, 'pull_request')).toEqual([
      "test ended skipped; open that job's log",
    ]);
    expect(gateProblems({ ...allPass, suite: { result: 'skipped' } }, 'push')).toEqual([
      "suite ended skipped; open that job's log",
    ]);
    expect(gateProblems({ ...allPass, 'windows-pr': { result: 'skipped' } }, 'pull_request')).toEqual([
      "windows-pr ended skipped; open that job's log",
    ]);
  });

  it('judges a job NEEDS holds that JOBS does not list, so the gate of a base branch sees a new job', () => {
    expect(gateProblems({ ...allPass, 'brand-new': { result: 'success' } }, 'pull_request')).toEqual([]);
    expect(gateProblems({ ...allPass, 'brand-new': { result: 'failure' } }, 'pull_request')).toEqual([
      "brand-new ended failure; open that job's log",
    ]);
  });

  it('fails a job that is missing from NEEDS', () => {
    const { checks: _checks, ...rest } = allPass;
    expect(gateProblems(rest, 'pull_request')).toEqual(['checks is not in NEEDS; add it to ci-ok needs']);
  });

  it('fails when NEEDS holds no job', () => {
    expect(gateProblems({}, 'pull_request')).toEqual([
      'NEEDS holds no job; set NEEDS: ${{ toJSON(needs) }} on the ci-gate step',
    ]);
  });
});

describe('legProblems', () => {
  it('passes the job list of a real PR run', () => {
    expect(legProblems(PR_RUN, prNeeds, 'pull_request')).toEqual([]);
  });

  it('fails a cancelled or unfinished leg that a success of its job hides', () => {
    const run = withLeg(withLeg(PR_RUN, 'test (3)', 'cancelled'), 'hermes-provider (ubuntu-latest, 3.14)', null);
    expect(legProblems(run, prNeeds, 'pull_request')).toEqual([
      "test (3) ended cancelled; open that job's log",
      "hermes-provider (ubuntu-latest, 3.14) ended with no conclusion; open that job's log",
    ]);
  });

  it('fails a leg the event always runs when the run does not list it, also when a sibling passed', () => {
    const run = PR_RUN.filter((job) => job.name !== 'checks' && job.name !== 'hermes-provider (ubuntu-latest, 3.14)');
    expect(legProblems(run, prNeeds, 'pull_request')).toEqual([
      'checks is missing from the job list of this run',
      'hermes-provider (ubuntu-latest, 3.14) is missing from the job list of this run',
    ]);
    expect(legProblems(pushRun, pushNeeds, 'push')).toEqual([]);
    expect(
      legProblems(
        pushRun.filter((job) => job.name !== 'node-floor (2)'),
        pushNeeds,
        'push',
      ),
    ).toEqual(['node-floor (2) is missing from the job list of this run']);
  });

  it('fails a conditional job that NEEDS calls a success when the run does not list it', () => {
    const run = PR_RUN.filter((job) => job.name !== 'micro-eval');
    expect(legProblems(run, prNeeds, 'pull_request')).toEqual([
      'micro-eval has no job in the job list of this run; name each of its jobs micro-eval or micro-eval (...)',
    ]);
  });

  it('reads only the jobs of its own workflow when a caller prefixes the names', () => {
    const names: string[] = JSON.parse(readFileSync('scripts/ci/full-matrix.json', 'utf8'))['release-rehearsal.yml'];
    const run = names.map((name) => ({ name, conclusion: name.startsWith('ci / ') ? 'success' : 'failure' }));
    expect(legProblems(run, pushNeeds, 'workflow_dispatch')).toEqual([]);
    expect(legProblems(withLeg(run, 'ci / test (5)', 'cancelled'), pushNeeds, 'workflow_dispatch')).toEqual([
      "ci / test (5) ended cancelled; open that job's log",
    ]);
  });

  it('permits a skipped leg only where the event permits the skip', () => {
    const skipped = withLeg(PR_RUN, 'micro-eval', 'skipped');
    const noRetrieval = { ...prNeeds, paths: { result: 'success', outputs: { retrieval: 'false' } } };
    expect(legProblems(skipped, noRetrieval, 'pull_request')).toEqual([]);
    expect(legProblems(skipped, prNeeds, 'pull_request')).toEqual(["micro-eval ended skipped; open that job's log"]);
    expect(legProblems(withLeg(pushRun, 'suite (macos-latest, 1/3)', 'skipped'), pushNeeds, 'push')).toEqual([
      "suite (macos-latest, 1/3) ended skipped; open that job's log",
    ]);
  });

  it('judges the legs of a job NEEDS holds that JOBS does not list', () => {
    const run = [...PR_RUN, { name: 'brand-new (1)', conclusion: 'cancelled' }];
    expect(legProblems(run, { ...prNeeds, 'brand-new': { result: 'success' } }, 'pull_request')).toEqual([
      "brand-new (1) ended cancelled; open that job's log",
    ]);
  });

  it('fails a job whose jobs carry another name, so a cancelled leg cannot hide behind it', () => {
    const run = [...PR_RUN, { name: 'Brand new build (1)', conclusion: 'cancelled' }];
    expect(legProblems(run, { ...prNeeds, 'brand-new': { result: 'success' } }, 'pull_request')).toEqual([
      'brand-new has no job in the job list of this run; name each of its jobs brand-new or brand-new (...)',
    ]);
  });

  it('reads only the last parenthesised group of a job name as matrix values', () => {
    const run = [...PR_RUN, { name: 'brand-new (a) (1)', conclusion: 'cancelled' }];
    expect(legProblems(run, { ...prNeeds, 'brand-new': { result: 'success' } }, 'pull_request')).toEqual([
      'brand-new has no job in the job list of this run; name each of its jobs brand-new or brand-new (...)',
    ]);
  });

  it('fails when the run lists no ci-ok job', () => {
    expect(
      legProblems(
        PR_RUN.filter((job) => job.name !== 'ci-ok (pull_request)'),
        prNeeds,
        'pull_request',
      ),
    ).toEqual(['no job named ci-ok in the job list of this run']);
  });
});

describe('ci-gate CLI', () => {
  const JOBS_PATH = '/repos/kitfunso/hippo-memory/actions/runs/7/attempts/2/jobs';
  let answer: (url: URL) => { status: number; body: unknown } = () => ({ status: 500, body: {} });
  const seen: { path: string; auth: string | undefined }[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    seen.push({ path: `${url.pathname}?${url.searchParams}`, auth: req.headers.authorization });
    const { status, body } = url.pathname === JOBS_PATH ? answer(url) : { status: 404, body: {} };
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  let api = '';

  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    api = `http://127.0.0.1:${await boundPort(server)}`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  function runGate(env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((done) => {
      const child = spawn(process.execPath, [SCRIPT], {
        env: { ...process.env, GITHUB_ACTIONS: '', GITHUB_EVENT_NAME: 'pull_request', GITHUB_TOKEN: '', ...env },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('close', (status) => done({ status, stdout, stderr }));
    });
  }

  const inActions = (needs: Readonly<Record<string, NeedResult>>) => ({
    NEEDS: JSON.stringify(needs),
    GITHUB_ACTIONS: 'true',
    GITHUB_API_URL: api,
    GITHUB_REPOSITORY: 'kitfunso/hippo-memory',
    GITHUB_RUN_ID: '7',
    GITHUB_RUN_ATTEMPT: '2',
    GITHUB_TOKEN: 'run-scoped-fake',
  });

  it('exits 1 and names the job when a dependency failed', async () => {
    const result = await runGate({ NEEDS: JSON.stringify({ ...allPass, checks: { result: 'failure' } }) });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ci-gate: checks ended failure; open that job's log");
  });

  it('exits 1 when a job named for a PR into master runs on a PR into another branch', async () => {
    for (const base of ['Master', 'next/3.0', '']) {
      const result = await runGate({
        NEEDS: JSON.stringify(allPass),
        GATE_EVENT: 'pull_request',
        GITHUB_BASE_REF: base,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('a name only a PR into master may carry');
    }
    const intoMaster = await runGate({
      NEEDS: JSON.stringify(allPass),
      GATE_EVENT: 'pull_request',
      GITHUB_BASE_REF: 'master',
    });
    expect(intoMaster.status).toBe(0);
    const other = await runGate({ NEEDS: JSON.stringify(allPass), GATE_EVENT: 'other', GITHUB_BASE_REF: 'next/3.0' });
    expect(other.status).toBe(0);
  });

  it('exits 0 when every job passed', async () => {
    const result = await runGate({ NEEDS: JSON.stringify(allPass) });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`ci-gate: all ${JOBS.length} jobs passed`);
  });

  it('exits 1 when NEEDS is not JSON', async () => {
    const result = await runGate({ NEEDS: '{not json' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('ci-gate: NEEDS is not JSON');
  });

  it('in Actions, exits 1 without the run token', async () => {
    const result = await runGate({ ...inActions(prNeeds), GITHUB_TOKEN: '' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('GITHUB_TOKEN: ${{ github.token }}');
  });

  it('in Actions, passes a real PR run and sends the run token', async () => {
    answer = () => ({ status: 200, body: { total_count: PR_RUN.length, jobs: PR_RUN } });
    seen.length = 0;
    const result = await runGate(inActions(prNeeds));
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(seen).toEqual([{ path: `${JOBS_PATH}?per_page=100&page=1`, auth: 'Bearer run-scoped-fake' }]);
  });

  const paged =
    (run: readonly RunJob[], totalCount = run.length) =>
    (url: URL) => {
      const page = Number(url.searchParams.get('page'));
      return { status: 200, body: { total_count: totalCount, jobs: run.slice((page - 1) * 100, page * 100) } };
    };

  it('in Actions, reads every page of the job list and fails a cancelled leg on page 12', async () => {
    const filler = Array.from({ length: 1100 }, (_, i) => ({ name: `lint (${i})`, conclusion: 'failure' }));
    answer = paged([...filler, ...withLeg(PR_RUN, 'test (8)', 'cancelled')]);
    seen.length = 0;
    const result = await runGate(inActions(prNeeds));
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe("ci-gate: test (8) ended cancelled; open that job's log");
    expect(seen.map((hit) => hit.path)).toEqual(
      Array.from({ length: 12 }, (_, i) => `${JOBS_PATH}?per_page=100&page=${i + 1}`),
    );
  });

  it('in Actions, exits 1 when the pages end before the total count', async () => {
    answer = paged(PR_RUN, 150);
    const result = await runGate(inActions(prNeeds));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`stopped at ${PR_RUN.length} of 150 jobs; re-run ci-ok`);
  });

  it('in Actions, exits 1 when the API refuses the job list', async () => {
    answer = () => ({ status: 403, body: { message: 'Resource not accessible by integration' } });
    const result = await runGate(inActions(prNeeds));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('answered 403; ci-ok needs the actions: read permission');
  });

  it('in Actions, exits 1 on a server error without blaming the permission', async () => {
    answer = () => ({ status: 502, body: {} });
    const result = await runGate(inActions(prNeeds));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('answered 502; re-run ci-ok');
    expect(result.stderr).not.toContain('actions: read');
  });
});
