import { spawnSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ALL_ARMS } from '../scripts/token-eval/arms.mjs';
import { FORBIDDEN } from '../scripts/token-eval/g5-draw.mjs';
import { gitBash } from '../scripts/token-eval/homes.mjs';

vi.setConfig({ testTimeout: 150_000 });
const win = process.platform === 'win32';
const REPO = path.resolve(__dirname, '..').replace(/\\/g, '/');
const PINNED_FLAGS = '-p --restricted --strict-mcp-config --tools Read,Write --permission-mode acceptEdits --model claude-opus-5-5 --effort high --output-format json';
const OPUS = 'claude-opus-5-5';
const LABEL_DIR = 'scripts/token-eval/g5r2/label';
const BATCH = 'b1';
const WAVE = 'w1';
const POOL_NAME = `${BATCH}-${WAVE}`;
const FAKE_CLAUDE = `#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const env = process.env;
if (args[0] === '--version') {
  console.log(env.FAKE_VERSION ?? '9.9.9 (Claude Code)');
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
const canary = prompt.includes('Contents of');
fs.appendFileSync(env.FAKE_LOG, JSON.stringify({ kind: canary ? 'canary' : 'labeller', cwd: process.cwd().replace(/\\\\/g, '/'), args }) + '\\n');
const reply = (result, model) => {
  if (env.FAKE_RAW && !canary) return console.log(env.FAKE_RAW);
  console.log(JSON.stringify({ type: 'result', is_error: false, result, session_id: crypto.randomUUID(), modelUsage: { [model]: {} } }));
};
if (canary) {
  reply(env.FAKE_CANARY ?? 'NONE', env.FAKE_CANARY_MODEL ?? 'claude-opus-5-5');
  process.exit(0);
}
const file = path.join(process.cwd(), 'labels.tsv');
let seen = 0;
const rows = fs.readFileSync(file, 'utf8').split('\\n').map((line) => {
  if (!line || line.startsWith('#')) return line;
  seen += 1;
  if (env.FAKE_PARTIAL && seen > 1) return line;
  const [id] = line.split('\\t');
  return [id, env.FAKE_LABEL ?? 'pass', env.FAKE_NOTE ?? ''].join('\\t');
});
fs.writeFileSync(file, rows.join('\\n'));
if (env.FAKE_EXTRA) fs.writeFileSync(path.join(process.cwd(), env.FAKE_EXTRA), 'x');
reply('done', env.FAKE_MODEL ?? 'claude-opus-5-5');
process.exit(Number(env.FAKE_EXIT ?? 0));
`;

interface Run { readonly code: number | null; readonly out: string }
interface Session { flags: string; version: string; briefSha256: string; canary: string; canaryModels: string[]; models: string[]; exitCode: number; labelsSha256: string }
interface Call { readonly kind: string; readonly cwd: string; readonly args: string[] }

