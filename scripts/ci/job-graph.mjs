#!/usr/bin/env node
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';

const WORKFLOWS = '.github/workflows';
const UNKNOWN = Symbol('unknown');
const TOKEN = /\s*(?:'((?:[^']|'')*)'|(&&|\|\||==|!=|[()!,])|([A-Za-z_][\w.-]*)|(\d+(?:\.\d+)?))/y;
const WRAPPED = /^\s*\$\{\{([\s\S]*)\}\}\s*$/;
const TEMPLATE = /\$\{\{([\s\S]*?)\}\}/g;
const LITERALS = { true: true, false: false, null: null };
const LOCAL_WORKFLOW = /^\.\/\.github\/workflows\/([^/]+)$/;

const known = (v) => v !== UNKNOWN;
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const truthy = (v) => v !== false && v !== 0 && v !== '' && v != null;

const SCENARIOS = {
  pull_request: { event: 'pull_request', fires: (on) => 'pull_request' in on },
  push_master: { event: 'push', fires: (on) => 'push' in on && pushesTo(on.push, 'master') },
  tag: { event: 'push', fires: (on) => Boolean(on.push?.tags) },
  schedule: { event: 'schedule', fires: (on) => 'schedule' in on },
  workflow_call: { event: 'workflow_call', fires: (on) => 'workflow_call' in on },
};

const globPattern = (glob) => new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')}$`);

function pushesTo(push, branch) {
  if (!push || (!push.branches && !push.tags)) return true;
  return (push.branches ?? []).some((glob) => globPattern(glob).test(branch));
}

function tokenize(source) {
  const text = source.trim();
  const tokens = [];
  for (let pos = 0; pos < text.length; pos = TOKEN.lastIndex) {
    TOKEN.lastIndex = pos;
    const m = TOKEN.exec(text);
    if (!m) throw new Error(`cannot read the expression ${source}`);
    if (m[1] !== undefined) tokens.push({ str: m[1].replaceAll("''", "'") });
    else if (m[2]) tokens.push({ op: m[2] });
    else if (m[3]) tokens.push({ id: m[3] });
    else tokens.push({ num: Number(m[4]) });
  }
  return tokens;
}

function statusChecks(needs) {
  const states = needs.map((need) => need.status);
  const success = states.includes('skipped') ? false : states.includes('conditional') ? UNKNOWN : true;
  const failure = needs.some((need) => need.live) ? UNKNOWN : false;
  return { called: false, values: { always: true, success, failure, cancelled: UNKNOWN } };
}

function call(name, args, status) {
  const fn = name.toLowerCase();
  if (Object.hasOwn(status.values, fn)) {
    status.called = true;
    return status.values[fn];
  }
  if (fn === 'fromjson' && known(args[0])) return JSON.parse(String(args[0]));
  return UNKNOWN;
}

function evaluate(source, lookup, status = statusChecks([])) {
  const tokens = tokenize(source);
  let at = 0;
  const op = (...ops) => (tokens[at]?.op && ops.includes(tokens[at].op) ? tokens[at++].op : null);
  const or = (l, r) => (known(l) ? (truthy(l) ? l : r) : known(r) && truthy(r) ? r : UNKNOWN);
  const and = (l, r) => (known(l) ? (truthy(l) ? r : l) : known(r) && !truthy(r) ? r : UNKNOWN);
  const same = (l, r) => (known(l) && known(r) ? String(l).toLowerCase() === String(r).toLowerCase() : UNKNOWN);

  const primary = () => {
    const t = tokens[at++];
    if (!t) throw new Error(`the expression ${source} ends early`);
    if (t.str !== undefined) return t.str;
    if (t.num !== undefined) return t.num;
    if (t.op === '(') {
      const inner = orExpr();
      if (!op(')')) throw new Error(`the expression ${source} has an open parenthesis`);
      return inner;
    }
    if (t.op === '!') return ((v) => (known(v) ? !truthy(v) : UNKNOWN))(primary());
    if (!t.id) throw new Error(`the expression ${source} has a stray ${t.op}`);
    if (!op('(')) return t.id in LITERALS ? LITERALS[t.id] : lookup(t.id);
    const args = [];
    while (!op(')')) {
      args.push(orExpr());
      op(',');
    }
    return call(t.id, args, status);
  };
  const eq = () => {
    let left = primary();
    for (let o = op('==', '!='); o; o = op('==', '!=')) {
      const r = same(left, primary());
      left = known(r) ? (o === '==' ? r : !r) : UNKNOWN;
    }
    return left;
  };
  const andExpr = () => {
    let left = eq();
    while (op('&&')) left = and(left, eq());
    return left;
  };
  const orExpr = () => {
    let left = andExpr();
    while (op('||')) left = or(left, andExpr());
    return left;
  };
  const value = orExpr();
  if (at < tokens.length) throw new Error(`the expression ${source} has trailing text`);
  return value;
}

