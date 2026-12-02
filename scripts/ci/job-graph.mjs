#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { isMainModule } from '../lib/is-main-module.mjs';

const WORKFLOWS = '.github/workflows';
class Unknown {
  constructor(truth = null, fails = false) {
    this.truth = truth;
    this.fails = fails;
  }
}
const UNKNOWN = new Unknown();
const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$|^0x[0-9a-f]+$/i;
const SPECIAL = /^[+-]?(?:infinity|nan)$/i;
const UNSURE = Symbol('a string that .NET may read as a number');
const TOKEN = /\s*(?:'((?:[^']|'')*)'|(&&|\|\||==|!=|[()!,])|([A-Za-z_][\w.-]*)|(\d+(?:\.\d+)?))/y;
const WRAPPED = /^\s*\$\{\{([\s\S]*)\}\}\s*$/;
const TEMPLATE = /\$\{\{([\s\S]*?)\}\}/g;
const MATRIX_REF = /^\s*matrix((?:\.[\w-]+)+)\s*$/;
const BY_EVENT =
  /^\s*fromJSON\(\s*github\.event_name\s*==\s*'((?:[^']|'')*)'\s*(?:&&\s*github\.base_ref\s*==\s*'((?:[^']|'')*)'\s*)?&&\s*'((?:[^']|'')*)'\s*\|\|\s*'((?:[^']|'')*)'\s*\)\s*$/;
const BY_EVENT_FORM =
  "${{ fromJSON(github.event_name == '<event>' [&& github.base_ref == '<branch>'] && '<json>' || '<json>') }}";
const PR_BASE = 'master';
const LITERALS = { true: true, false: false, null: null };
const LOCAL_WORKFLOW = /^\.\/\.github\/workflows\/([^/]+)$/;
const NEEDS_VALUE = /^needs\.([^.]+)\.(?:result|outputs\.[^.]+)$/;
const STRATEGY_KEYS = ['fail-fast', 'matrix'];
const NO_STATUS = Object.freeze({ called: false, values: {} });

const known = (v) => !(v instanceof Unknown);
const failing = (v) => v instanceof Unknown && v.fails;
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const truthy = (v) => v !== false && v !== 0 && v !== '' && v != null;
const truthiness = (v) => (known(v) ? truthy(v) : v.truth);
const carry = (v, from) => (failing(from) && !failing(v) ? new Unknown(truthiness(v), true) : v);

const isString = (v) => String(v) === v;

function toNumber(v) {
  if (v === null || v === '') return 0;
  if (v === true || v === false) return Number(v);
  if (Number(v) === v) return v;
  if (!isString(v)) return NaN;
  if (NUMBER.test(v)) return Number(v);
  return NUMBER.test(v.trim()) || SPECIAL.test(v.trim()) ? UNSURE : NaN;
}

function looseEqual(l, r) {
  if (isString(l) && isString(r)) return l.toLowerCase() === r.toLowerCase();
  if (l instanceof Object && r instanceof Object) return l === r;
  const [a, b] = [toNumber(l), toNumber(r)];
  return a === UNSURE || b === UNSURE ? new Unknown() : a === b;
}
const isMap = (v) => v instanceof Object && !Array.isArray(v);

function within(where, fn) {
  try {
    return fn();
  } catch (error) {
    throw new Error(`${where}: ${error.message}`, { cause: error });
  }
}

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
    if (args.length) throw new Error(`${name}() takes no argument`);
    status.called = true;
    return status.values[fn];
  }
  if (fn === 'fromjson') {
    if (args.length !== 1) throw new Error('fromJSON takes one argument');
    return known(args[0]) ? JSON.parse(String(args[0])) : new Unknown(null, true);
  }
  throw new Error(`the function ${name} is outside what this script reads`);
}

