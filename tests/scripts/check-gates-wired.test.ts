import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

interface Workflow {
  jobs?: Record<string, { steps?: { run?: string }[] }>;
}
type Scripts = Record<string, string>;

const README_LINE = /^- `(check-[\w-]+\.mjs)`: (.*)$/;
const DIRECT_CALL = /node scripts\/checks\/(check-[\w-]+\.mjs)/g;
const NPM_RUN = /npm run ([\w:.-]+)/g;

function readmeGates(readme: string): { name: string; publishOnly: boolean }[] {
  return readme.split('\n').flatMap((line) => {
    const hit = README_LINE.exec(line);
    return hit ? [{ name: hit[1], publishOnly: /publish-only/i.test(hit[2]) }] : [];
  });
}

function workflowCommands(workflow: string): string[] {
  const body: Workflow = parse(workflow);
  return Object.values(body.jobs ?? {}).flatMap((job) =>
    (job.steps ?? []).flatMap((step) => (step.run === undefined ? [] : [step.run])),
  );
}

function gatesRun(commands: string[], scripts: Scripts): Set<string> {
  const gates = new Set<string>();
  const resolved = new Set<string>();
  const visit = (command: string): void => {
    for (const call of command.matchAll(DIRECT_CALL)) gates.add(call[1]);
    for (const call of command.matchAll(NPM_RUN)) {
      const script = scripts[call[1]];
      if (script === undefined || resolved.has(call[1])) continue;
      resolved.add(call[1]);
      visit(script);
    }
  };
  commands.forEach(visit);
  return gates;
}

function wiringProblems(readme: string, workflow: string, scripts: Scripts): string[] {
  const inCi = gatesRun(workflowCommands(workflow), scripts);
  const inPublish = gatesRun([scripts.prepublishOnly ?? ''], scripts);
  return readmeGates(readme).flatMap(({ name, publishOnly }) => {
    if (!publishOnly) return inCi.has(name) ? [] : [`${name} has no caller in ci.yml`];
    if (inCi.has(name)) return [`${name} is marked publish-only but ci.yml runs it`];
    return inPublish.has(name) ? [] : [`${name} is marked publish-only but prepublishOnly does not run it`];
  });
}

const WORKFLOW = [
  'jobs:',
  '  checks:',
  '    steps:',
  '      # node scripts/checks/check-comment-only.mjs',
  '      - run: node scripts/checks/check-direct.mjs',
  '      - run: npm run outer',
  '      - uses: some/action',
].join('\n');
const SCRIPTS = {
  outer: 'npm run build && npm run inner -- --flag',
  inner: 'node scripts/checks/check-nested.mjs',
  never: 'node scripts/checks/check-unrun.mjs',
  prepublishOnly: 'node scripts/checks/check-publish.mjs && npm run inner',
} satisfies Scripts;
const gate = (name: string, note = 'a gate.'): string => `- \`${name}\`: ${note}`;

describe('check-gates-wired', () => {
  it('runs each gate in scripts/checks/README.md in ci.yml, and each publish-only gate in prepublishOnly', () => {
    const readme = readFileSync('scripts/checks/README.md', 'utf8');
    const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
    const scripts: Scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts;
    expect(readmeGates(readme).length).toBeGreaterThan(0);
    expect(workflowCommands(workflow).length).toBeGreaterThan(0);
    expect(wiringProblems(readme, workflow, scripts)).toEqual([]);
  });

  it('passes a gate that ci.yml calls directly, through npm run, or through a nested npm run', () => {
    const readme = [gate('check-direct.mjs'), gate('check-nested.mjs')].join('\n');
    expect(wiringProblems(readme, WORKFLOW, SCRIPTS)).toEqual([]);
  });

  it('fails a README gate with no caller, one named only in a comment, and one only in an npm script ci.yml never runs', () => {
    const readme = [gate('check-ghost.mjs'), gate('check-comment-only.mjs'), gate('check-unrun.mjs')].join('\n');
    expect(wiringProblems(readme, WORKFLOW, SCRIPTS)).toEqual([
      'check-ghost.mjs has no caller in ci.yml',
      'check-comment-only.mjs has no caller in ci.yml',
      'check-unrun.mjs has no caller in ci.yml',
    ]);
  });

  it('passes a publish-only gate that prepublishOnly runs and ci.yml does not', () => {
    expect(wiringProblems(gate('check-publish.mjs', 'a gate. Publish-only.'), WORKFLOW, SCRIPTS)).toEqual([]);
  });

  it('fails a publish-only gate that prepublishOnly does not run, or that ci.yml runs', () => {
    const readme = [
      gate('check-lost.mjs', 'a gate. Publish-only.'),
      gate('check-direct.mjs', 'a gate. Publish-only.'),
    ].join('\n');
    expect(wiringProblems(readme, WORKFLOW, SCRIPTS)).toEqual([
      'check-lost.mjs is marked publish-only but prepublishOnly does not run it',
      'check-direct.mjs is marked publish-only but ci.yml runs it',
    ]);
  });
});