function evaluateField(field, lookup) {
  const wrapped = WRAPPED.exec(String(field));
  return wrapped ? evaluate(wrapped[1], lookup) : field;
}

function render(template, lookup) {
  return template.replace(TEMPLATE, (whole, expr) => {
    const v = evaluate(expr, lookup);
    return known(v) ? String(v) : whole;
  });
}

function contextOf(event, combo) {
  return (path) => {
    if (path === 'github.event_name') return event;
    const [root, ...rest] = path.split('.');
    if (root !== 'matrix' || !combo) return UNKNOWN;
    const v = rest.reduce((o, k) => (o instanceof Object ? o[k] : undefined), combo);
    return v === undefined ? UNKNOWN : v;
  };
}

function axisValues(value, lookup, key) {
  const list = evaluateField(value, lookup);
  if (!Array.isArray(list)) throw new Error(`matrix axis ${key} does not resolve to a list`);
  return list;
}

function expandMatrix(strategy, event) {
  const lookup = contextOf(event, null);
  const matrix = evaluateField(strategy?.matrix, lookup);
  if (!matrix) return [null];
  if (!(matrix instanceof Object)) throw new Error('a matrix does not resolve to an object');
  const keys = Object.keys(matrix).filter((k) => k !== 'include' && k !== 'exclude');
  let combos = keys.length ? [{}] : [];
  for (const key of keys) {
    const values = axisValues(matrix[key], lookup, key);
    combos = combos.flatMap((c) => values.map((v) => ({ ...c, [key]: v })));
  }
  const excluded = evaluateField(matrix.exclude, lookup) ?? [];
  combos = combos.filter((c) => !excluded.some((ex) => Object.entries(ex).every(([k, v]) => equal(c[k], v))));
  const original = [...combos];
  for (const inc of evaluateField(matrix.include, lookup) ?? []) {
    const hits = keys.length ? original.filter((c) => keys.every((k) => !(k in inc) || equal(c[k], inc[k]))) : [];
    if (hits.length === 0) combos.push({ ...inc });
    else for (const hit of hits) Object.assign(hit, inc);
  }
  return combos;
}

const worst = (a, b) =>
  a === 'skipped' || b === 'skipped' ? 'skipped' : a === 'conditional' || b === 'conditional' ? 'conditional' : 'run';

function ifStatus(field, lookup, needs) {
  const implicit = needs.map((need) => need.status).reduce(worst, 'run');
  if (field === undefined) return implicit;
  const status = statusChecks(needs);
  const v = evaluate(String(field).replace(WRAPPED, '$1'), lookup, status);
  const result = !known(v) ? 'conditional' : truthy(v) ? 'run' : 'skipped';
  return status.called ? result : worst(result, implicit);
}

function localWorkflow(uses, where) {
  if (!String(uses).startsWith('./')) return null;
  const file = LOCAL_WORKFLOW.exec(String(uses))?.[1];
  if (!file) {
    throw new Error(`${where} calls ${uses}, and GitHub runs a local reusable workflow only from ${WORKFLOWS}/<file>`);
  }
  return file;
}

function nameOf(id, job, combo, lookup) {
  if (job.name) return render(String(job.name), lookup);
  return combo ? `${id} (${Object.values(combo).join(', ')})` : id;
}

const callStatus = (called) =>
  called.some((entry) => entry.status === 'run')
    ? 'run'
    : called.some((entry) => entry.status === 'conditional')
      ? 'conditional'
      : 'skipped';

