import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMemory } from './default-half-life-memory.js';
import { makeRoot } from './make-root.js';
import { writeEntry } from './root-forms.js';

const BENCH = resolve('benchmarks/speed/http-prompt-hook.mjs');
const DIST_IMPORT = /^import \{([^}]+)\} from '\.\.\/\.\.\/dist\/([^']+)';$/gm;

const WORKING_EXPORTS = new Map(
  Object.entries({
    authCreateHookKey: 'async () => ({ plaintext: "fake-key" })',
    cliApiContext: '() => ({ store: {} })',
    registerWorkspace: '() => {}',
    PROMPT_RECALL_MS: '4000',
    blockHash:
      '(text) => process.getBuiltinModule("node:crypto").createHash("sha256").update(text).digest("hex").slice(0, 16)',
    envPromptRecallMs:
      '() => (process.env.HIPPO_PROMPT_RECALL_MS ? Number(process.env.HIPPO_PROMPT_RECALL_MS) : undefined)',
  }),
);

const BENCH_PIN = 'the bench pin each turn may send';
const BENCH_RECALLED = 'run the tests for the http server with npm test before you push';
const PIN_HEADING = '## Project Memory (1 entries, 12 tokens)';
const RECALL_HEADER = '## Prompt-Relevant Memory (1 entries, 14 tokens)';
const RECALL_BLOCK = `${RECALL_HEADER}\n\n- **[observed] ${BENCH_RECALLED}**`;
const QUOTED_RECALL_BLOCK = `${RECALL_BLOCK}\n- **[observed] the old hook printed\n${RECALL_HEADER}\nabove this line**`;
const LEDGER_ROW =
  'INSERT INTO delivery_events (ts, ledger_version, runtime, event_type, surface, store_hash, write_store, ' +
  "session_state, block_state, session_id, prompt_hash, recall_hash) VALUES (?, 1, 'fake', 'prompt-submit', " +
  "'fake', 'fake', 'fake', 'fake', 'fake', ?, ?, ?)";

const FAKE_HIPPO_BIN = `import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const log = join(repo, 'prompts.log');
const planFile = join(repo, 'serve-plan.json');
const plan = existsSync(planFile) ? JSON.parse(readFileSync(planFile, 'utf8')) : {};
const budgetMs = Number(process.env.HIPPO_PROMPT_RECALL_MS ?? 4000);
const requestMs = Number(process.env.HIPPO_REQUEST_DEADLINE_MS ?? 120000);
appendFileSync(join(repo, 'runs.log'), process.argv[2] + '\\n');
const hookReply = (context) =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } });
const pinBlock = ${JSON.stringify(`${PIN_HEADING}\n\n- **[observed] `)} + (plan.pinText ?? ${JSON.stringify(BENCH_PIN)}) + '**';
const pinned = hookReply(pinBlock);
const quoted = (at) => (plan.quotedRecall ?? []).includes(at);
const recallBlock = (at) => (quoted(at) ? ${JSON.stringify(QUOTED_RECALL_BLOCK)} : ${JSON.stringify(RECALL_BLOCK)});
const recalled = (at) => hookReply(pinBlock + '\\n\\n' + recallBlock(at));
const hash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const book = (at, sent, recallHash) => {
  const inGlobal = (plan.globalRows ?? []).includes(at);
  const db = new DatabaseSync(join(inGlobal ? process.env.HIPPO_HOME : join(sent.cwd, '.hippo'), 'hippo.db'));
  const rows = (plan.noRow ?? []).includes(at) ? 0 : (plan.twice ?? []).includes(at) ? 2 : 1;
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const row = db.prepare(${JSON.stringify(LEDGER_ROW)});
    for (let n = 0; n < rows; n++) row.run(new Date().toISOString(), sent.session_id, hash(sent.prompt), recallHash);
  } finally {
    db.close();
  }
};
let turn = 0;
let paused = false;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const at = turn++;
    const sent = JSON.parse(body);
    appendFileSync(log, sent.prompt + '\\n');
    const recallOn = req.headers['x-claude-hippo-recall'] !== 'off';
    if (recallOn && requestMs > 0 && plan.workerMiss === at) paused = true;
    const slowRecall = recallOn && !paused && (plan.late ?? []).includes(at);
    const recallMs = slowRecall ? Math.min(plan.lateMs, budgetMs) : 0;
    const recallFails = recallOn && (plan.recallFails ?? []).includes(at);
    if (recallFails) process.stderr.write('prompt recall failed, so the turn sends the pins alone: fake\\n');
    const pinsAlone =
      paused || recallFails || (slowRecall && plan.lateMs >= budgetMs) || (plan.pinsAlone ?? []).includes(at);
    const replyMs = ((plan.slow ?? []).includes(at) ? plan.slowMs : 0) + recallMs;
    if (requestMs > 0 && replyMs > requestMs) {
      setTimeout(() => { res.writeHead(504); res.end(); }, requestMs);
      return;
    }
    const recallHash = pinsAlone ? null : hash(recallBlock(at));
    if ((plan.tokenWarn ?? []).includes(at)) process.stderr.write('prompt hook ledger write failed: fake\\n');
    if ((plan.rowFails ?? []).includes(at)) process.stderr.write('delivery ledger write failed: fake\\n');
    else if ((plan.lateRow ?? []).includes(at)) setTimeout(() => book(at, sent, recallHash), replyMs + 300);
    else book(at, sent, recallHash);
    setTimeout(() => {
      if (plan.failFirst && at === 0) { res.writeHead(503); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(pinsAlone ? pinned : recalled(at));
    }, replyMs);
  });
});
if (process.argv[2] === 'context' && plan.cliFails) {
  process.stderr.write('fake cli failure\\n');
  process.exit(1);
}
if (process.argv[2] === 'context') process.stdout.write((readFileSync(0, 'utf8').trim() ? recalled(0) : pinned) + '\\n');
if (process.argv[2] === 'serve') {
  server.listen(0, '127.0.0.1', () => {
    process.stdout.write('listening on http://127.0.0.1:' + server.address().port + ' (fake)\\npress Ctrl+C to stop\\n');
  });
}
`;