function evaluate(source, lookup, status = NO_STATUS) {
  const tokens = tokenize(source);
  let at = 0;
  const op = (...ops) => (tokens[at]?.op && ops.includes(tokens[at].op) ? tokens[at++].op : null);
  const or = (l, r) => {
    const t = truthiness(l);
    if (t === null) return new Unknown(truthiness(r) === true ? true : null, failing(l) || failing(r));
    return t ? l : carry(r, l);
  };
  const and = (l, r) => {
    const t = truthiness(l);
    if (t === null) return new Unknown(truthiness(r) === false ? false : null, failing(l) || failing(r));
    return t ? carry(r, l) : l;
  };
  const same = (l, r) => (known(l) && known(r) ? looseEqual(l, r) : new Unknown(null, failing(l) || failing(r)));
  const not = (v) => {
    const t = truthiness(v);
    return t === null || failing(v) ? new Unknown(t === null ? null : !t, failing(v)) : !t;
  };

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
    if (t.op === '!') return not(primary());
    if (!t.id) throw new Error(`the expression ${source} has a stray ${t.op}`);
    if (!op('(')) return Object.hasOwn(LITERALS, t.id) ? LITERALS[t.id] : lookup(t.id);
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
      left = known(r) ? (o === '==' ? r : !r) : r;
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

function matrixPath(template, expr) {
  const path = MATRIX_REF.exec(expr)?.[1];
  if (!path) throw new Error(`the name ${template} holds ${expr.trim()}, and a name reads only matrix.<key>`);
  return path;
}

function checkName(template) {
  for (const [, expr] of template.matchAll(TEMPLATE)) matrixPath(template, expr);
}

function renderName(template, combo) {
  return template.replace(TEMPLATE, (whole, expr) => {
    const path = matrixPath(template, expr);
    const v = path
      .slice(1)
      .split('.')
      .reduce((o, k) => (isMap(o) ? o[k] : undefined), combo);
    if (v === undefined || v instanceof Object) {
      throw new Error(`the name ${template} reads matrix${path}, which is not a plain value of the matrix`);
    }
    return String(v);
  });
}

function contextOf(event, needs) {
  return (path) => {
    if (path === 'github.event_name') return event;
    if (path === 'github.ref') return UNKNOWN;
    const need = NEEDS_VALUE.exec(path)?.[1];
    if (need !== undefined && needs.includes(need)) return UNKNOWN;
    throw new Error(`the context ${path} is outside what this script reads here`);
  };
}

const NO_LIST = Object.freeze({ list: [] });

function matrixSource(matrix, key, what) {
  const raw = matrix[key];
  const byEvent = Array.isArray(raw) ? null : BY_EVENT.exec(WRAPPED.exec(String(raw))?.[1] ?? '');
  if (byEvent) return { what, parts: byEvent.slice(1).map((part) => part?.replaceAll("''", "'")) };
  if (JSON.stringify(raw).includes('${{')) {
    throw new Error(`${what} holds an expression, and this script reads only a list or ${BY_EVENT_FORM}`);
  }
  if (!Array.isArray(raw)) throw new Error(`${what} is not a list, or ${BY_EVENT_FORM}`);
  return { what, list: raw };
}

function matrixList({ what, list, parts }, event) {
  if (!parts) return list;
  const [on, base, first, second] = parts;
  const baseHolds = base === undefined || base.toLowerCase() === (event === 'pull_request' ? PR_BASE : '');
  const decoded = within(what, () => JSON.parse(first && on.toLowerCase() === event && baseHolds ? first : second));
  if (!Array.isArray(decoded)) throw new Error(`${what} is not a list, or ${BY_EVENT_FORM}`);
  return decoded;
}

function checkMaps(list, what) {
  if (!list.every(isMap)) throw new Error(`${what} holds an entry that is not a map`);
  return list;
}

function matrixMaps(source, event) {
  return checkMaps(matrixList(source, event), source.what);
}

function readMatrix(strategy) {
  if (strategy === undefined) return null;
  if (!isMap(strategy)) throw new Error('the strategy is not a map');
  const other = Object.keys(strategy).find((k) => !STRATEGY_KEYS.includes(k));
  if (other) throw new Error(`the strategy key ${other} is outside what this script reads`);
  if (strategy.matrix === undefined) return null;
  const matrix = strategy.matrix;
  if (!isMap(matrix)) throw new Error('the matrix is not a map');
  const keys = Object.keys(matrix).filter((k) => k !== 'include' && k !== 'exclude');
  const maps = (key) => {
    if (!Object.hasOwn(matrix, key)) return NO_LIST;
    const source = matrixSource(matrix, key, `the matrix ${key}`);
    if (source.list) checkMaps(source.list, source.what);
    return source;
  };
  return {
    axes: keys.map((key) => [key, matrixSource(matrix, key, `the matrix axis ${key}`)]),
    excluded: maps('exclude'),
    included: maps('include'),
  };
}

function resolveMatrix(read, event) {
  if (!read) return null;
  return {
    axes: read.axes.map(([key, source]) => [key, matrixList(source, event)]),
    excluded: matrixMaps(read.excluded, event),
    included: matrixMaps(read.included, event),
  };
}

function expandMatrix(read) {
  if (!read) return [null];
  const keys = read.axes.map(([key]) => key);
  let combos = keys.length ? [{}] : [];
  for (const [key, values] of read.axes) {
    if (values.length === 0) throw new Error(`the matrix axis ${key} has no value`);
    combos = combos.flatMap((c) => values.map((v) => ({ ...c, [key]: v })));
  }
  combos = combos.filter((c) => !read.excluded.some((ex) => Object.entries(ex).every(([k, v]) => equal(c[k], v))));
  const original = [...combos];
  for (const inc of read.included) {
    const hits = keys.length ? original.filter((c) => keys.every((k) => !(k in inc) || equal(c[k], inc[k]))) : [];
    if (hits.length === 0) combos.push({ ...inc });
    else for (const hit of hits) Object.assign(hit, inc);
  }
  if (combos.length === 0) throw new Error('the matrix expands to no job');
  return combos;
}

const worst = (a, b) =>
  a === 'skipped' || b === 'skipped' ? 'skipped' : a === 'conditional' || b === 'conditional' ? 'conditional' : 'run';

function ifStatus(field, lookup, needs) {
  const implicit = needs.map((need) => need.status).reduce(worst, 'run');
  if (field === undefined) return implicit;
  const status = statusChecks(needs);
  const v = evaluate(String(field).replace(WRAPPED, '$1'), lookup, status);
  const result = truthiness(v) === null || failing(v) ? 'conditional' : truthiness(v) ? 'run' : 'skipped';
  return status.called ? result : worst(result, implicit);
}

function localWorkflow(uses, root) {
  if (uses === undefined) return null;
  const file = LOCAL_WORKFLOW.exec(String(uses))?.[1];
  if (!file) throw new Error(`uses ${uses}, and this script reads only ./${WORKFLOWS}/<file>`);
  if (!existsSync(`${root}/${WORKFLOWS}/${file}`)) throw new Error(`uses ${uses}, which is not a file`);
  return file;
}

function nameOf(id, job, combo) {
  if (job.name) return renderName(String(job.name), combo);
  if (!combo) return id;
  const values = Object.values(combo);
  if (values.some((v) => v instanceof Object)) throw new Error('a matrix with a list or map value needs a name');
  return `${id} (${values.join(', ')})`;
}

function needIdsOf(job, jobs) {
  const ids = [job.needs ?? []].flat();
  const missing = ids.find((need) => !Object.hasOwn(jobs, need));
  if (missing !== undefined) throw new Error(`needs ${missing}, which is not a job of this workflow`);
  return ids;
}

function planJob(job, { root, event, needIds, needs, outer, prefix, id }) {
  const local = localWorkflow(job.uses, root);
  const status = worst(ifStatus(job.if, contextOf(event, needIds), needs), outer);
  if (job.name) checkName(String(job.name));
  const matrix = readMatrix(job.strategy);
  if (status === 'skipped') return [{ name: prefix + id, status, local }];
  return expandMatrix(resolveMatrix(matrix, event)).map((combo) => ({
    name: prefix + nameOf(id, job, combo),
    status,
    local,
  }));
}

const callStatus = (called) =>
  called.some((entry) => entry.status === 'run')
    ? 'run'
    : called.some((entry) => entry.status === 'conditional')
      ? 'conditional'
      : 'skipped';

function readWorkflow(root, file) {
  const doc = parse(readFileSync(`${root}/${WORKFLOWS}/${file}`, 'utf8'));
  if (!isMap(doc)) throw new Error(`${file} has no jobs`);
  return doc;
}

function workflowJobs(root, file, event, outer = 'run', prefix = '') {
  const jobs = readWorkflow(root, file).jobs;
  if (!isMap(jobs) || Object.keys(jobs).length === 0) throw new Error(`${file} has no jobs`);
  const memo = new Map();
  const resolve = (id) => {
    if (!memo.has(id)) memo.set(id, jobEntries(id));
    return memo.get(id);
  };
  const jobEntries = (id) => {
    const job = jobs[id];
    const where = `${file} job ${id}`;
    const needIds = within(where, () => needIdsOf(job, jobs));
    const needs = needIds.map((need) => resolve(need));
    const plan = within(where, () => planJob(job, { root, event, needIds, needs, outer, prefix, id }));
    const statuses = [];
    const entries = plan.flatMap(({ name, status, local }) => {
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
  const triggers = Object.fromEntries(files.map((f) => [f, triggersOf(readWorkflow(root, f))]));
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

if (isMainModule(import.meta.url)) main();