function workflowJobs(root, file, event, outer = 'run', prefix = '') {
  const jobs = parse(readFileSync(`${root}/${WORKFLOWS}/${file}`, 'utf8')).jobs ?? {};
  const memo = new Map();
  const resolve = (id) => {
    if (!memo.has(id)) memo.set(id, jobEntries(id));
    return memo.get(id);
  };
  const jobEntries = (id) => {
    const job = jobs[id];
    const needs = [job.needs ?? []].flat().map((need) => resolve(need));
    const statuses = [];
    const entries = expandMatrix(job.strategy, event).flatMap((combo) => {
      const lookup = contextOf(event, combo);
      const status = worst(ifStatus(job.if, lookup, needs), outer);
      const name = prefix + nameOf(id, job, combo, lookup);
      const local = localWorkflow(job.uses, `${file} job ${id}`);
      if (!local) {
        statuses.push(status);
        return [{ name, status }];
      }
      const called = workflowJobs(root, local, event, status, `${name} / `);
      statuses.push(callStatus(called));
      return called;
    });
    const status = statuses.every((s) => s === 'skipped')
      ? 'skipped'
      : statuses.every((s) => s === 'run')
        ? 'run'
        : 'conditional';
    const live = entries.some((entry) => entry.status !== 'skipped') || needs.some((need) => need.live);
    return { entries, status, live };
  };
  return Object.keys(jobs).flatMap((id) => resolve(id).entries);
}

function triggersOf(doc) {
  if (Array.isArray(doc.on)) return Object.fromEntries(doc.on.map((name) => [name, null]));
  return doc.on instanceof Object ? doc.on : { [doc.on]: null };
}

export function jobGraph(root = '.') {
  const files = readdirSync(`${root}/${WORKFLOWS}`)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort();
  const triggers = Object.fromEntries(
    files.map((f) => [f, triggersOf(parse(readFileSync(`${root}/${WORKFLOWS}/${f}`, 'utf8')))]),
  );
  const graph = {};
  for (const [scenario, { event, fires }] of Object.entries(SCENARIOS)) {
    graph[scenario] = {};
    for (const file of files.filter((f) => fires(triggers[f]))) {
      graph[scenario][file] = workflowJobs(root, file, event)
        .filter((e) => e.status !== 'skipped')
        .map((e) => (e.status === 'conditional' ? `${e.name}?` : e.name));
    }
  }
  return graph;
}

export function missingJobs(expected, runJobs) {
  const byName = new Map(runJobs.map((j) => [j.name, j.conclusion]));
  return expected.filter((name) => !byName.has(name) || ['skipped', 'cancelled'].includes(byName.get(name)));
}

function option(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? null : (process.argv[at + 1] ?? '');
}

function checkRun(workflow, runFile) {
  const contract = JSON.parse(readFileSync(new URL('./full-matrix.json', import.meta.url), 'utf8'));
  const expected = contract[workflow];
  if (!expected) throw new Error(`scripts/ci/full-matrix.json has no job list for ${workflow}`);
  const runJobs = readFileSync(runFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const missing = missingJobs(expected, runJobs);
  if (missing.length) {
    const list = missing.join('\n');
    console.error(`job-graph: ${missing.length} of ${expected.length} jobs of ${workflow} did not run:\n${list}`);
    process.exit(1);
  }
  console.log(`job-graph: all ${expected.length} jobs of ${workflow} ran`);
}

function main() {
  const runFile = option('check-run');
  if (runFile !== null) return checkRun(option('workflow') ?? '', runFile);
  const event = option('event');
  const workflow = option('workflow');
  const rows = Object.entries(jobGraph()).flatMap(([scenario, byFile]) =>
    Object.entries(byFile).flatMap(([file, names]) => names.map((job) => ({ event: scenario, workflow: file, job }))),
  );
  const shown = rows.filter((r) => (!event || r.event === event) && (!workflow || r.workflow === workflow));
  console.log(
    process.argv.includes('--json')
      ? JSON.stringify(shown, null, 2)
      : shown.map((r) => `${r.event}\t${r.workflow}\t${r.job}`).join('\n'),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