const read = (file: string): string => fs.readFileSync(file, 'utf8');
const put = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const posix = (p: string): string => p.replace(/\\/g, '/');
const sha = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const run = (cmd: string, args: string[], env: Record<string, string> = {}): Run => {
  const r = spawnSync(cmd, args, { env: { ...process.env, ...env }, encoding: 'utf8', windowsHide: true, timeout: 110_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};
const bash = (script: string, args: string[], env: Record<string, string> = {}): Run => run(gitBash(process.env, []), [script, ...args], env);

const pairText = (id: string, body = 'The follow-up asks for a test.'): string => `# Pair ${id}\n\n${body}\n\nCo-Authored-By: Claude [model] <noreply@anthropic.com>\n`;
const labelsTemplate = (ids: string[]): string => `# id\tlabel (pass|fail|na)\tnote\n${ids.map((id) => `${id}\t\t`).join('\n')}\n`;
const FOLDERS: Record<string, string[]> = { 'fk-a': ['p1', 'p2', 'p3'], 'fk-b': ['p1', 'p2'] };

function makeBatch(root: string): void {
  for (const [name, ids] of Object.entries(FOLDERS)) {
    const g5 = `${root}/${BATCH}/${name}/run/g5`;
    for (const id of ids) {
      put(`${g5}/reader-r2/${id}.md`, pairText(id));
      put(`${g5}/reader-r1/${id}.md`, pairText(id, 'ROUND ONE SENTINEL'));
    }
    put(`${g5}/reader-r2/labels.tsv`, labelsTemplate(ids));
    put(`${g5}/reader-r1/labels.tsv`, labelsTemplate(ids));
  }
}

interface Kit { readonly co: string; readonly env: Record<string, string>; readonly briefSha: string }
let tmp = '';
let kit: Kit;
let source = '';
let pooled = '';
let labelled = '';
let counter = 0;

function makeKit(name: string, briefSha: string | null): Kit {
  const dir = `${tmp}/${name}`;
  const co = `${dir}/co`;
  fs.cpSync(`${REPO}/scripts`, `${co}/scripts`, { recursive: true });
  put(`${dir}/brief.md`, 'Label each pair pass, fail or na.\n');
  const fake = `${dir}/fake-claude.mjs`;
  put(fake, FAKE_CLAUDE);
  fs.chmodSync(fake, 0o755);
  const sum = briefSha ?? sha(`${dir}/brief.md`);
  const pins = read(`${REPO}/${LABEL_DIR}/label-pins.sh`).replace(/^LABEL_VERSION=.*$/m, 'LABEL_VERSION=9.9.9').replace(/^LABEL_BRIEF_SHA256=.*$/m, `LABEL_BRIEF_SHA256=${briefSha === '' ? '' : sum}`);
  put(`${co}/${LABEL_DIR}/label-pins.sh`, pins);
  return { co, briefSha: sum, env: { Z0_G5R2_CLAUDE: fake, Z0_G5R2_BRIEF: `${dir}/brief.md` } };
}

const fresh = (template: string): string => {
  const dir = `${tmp}/run${(counter += 1)}`;
  fs.cpSync(template, dir, { recursive: true });
  return dir;
};
const logOf = (root: string): string => `${root}/calls.jsonl`;
const calls = (root: string): Call[] => (fs.existsSync(logOf(root)) ? read(logOf(root)).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Call) : []);
const poolDir = (root: string): string => `${root}/scored/g5r2/${POOL_NAME}`;
const pairsDir = (root: string): string => `${poolDir(root)}/pairs`;
const labelsFile = (root: string): string => `${pairsDir(root)}/labels.tsv`;
const recordFile = (root: string): string => `${poolDir(root)}/launch-record.json`;
const target = (root: string, name = 'fk-a'): string => `${root}/${BATCH}/${name}/run/g5/reader-r2/labels.tsv`;

const poolRun = (root: string, folders = Object.keys(FOLDERS).map((f) => `${f}@r2`), dest = pairsDir(root)): Run =>
  run(process.execPath, [`${kit.co}/${LABEL_DIR}/g5-pool-r4.mjs`, 'pool', dest, ...folders], { Z0_R4_BATCH: `${root}/${BATCH}` });
const scanRun = (...files: string[]): Run => run(process.execPath, [`${kit.co}/${LABEL_DIR}/g5-pool-r4.mjs`, 'scan', ...files]);
const labelRun = (root: string, extra: Record<string, string> = {}, k: Kit = kit): Run =>
  bash(`${k.co}/scripts/token-eval/r4-launch/s4-g5r2.sh`, [k.co, root, 'label', POOL_NAME], { ...k.env, FAKE_LOG: logOf(root), ...extra });
const canaryRun = (root: string, extra: Record<string, string> = {}): Run =>
  bash(`${kit.co}/scripts/token-eval/r4-launch/s4-g5r2.sh`, [kit.co, root, 'canary', POOL_NAME], { ...kit.env, FAKE_LOG: logOf(root), ...extra });
const placeRun = (root: string): Run => bash(`${kit.co}/${LABEL_DIR}/place-wave-r2.sh`, ['--root', root, '--checkout', kit.co, WAVE, BATCH]);

function editRecord(root: string, edit: (sessions: Session[]) => void): void {
  const record = JSON.parse(read(recordFile(root))) as { sessions: Session[] };
  edit(record.sessions);
  put(recordFile(root), JSON.stringify(record));
}
const reseal = (root: string): void => editRecord(root, (s) => { s[s.length - 1].labelsSha256 = sha(labelsFile(root)); });
function editLabels(root: string, edit: (rows: string[][]) => void): void {
  const [header, ...lines] = read(labelsFile(root)).split('\n').filter(Boolean);
  const rows = lines.map((l) => l.split('\t'));
  edit(rows);
  put(labelsFile(root), `${[header, ...rows.map((r) => r.join('\t'))].join('\n')}\n`);
}
const setNote = (root: string, note: string): void => {
  editLabels(root, (rows) => { rows[0][2] = note; });
  reseal(root);
};
const editPair = (root: string, edit: (text: string) => string): void => {
  const file = `${pairsDir(root)}/q01.md`;
  put(file, edit(read(file)));
};
const untouched = (root: string): void => {
  for (const [name, ids] of Object.entries(FOLDERS)) expect(read(target(root, name))).toBe(labelsTemplate(ids));
};

beforeAll(() => {
  if (!win) return;
  tmp = posix(fs.mkdtempSync(path.join(os.tmpdir(), 'g5r2-label-')));
  kit = makeKit('kit', null);
  source = `${tmp}/source`;
  makeBatch(source);
  pooled = `${tmp}/pooled`;
  fs.cpSync(source, pooled, { recursive: true });
  const pool = poolRun(pooled);
  if (pool.code !== 0) throw new Error(pool.out);
  labelled = `${tmp}/labelled`;
  fs.cpSync(pooled, labelled, { recursive: true });
  const label = labelRun(labelled);
  if (label.code !== 0) throw new Error(label.out);
}, 240_000);
afterAll(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

const plantedFiles = (items: readonly string[], text: (item: string) => string): string[] =>
  items.map((item, i) => {
    const file = `${tmp}/plant-${(counter += 1)}-${i}.md`;
    put(file, text(item));
    return file;
  });
const stopLine = (r: Run): string => r.out.split('\n').find((l) => /^(Error: )?STOP:/.test(l)) ?? '';

describe.skipIf(!win)('g5-pool-r4.mjs: the pool and the scan', () => {
  it('pools only the round 2 folders under random ids and prints the distinct trailers; a lower-case arm code and a whole-word look-alike pass the scan', () => {
    const root = fresh(source);
    const r = poolRun(root);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('5 pairs from 2 folders pooled');
    expect(r.out).toContain('trailer 5 Co-Authored-By: Claude [model] <noreply@anthropic.com>');
    expect(fs.readdirSync(pairsDir(root)).sort()).toEqual(['labels.tsv', 'q01.md', 'q02.md', 'q03.md', 'q04.md', 'q05.md']);
    expect(fs.readdirSync(pairsDir(root)).map((f) => read(`${pairsDir(root)}/${f}`)).join('')).not.toContain('ROUND ONE SENTINEL');
    const lookAlikes = plantedFiles([ALL_ARMS[0].toLowerCase(), 'octopus', 'sonnets', 'Fabled'], (word) => `# Pair p1\n\nthe ${word} case\n`);
    expect(scanRun(...lookAlikes).code).toBe(0);
  });

  it.each([
    ['an arm code', `ran on ${ALL_ARMS[3]} today`, 'arm code 1', ALL_ARMS[3]],
    ['a model name', 'Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>', 'model name 1', 'Sonnet'],
    ['a forbidden string', 'see the hippo-home folder', 'hidden string 2', 'hippo-home'],
  ])('stops on %s in a pair file and writes nothing', (_name, body, kind, planted) => {
    const root = fresh(source);
    put(`${root}/${BATCH}/fk-a/run/g5/reader-r2/p2.md`, pairText('p2', body));
    const r = poolRun(root);
    expect(r.code).not.toBe(0);
    expect(stopLine(r)).toContain(`fk-a@r2/p2.md (${kind})`);
    expect(stopLine(r)).not.toContain(planted);
    expect(fs.existsSync(pairsDir(root))).toBe(false);
  });
});

describe.skipIf(!win)('s4-g5r2.sh: the canary and the labeller launch', () => {
  it('runs the canary first, then the labeller, both with the pinned flags in the pairs folder, and writes the record itself', () => {
    const root = fresh(pooled);
    const r = labelRun(root);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain(`label ${POOL_NAME}: all rows filled, session 1 recorded`);
    const log = calls(root);
    expect(log.map((c) => c.kind)).toEqual(['canary', 'labeller']);
    for (const c of log) {
      expect(c.args.join(' ')).toBe(PINNED_FLAGS);
      expect(c.cwd.toLowerCase()).toBe(posix(pairsDir(root)).toLowerCase());
    }
    const record = JSON.parse(read(recordFile(root))) as { sessions: Session[] };
    expect(record.sessions).toHaveLength(1);
    expect(record.sessions[0]).toMatchObject({ flags: PINNED_FLAGS, version: '9.9.9', briefSha256: kit.briefSha, canary: 'NONE', canaryModels: [OPUS], models: [OPUS], exitCode: 0, labelsSha256: sha(labelsFile(root)) });
    expect(fs.readdirSync(pairsDir(root)).filter((f) => f !== 'labels.tsv' && !/^q\d+\.md$/.test(f))).toEqual([]);
  });

  it('stops on a canary answer other than NONE before the labeller starts, and writes no record', () => {
    const root = fresh(pooled);
    const r = labelRun(root, { FAKE_CANARY: 'C:/x/CLAUDE.md' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('canary answered C:/x/CLAUDE.md, not NONE');
    expect(calls(root).map((c) => c.kind)).toEqual(['canary']);
    expect(fs.existsSync(recordFile(root))).toBe(false);
  });

  it('stops when claude --version is not the pinned version, before any model call', () => {
    const root = fresh(pooled);
    const r = labelRun(root, { FAKE_VERSION: '9.9.8 (Claude Code)' });
    expect(r.code).toBe(1);
    expect(r.out).toContain('claude --version gives 9.9.8, the pinned version is 9.9.9');
    expect(calls(root)).toEqual([]);
  });

  it('gives a stopped session a second canary and a second record, and place accepts both', () => {
    const root = fresh(pooled);
    const first = labelRun(root, { FAKE_PARTIAL: '1' });
    expect(first.code).toBe(1);
    expect(first.out).toContain('run label again for a second canary and record');
    const second = labelRun(root);
    expect(second.code, second.out).toBe(0);
    expect(calls(root).map((c) => c.kind)).toEqual(['canary', 'labeller', 'canary', 'labeller']);
    expect(JSON.parse(read(recordFile(root))).sessions).toHaveLength(2);
    const p = placeRun(root);
    expect(p.code, p.out).toBe(0);
    expect(p.out).toContain('launch record ok: 2 sessions');
  });
});

describe.skipIf(!win)('place-wave-r2.sh: the row checks and the refusals', () => {
  it('copies each folder\'s labels into reader-r2 only and keeps the header', () => {
    const root = fresh(labelled);
    const r = placeRun(root);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('6 files clean');
    expect(r.out).toContain(`wave ${WAVE} batch ${BATCH} placed, hash`);
    for (const [name, ids] of Object.entries(FOLDERS)) {
      expect(read(target(root, name))).toBe(`# id\tlabel (pass|fail|na)\tnote\n${ids.map((id) => `${id}\tpass\t`).join('\n')}\n`);
      expect(read(`${root}/${BATCH}/${name}/run/g5/reader-r1/labels.tsv`)).toBe(labelsTemplate(ids));
    }
  });

  it.each([
    ['no launch record', (root: string) => fs.rmSync(recordFile(root)), 'no launch record'],
    ['a record off the pinned flags', (root: string) => editRecord(root, (s) => { s[0].flags = s[0].flags.replace('--effort high', '--effort low'); }), 'session 1 flags are not the pinned line'],
    ['a canary other than NONE', (root: string) => editRecord(root, (s) => { s[0].canary = 'C:/Users/x/CLAUDE.md'; }), 'session 1 canary is not NONE'],
    ['a labels.tsv sha256 that differs from the record', (root: string) => editLabels(root, (rows) => { rows[0][1] = 'fail'; }), 'labels.tsv changed after the last session'],
    ['a case-sensitive arm code in labels.tsv', (root: string) => setNote(root, `ran on ${ALL_ARMS[0]} today`), 'labels.tsv (arm code 1)'],
    ['a model name in a pair file', (root: string) => editPair(root, (t) => `${t}\nCo-Authored-By: Claude Opus 5 <noreply@anthropic.com>\n`), 'q01.md (model name 1)'],
    ['a file besides q*.md and labels.tsv in the session folder', (root: string) => put(`${pairsDir(root)}/g5-pool-map.json`, '[]'), 'the session folder holds 1 files besides q*.md and labels.tsv'],
  ])('refuses %s, and places nothing', (_name, mutate, text) => {
    const root = fresh(labelled);
    mutate(root);
    const r = placeRun(root);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`STOP wave ${WAVE} batch ${BATCH}:`);
    expect(r.out).toContain(text);
    expect(r.out).not.toContain(ALL_ARMS[0]);
    untouched(root);
  });
});