interface DistImport {
  readonly file: string;
  readonly names: readonly string[];
}

function benchDistImports(): DistImport[] {
  return [...readFileSync(BENCH, 'utf8').matchAll(DIST_IMPORT)].map(([, names = '', file = '']) => ({
    file,
    names: names.split(',').map((name) => name.trim()),
  }));
}

export interface ServePlan {
  readonly failFirst?: boolean;
  readonly slow?: readonly number[];
  readonly slowMs?: number;
  readonly late?: readonly number[];
  readonly lateMs?: number;
  readonly pinsAlone?: readonly number[];
  readonly workerMiss?: number;
  readonly cliFails?: boolean;
  readonly pinText?: string;
  readonly recallFails?: readonly number[];
  readonly quotedRecall?: readonly number[];
  readonly noRow?: readonly number[];
  readonly twice?: readonly number[];
  readonly globalRows?: readonly number[];
  readonly lateRow?: readonly number[];
  readonly rowFails?: readonly number[];
  readonly tokenWarn?: readonly number[];
}

export interface FakeBuild {
  readonly firstImportTail?: string;
  readonly working?: boolean;
  readonly dist?: Readonly<Record<string, string>>;
  readonly plan?: ServePlan;
}

function writeDist(repo: string, file: string, text: string): void {
  mkdirSync(dirname(join(repo, 'dist', file)), { recursive: true });
  writeFileSync(join(repo, 'dist', file), text);
}

export function fakeBenchRepo(root: string, name: string, build: FakeBuild = {}): string {
  const repo = join(root, name);
  mkdirSync(join(repo, 'benchmarks', 'speed'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{"type":"module"}');
  const imports = benchDistImports();
  if (imports.length === 0) throw new Error(`${BENCH} imports nothing from dist, so the fake build has no stubs`);
  const values = build.working === true ? WORKING_EXPORTS : new Map<string, string>();
  for (const [i, { file, names }] of imports.entries()) {
    const exported = names.map((n) => `export const ${n} = ${values.get(n) ?? '0'};\n`).join('');
    writeDist(repo, file, `${exported}${i === 0 ? (build.firstImportTail ?? '') : ''}`);
  }
  for (const [file, text] of Object.entries(build.dist ?? {})) writeDist(repo, file, text);
  if (build.working === true) {
    mkdirSync(join(repo, 'bin'));
    writeFileSync(join(repo, 'bin', 'hippo.js'), FAKE_HIPPO_BIN);
    writeFileSync(join(repo, 'serve-plan.json'), JSON.stringify(build.plan ?? {}));
  }
  return repo;
}

function storeCopy(root: string, stores: string, name: string): void {
  mkdirSync(join(stores, name, '.hippo'), { recursive: true });
  const db = new DatabaseSync(join(root, 'hippo.db'));
  try {
    db.exec(`VACUUM INTO '${join(stores, name, '.hippo', 'hippo.db').replaceAll("'", "''")}'`);
  } finally {
    db.close();
  }
}

export function benchStores(root: string, alsoRecalled: readonly string[] = []): string {
  const stores = join(root, 'stores');
  const project = makeRoot('bench-project');
  writeEntry(project, { ...createMemory(BENCH_PIN), pinned: true });
  for (const text of [BENCH_RECALLED, ...alsoRecalled]) writeEntry(project, createMemory(text));
  storeCopy(makeRoot('bench-global'), stores, 'global');
  storeCopy(project, stores, 'project');
  return stores;
}

export interface OlderRow {
  readonly store: 'global' | 'project';
  readonly session: string;
  readonly prompt: string;
}

export function addOlderPromptRows(stores: string, rows: readonly OlderRow[]): void {
  for (const { store, session, prompt } of rows) {
    const db = new DatabaseSync(join(stores, store, '.hippo', 'hippo.db'));
    try {
      const promptHash = createHash('sha256').update(prompt).digest('hex').slice(0, 16);
      db.prepare(LEDGER_ROW).run(new Date().toISOString(), session, promptHash, 'older-recall');
    } finally {
      db.close();
    }
  }
}
