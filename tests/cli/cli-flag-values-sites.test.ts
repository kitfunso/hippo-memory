// A text flag with no value (`--summary` and nothing after it) exits 1; before, parseArgs's `true` was stored as the text "true".
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { memoryList } from '../../src/api/memories/memories.js';
import { parseArgs } from '../../src/cli.js';
import { cliApiContext } from '../../src/surface/cli/api-context.js';
import { handleHandoff } from '../../src/surface/cli/handoff.js';
import { handleSession } from '../../src/surface/cli/session.js';
import { handleSnapshot, handleWm } from '../../src/surface/cli/continuity.js';
import { handleConflicts, handleResolve } from '../../src/surface/cli/conflicts.js';
import { handleDecide } from '../../src/surface/cli/decisions.js';
import { handleIncident } from '../../src/surface/cli/incidents.js';
import { handlePolicy } from '../../src/surface/cli/playbooks.js';
import { handlePredict } from '../../src/surface/cli/predictions.js';
import { handleOutcome } from '../../src/surface/cli/curate.js';
import { handleContext } from '../../src/surface/cli/context.js';
import { handleEval } from '../../src/surface/cli/eval.js';
import { handleExplain } from '../../src/surface/cli/explain.js';
import type { CliFlags, CommandContext } from '../../src/surface/cli/flag-values.js';
import { handleGoal } from '../../src/surface/cli/goals.js';
import { handleRecall } from '../../src/surface/cli/recall.js';
import { parseRecallFlags } from '../../src/surface/cli/recall-flags.js';
import { handleRemember } from '../../src/surface/cli/remember.js';
import { handleTrace } from '../../src/surface/cli/trace.js';
import { handleCapture } from '../../src/surface/cli/hooks/capture.js';
import { handleExport } from '../../src/surface/cli/transfer.js';
import { handleImport } from '../../src/surface/cli/memory-import.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore, openStoreAt } from '../_helpers/make-root.js';
import { both, forAll, type Gen, int, just, map, oneOf, pick } from '../_helpers/property.js';
import { replaceDetectedConflicts, writeEntry } from '../_helpers/root-forms.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { COMMANDS } from '../../src/surface/cli/verbs.js';
import type { VerbSpec } from '../../src/surface/cli/verb-row.js';

const STEPS = JSON.stringify([{ action: 'ran the build', observation: 'it passed' }]);

let root = '';
const c = (args: string[], flags: CliFlags): CommandContext => ({ hippoRoot: root, tenantId: 'default', args, flags });

async function stored() {
  const ctx = cliApiContext(root, 'default');
  const { sessions } = ctx.store;
  return {
    snapshot: Boolean(await sessions.loadSnapshot('default', {}, null)),
    events: (await sessions.read('default', 'event', { limit: 50 })).length,
    handoff: Boolean(await sessions.read('default', 'handoff', { sessionId: null }, null)),
    working: (await sessions.read('default', 'working_memory', { limit: 50 })).length,
    memories: (await memoryList(ctx)).length,
  };
}
const sessionsOf = (hippoRoot: string) => cliApiContext(hippoRoot, 'default').store.sessions;
const NOTHING = { snapshot: false, events: 0, handoff: false, working: 0, memories: 0 };

beforeEach(() => {
  root = makeRoot('flag-sites', { config: { embeddings: { enabled: false } } });
  vi.stubEnv('HIPPO_HOME', join(root, 'global'));
  vi.stubEnv('HIPPO_TENANT', '');
});

afterEach(() => {
  removeDir(root);
});

type Row = readonly [label: string, flag: string, run: () => void | Promise<void>];

const VALUE_LESS: readonly Row[] = [
  ['snapshot save', 'task', () => handleSnapshot(c(['save'], { task: true, summary: 's', 'next-step': 'n' }))],
  ['snapshot save', 'summary', () => handleSnapshot(c(['save'], { task: 't', summary: true, 'next-step': 'n' }))],
  ['snapshot save', 'next-step', () => handleSnapshot(c(['save'], { task: 't', summary: 's', 'next-step': true }))],
  [
    'snapshot save',
    'source',
    () => handleSnapshot(c(['save'], { task: 't', summary: 's', 'next-step': 'n', source: true })),
  ],
  ['session log', 'content', () => handleSession(c(['log'], { id: 's1', content: true }))],
  ['session log', 'type', () => handleSession(c(['log'], { id: 's1', content: 'c', type: true }))],
  [
    'session complete',
    'summary',
    () => handleSession(c(['complete'], { session: 's1', outcome: 'success', summary: true })),
  ],
  ['handoff create', 'summary', () => handleHandoff(c(['create'], { summary: true }))],
  ['handoff create', 'next', () => handleHandoff(c(['create'], { summary: 'x', next: true }))],
  ['handoff create', 'session', () => handleHandoff(c(['create'], { summary: 'x', session: true }))],
  ['wm push', 'content', () => handleWm(c(['push'], { content: true }))],
  ['wm push', 'scope', () => handleWm(c(['push'], { content: 'c', scope: true }))],
  ['wm clear', 'session', () => handleWm(c(['clear'], { session: true }))],
  ['trace record', 'task', () => handleTrace(c(['record'], { task: true, steps: STEPS, outcome: 'success' }))],
  [
    'trace record',
    'source',
    () => handleTrace(c(['record'], { task: 't', steps: STEPS, outcome: 'success', source: true })),
  ],
  ['remember', 'scope', () => handleRemember(c(['the deploy runs at noon'], { scope: true }))],
  ['remember', 'lead-in', () => handleRemember(c(['the deploy runs at noon'], { 'lead-in': true }))],
  ['export', 'format', () => handleExport(c([], { format: true }))],
  ['import', 'file', () => handleImport(c([], { file: true }))],
  ['import', 'chatgpt', () => handleImport(c([], { chatgpt: true }))],
  ['import', 'vault', () => handleImport(c([], { vault: true }))],
  ['recall', 'goal', () => handleRecall(c(['deploy'], { goal: true }))],
  ['recall', 'reranker', () => handleRecall(c(['deploy'], { reranker: true }))],
  ['recall', 'outcome', () => handleRecall(c(['deploy'], { outcome: true }))],
  ['context', 'format', () => handleContext(c([], { format: true }))],
  ['conflicts', 'status', () => handleConflicts(c([], { status: true }))],
  ['outcome', 'id', () => handleOutcome(c([], { good: true, id: true }))],
  ['resolve', 'keep', () => handleResolve(c(['1'], { keep: true }))],
  ['eval', 'compare', () => handleEval(c(['corpus.json'], { compare: true }))],
  ['goal push', 'session-id', () => handleGoal(c(['push', 'ship it'], { 'session-id': true }))],
  ['capture', 'file', () => handleCapture(c([], { file: true }))],
  ['decide', 'context', () => handleDecide(c(['ban force pushes'], { context: true }))],
  ['incident', 'context', () => handleIncident(c(['the queue stalled'], { context: true }))],
  ['policy new', 'to', () => handlePolicy(c(['new', 'retention'], { text: '90 days', to: true }))],
  ['predict', 'target', () => handlePredict(c(['the move slips'], { class: 'move', target: true }))],
  ['predict', 'estimate', () => handlePredict(c(['the move slips'], { class: 'move', estimate: true }))],
  ['predict close', 'actual', () => handlePredict(c(['close', '1'], { state: 'closed', actual: true }))],
  ['predict close', 'note', () => handlePredict(c(['close', '1'], { state: 'closed', note: true }))],
];

describe('a text flag with no value', () => {
  it.each(VALUE_LESS)('%s --%s exits 1 and stores nothing', async (_label, flag, run) => {
    const result = await runInProcess(run);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`--${flag} requires a value`);
    expect(await stored()).toEqual(NOTHING);
  });
});

describe('a flag for a number from 0 to 1', () => {
  const corpus = () => {
    const file = join(root, 'corpus.json');
    writeFileSync(file, JSON.stringify({ cases: [{ id: 'one', query: 'deploy', expectedIds: ['mem_1'] }] }));
    return file;
  };
  it.each<[string, string, string, (flags: CliFlags) => void | Promise<void>]>([
    ['recall', 'mmr-lambda', '2', (flags) => handleRecall(c(['deploy'], flags))],
    ['explain', 'mmr-lambda', '-1', (flags) => handleExplain(c(['deploy'], flags))],
    ['eval', 'mmr-lambda', '2', (flags) => handleEval(c([corpus()], flags))],
    ['eval', 'embedding-weight', '5', (flags) => handleEval(c([corpus()], flags))],
    ['wm push', 'importance', '8', (flags) => handleWm(c(['push'], { content: 'c', ...flags }))],
  ])('%s --%s refuses %s, and takes 0 and 1', async (_label, flag, outside, run) => {
    writeEntry(root, createMemory('the deploy runs at noon'));
    const refused = await runInProcess(() => run({ [flag]: outside }));
    expect([refused.status, refused.stderr]).toEqual([
      1,
      expect.stringContaining(`Invalid --${flag}: "${outside}". Must be a number 0..1.`),
    ]);
    expect((await stored()).working).toBe(0);
    for (const edge of ['0', '1']) {
      const taken = await runInProcess(() => run({ [flag]: edge }));
      expect(taken.status, taken.stderr).toBe(0);
    }
  });
});

describe('the command line as typed', () => {
  // The store is found from the folder, as in a real run.
  const hippoIn = (cwd: string) => {
    vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
    return (...args: string[]) => runCliAs(args, { cwd });
  };

  it('a verb that weakens or removes memories refuses a flag that names another store', async () => {
    const hippo = hippoIn(makeStore('flag-store', { config: { embeddings: { enabled: false } } }).base);
    await hippo('remember', 'the api uses port 8080');
    for (const args of [
      ['invalidate', 'port 8080', '--global'],
      ['dedup', '--global'],
      ['sleep', '--project', 'alder'],
      ['forget', 'x', '--project', 'alder'],
      ['forget', 'x', '--tenant', 'a'],
    ]) {
      const result = await hippo(...args);
      expect([result.status, result.stderr]).toEqual([2, expect.stringContaining('Nothing was changed.')]);
    }
  });

  it('reads quoted words that start with -- as text, and says how to pass a single one', async () => {
    const hippo = hippoIn(makeStore('flag-text', { config: { embeddings: { enabled: false } } }).base);
    const saved = await hippo('remember', '--no-verify is banned in this repo', '--tag', 'git');
    expect([saved.status, saved.stderr]).toEqual([0, '']);
    expect((await hippo('recall', '--no-verify is banned')).stdout).toContain('--no-verify is banned in this repo');
    await hippo('decide', 'ban force pushes', '--context', '--force removed work');
    expect((await hippo('decide', 'get', '1')).stdout).toContain('context: --force removed work');
    for (const args of [
      ['recall', '--no-verify'],
      ['remember', '--important', 'text that matters'],
    ]) {
      expect((await hippo(...args)).stderr).toContain('Put -- before a text that starts with --.');
    }
  });

  it('a verb that removes changes nothing when its flags come as one quoted word or as plain words', async () => {
    const { base, root } = makeStore('flag-quoted', { config: { embeddings: { enabled: false } } });
    const hippo = hippoIn(base);
    const note = createMemory('the api uses port 8080', { tenantId: 'default' });
    writeEntry(root, note);
    writeEntry(root, createMemory('the api uses port 8080', { tenantId: 'default' }));
    writeEntry(root, createMemory('tiny note', { source: 'capture', confidence: 'observed' }));
    const GLUED = '--dry-run --json';
    for (const args of [
      ['dedup', '--dry-run --threshold 0.9'],
      ['sleep', '--dry-run --no-learn'],
      ['sleep', 'dry-run'],
      ['audit', '--fix', GLUED],
      ['audit', '--fix', 'dry-run'],
      ['audit', '--fix', ' --dry-run'],
      ['audit', 'prune', '--older-than', '1', GLUED],
      ['audit', 'prune', '--older-than', '1', 'dry-run'],
      ['audit', 'repair', '--apply', GLUED],
      ['audit', 'repair', '--apply', 'dry-run'],
      ['supersede', note.id, 'the api uses port 9090', GLUED],
      ['projects', 'merge', 'aaa', 'bbb', '--apply', GLUED],
      ['projects', 'repair', '--apply', GLUED],
    ]) {
      const result = await hippo(...args);
      expect([args, result.status, result.stderr]).toEqual([args, 2, expect.stringContaining('Nothing was changed.')]);
    }
    expect((await hippo('dedup', '--dry-run')).stdout).toContain('Would remove 1 duplicate');
    // The same verbs work with an empty word, a text after `--`, a text with no flag name and a value.
    expect((await hippo('audit', '--fix', '')).stdout).toContain('Removed 1 error-severity memories.');
    expect((await hippo('supersede', note.id, '--', '--json is the default of the api')).status).toBe(0);
    const queue = createMemory('the queue holds nine jobs', { tenantId: 'default' });
    writeEntry(root, queue);
    expect((await hippo('invalidate', 'the queue holds nine jobs', '--reason', '--json was wrong')).stdout).toContain(
      'Invalidated 1',
    );
    expect((await hippo('supersede', queue.id, '--no-verify is banned here')).status).toBe(0);
  });

  it('a dedup typed as the words dry-run, with no dashes, keeps every note', async () => {
    const { base, root } = makeStore('flag-dedup-words', { config: { embeddings: { enabled: false } } });
    const hippo = hippoIn(base);
    for (const text of ['Alder listens on port 8080', 'Alder  listens on port 8080', 'Birch runs nightly']) {
      writeEntry(root, createMemory(text, { tenantId: 'default' }));
    }
    const notes = async () => (await memoryList(cliApiContext(root, 'default'))).map((note) => note.id).sort();
    const before = await notes();
    const result = await hippo('dedup', 'dry-run');
    expect(await notes()).toEqual(before);
    expect([result.status, result.stderr]).toEqual([2, expect.stringContaining('Nothing was changed.')]);
    expect((await hippo('dedup', '--dry-run')).stdout).toContain('Would remove 1 duplicate');
  });

  it('reads past an empty quoted word after the text or the flags, and never past the first', async () => {
    const { base, root } = makeStore('flag-empty-word', { config: { embeddings: { enabled: false } } });
    const hippo = hippoIn(base);
    const note = createMemory('the api uses port 8080', { tenantId: 'default' });
    writeEntry(root, note);
    for (const args of [
      ['sleep', '--dry-run', '--no-learn', ''],
      ['dedup', '--dry-run', ' '],
      ['wm', 'read', '--session', ' '],
      ['outcome', '--good', '--id', note.id, ''],
      ['decide', 'use Postgres', ''],
      ['forget', note.id, ''],
    ]) {
      const result = await hippo(...args);
      expect([args[0], result.status, result.stderr]).toEqual([args[0], 0, '']);
    }
    const moved = await hippo('decide', '', 'use Redis');
    expect([moved.status, moved.stderr]).toEqual([1, expect.stringContaining('"use Redis"')]);
  });

  it('leaves out an optional text whose value is empty, says so, and does the work', async () => {
    const hippo = hippoIn(makeStore('flag-empty', { config: { embeddings: { enabled: false } } }).base);
    await hippo('predict', 'the move slips', '--class', 'move');
    for (const [flag, args] of [
      ['--context', ['decide', 'use Postgres', '--context', '']],
      ['--context', ['decide', 'use Redis', '--context=']],
      ['--context', ['incident', 'the queue stalled', '--context', '']],
      ['--description', ['process', 'new', 'release', '--step', 'tag it', '--description', '']],
      ['--trigger', ['skill', 'new', 'deploy', '--instructions', 'run the script', '--trigger=']],
      ['--change', ['skill', 'supersede', '1', '--instructions', 'run it twice', '--change', '']],
      ['--note', ['predict', 'close', '1', '--state', 'closed', '--note', '']],
      ['--reason', ['invalidate', 'port 8080', '--reason', '']],
    ] as const) {
      const result = await hippo(...args);
      expect([result.status, result.stderr]).toEqual([0, `${flag} is empty, so it was left out.\n`]);
    }
    const { stdout } = await hippo('decide', 'list');
    expect([stdout.includes('use Postgres'), stdout.includes('use Redis')]).toEqual([true, true]);
    expect((await hippo('decide', 'new words', '--context')).stderr).toContain('--context requires a value');
  });

  it('refuses an empty value that would change what the command does, and names the flag', async () => {
    const { base } = makeStore('flag-empty-refused', { config: { embeddings: { enabled: false } } });
    const hippo = hippoIn(base);
    writeFileSync(join(base, 'notes.txt'), 'the release train leaves on Tuesday');
    for (const [flag, args] of [
      ['--unit', ['predict', 'the move slips', '--class', 'move', '--unit', '']],
      ['--to', ['policy', 'new', 'retention', '--text', '90 days', '--to', '']],
      ['--from', ['policy', 'new', 'retention', '--text', '90 days', '--from=']],
      ['--name', ['policy', 'asof', '2026-12-24', '--name', '']],
      ['--repos', ['learn', '--git', '--repos', '']],
    ] as const) {
      const result = await hippo(...args);
      expect([result.status, result.stderr]).toEqual([1, expect.stringContaining(`${flag} requires a value`)]);
    }
    expect((await hippo('import', '--file', 'notes.txt', '--tag', '')).status).toBe(0);
    expect((await hippo('recall', 'release train')).stdout).toContain('leaves on Tuesday');
  });

  it('says that remember reads no --layer, whose value it never stored', async () => {
    const hippo = hippoIn(makeStore('flag-layer', { config: { embeddings: { enabled: false } } }).base);
    const saved = await hippo('remember', 'we deploy on Tuesdays only', '--layer', 'semantic');
    expect(saved.stdout).toContain('Layer: episodic');
    expect(saved.stderr).toContain('ignoring unknown flag --layer');
  });

  it.each([
    ['recall', ['recall', 'alpha'], '--limit'],
    ['context', ['context'], '--limit'],
    ['dormant', ['dormant'], '--limit'],
    ['tokens', ['tokens'], '--days'],
    ['failures', ['failures'], '--days'],
  ])('%s refuses 0, a minus and a fraction as a count', async (_verb, args, flag) => {
    const hippo = hippoIn(makeStore('flag-count', { config: { embeddings: { enabled: false } } }).base);
    for (const value of ['0', '-1', '2.5']) {
      const result = await hippo(...args, flag, value);
      expect([result.status, result.stderr]).toEqual([1, expect.stringContaining(`Invalid ${flag}: "${value}"`)]);
    }
    expect((await hippo(...args, flag, '2')).stderr).not.toContain('Invalid');
  });

  it('says that a short flag after a quoted text was read as text, and is quiet for text with a dash word', async () => {
    const hippo = hippoIn(makeStore('flag-short', { config: { embeddings: { enabled: false } } }).base);
    const note = '-t is not a flag, so it was read as text.';
    expect((await hippo('remember', 'the upload test failed on CI', '-t', 'error')).stderr).toContain(note);
    for (const args of [
      ['recall', 'grep', '-r', 'flag'],
      ['recall', '--', 'the upload test', '-t'],
    ]) {
      expect((await hippo(...args)).stderr).not.toContain('is not a flag');
    }
  });
});

describe('a text flag with a value', () => {
  it('session log and handoff create store the text they were given', async () => {
    const log = await runInProcess(() =>
      handleSession(c(['log'], { id: 's1', content: 'tried the fix', type: 'attempt' })),
    );
    expect(log.status).toBe(0);
    expect(await sessionsOf(root).read('default', 'event', { limit: 5 })).toMatchObject([
      { sessionId: 's1', content: 'tried the fix', eventType: 'attempt' },
    ]);
    const made = await runInProcess(() =>
      handleHandoff(c(['create'], { summary: 'stopped at step 2', next: 'run the suite', session: 's1' })),
    );
    expect(made.status).toBe(0);
    expect(await sessionsOf(root).read('default', 'handoff', { sessionId: 's1' }, null)).toMatchObject({
      summary: 'stopped at step 2',
      nextAction: 'run the suite',
    });
  });

  it('handoff create without --session files it under the session that runs it', async () => {
    vi.stubEnv('HIPPO_SESSION_ID', '');
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'abc-123');
    const made = await runInProcess(() => handleHandoff(c(['create'], { summary: 'PR open' })));
    expect(made.status).toBe(0);
    expect(await sessionsOf(root).read('default', 'handoff', { sessionId: 'abc-123' }, null)).toMatchObject({
      summary: 'PR open',
    });
  });

  it('wm push stores the scope and content it was given', async () => {
    const result = await runInProcess(() => handleWm(c(['push'], { scope: 'plan', content: 'check the lease' })));
    expect(result.status).toBe(0);
    expect(await sessionsOf(root).read('default', 'working_memory', { limit: 5 })).toMatchObject([
      { scope: 'plan', content: 'check the lease' },
    ]);
  });

  it('wm push past the limit says which note went, and fails when it is the new one', async () => {
    const push = (content: string, importance: string) =>
      runInProcess(() => handleWm(c(['push'], { scope: 'plan', content, importance })));
    for (let i = 0; i < 20; i++) await push(`note ${i}`, '0.8');
    const weak = await push('try the new cache key', '0.3');
    expect(weak.status).toBe(1);
    expect(weak.stdout).not.toContain('Pushed');
    expect(weak.stderr).toContain('Not saved');
    const strong = await push('the lease is stuck', '0.9');
    expect(strong.status).toBe(0);
    expect(strong.stdout).toMatch(/Pushed working memory[\s\S]*dropped #1: note 0/);
  });

  it('trace cuts a long text before an emoji that sits on the cut, not through it', async () => {
    const made = await runInProcess(() => handleRemember(c([`${'a'.repeat(159)}😀 tail of the note`], {})));
    const id = /\[(mem_\w+)\]/.exec(made.stdout)?.[1] ?? '';
    const shown = await runInProcess(() => handleTrace(c([id], {})));
    expect(shown.stdout).toContain(`${'a'.repeat(159)}...`);
  });

  it('context --format json answers with an empty list when there is nothing to show', async () => {
    const asked: readonly [string[], CliFlags][] = [
      [['anything'], {}],
      [[], { budget: '0' }],
    ];
    for (const [args, flags] of asked) {
      const result = await runInProcess(() => handleContext(c(args, { ...flags, format: 'json' })));
      expect(JSON.parse(result.stdout)).toMatchObject({ memories: [], tokens: 0 });
    }
  });

  it.each([
    ['format', 'jsn', 'markdown, json'],
    ['framing', 'sugest', 'observe, suggest, assert'],
  ])('context refuses an unknown --%s and lists the known ones', async (flag, value, known) => {
    const result = await runInProcess(() => handleContext(c(['anything'], { [flag]: value })));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(known);
  });

  it('trace record and remember store a row from their text flags', async () => {
    const trace = await runInProcess(() =>
      handleTrace(c(['record'], { task: 'build', steps: STEPS, outcome: 'success', session: 's1' })),
    );
    expect(trace.status).toBe(0);
    expect(trace.stdout).toContain('Recorded trace');
    const remembered = await runInProcess(() => handleRemember(c(['the deploy runs at noon'], { scope: 'team' })));
    expect(remembered.status).toBe(0);
    expect(await memoryList(cliApiContext(root, 'default'))).toHaveLength(2);
  });

  it('export and import read their format and file flags', async () => {
    await runInProcess(() => handleRemember(c(['the deploy runs at noon'], {})));
    const md = await runInProcess(() => handleExport(c([], { format: 'markdown' })));
    expect(md.status).toBe(0);
    expect(md.stdout).toContain('the deploy runs at noon');
    const notes = join(root, 'notes');
    mkdirSync(notes);
    const file = join(notes, 'facts.md');
    writeFileSync(file, '- The cache is cleared every night\n- Rollbacks need two approvals\n');
    const imported = await runInProcess(() => handleImport(c([], { file, 'dry-run': true })));
    expect(imported.status).toBe(0);
  });

  it.each([
    ['JSON', /^\[/],
    ['Markdown', /^### mem_/],
    ['MD', /^### mem_/],
  ])('export reads --format %s in capitals', async (format, start) => {
    await runInProcess(() => handleRemember(c(['the deploy runs at noon'], {})));
    const written = await runInProcess(() => handleExport(c([], { format })));
    expect([written.status, written.stdout]).toEqual([0, expect.stringMatching(start)]);
  });

  it('export refuses a format it cannot write, and writes markdown to a .md file', async () => {
    await runInProcess(() => handleRemember(c(['the deploy runs at noon'], {})));
    const csv = await runInProcess(() => handleExport(c([join(root, 'out.csv')], { format: 'csv' })));
    expect([csv.status, existsSync(join(root, 'out.csv'))]).toEqual([1, false]);
    expect(csv.stderr).toContain("--format must be 'json' or 'markdown', not 'csv'");

    await runInProcess(() => handleExport(c([join(root, 'notes.md')], {})));
    expect(readFileSync(join(root, 'notes.md'), 'utf8')).toMatch(/^### mem_/);
  });

  it('recall, conflicts and context read their text flags', async () => {
    expect((await runInProcess(() => handleRecall(c(['deploy'], { goal: 'ship', outcome: 'success' })))).status).toBe(
      0,
    );
    expect((await runInProcess(() => handleConflicts(c([], { status: 'resolved' })))).status).toBe(0);
    expect((await runInProcess(() => handleContext(c([], { format: 'json' })))).status).toBe(0);
  });
});

/** One working line of each form. The sample tells the range: 3 is a count, 0.5 a fraction, -2 any number. */
const LINES = `import --file notes.txt
import notes.txt
remember we-deploy-at-noon --scope team --lead-in when --owner agent:build --kind distilled --artifact-ref notes.txt
recall deploy --budget 500 --session-id s1 --limit 3 --mmr-lambda 0.5 --as-of 2026-01-01
eval corpus.json --embedding-weight 0.5 --mmr-lambda 0.5
eval --bootstrap --out generated.json
context deploy --format json --limit 3
trace record --task build --steps [{"action":"a","observation":"b"}] --outcome success --source cli
conflicts --status open
dormant --limit 3
tokens --days 3
slack workspaces add --team T1 --tenant ann
slack workspaces list
predict the-move-slips --class move --estimate -2 --unit days --target 2026-01-01
predict close 1 --state closed --actual -2 --note late
decide use-postgres --context it-is-fast --supersedes mem_decide
incident the-queue-stalled --context friday
process new release --step tag-it --description how
policy new retention --text 90-days --from 2026-01-01 --to 2026-12-01
skill new deploy --instructions run-it --trigger ask
wm push --content check --scope plan --task build --importance 0.5
wm clear --scope plan
goal push ship --session-id s1 --policy hybrid --success done
goal complete GOAL --outcome 0.9
snapshot save --task build --summary half --next-step test --source cli
snapshot clear --status done
session log --id s1 --content tried --type attempt --source cli
export --format json
supersede mem_supersede we-deploy-at-two --layer semantic
invalidate noon --reason moved
forget mem_forget
reject mem_reject --reason wrong
resolve 1 --keep mem_keep --forget --reason old
outcome --good --id mem_keep
dedup
audit --fix
audit list --limit 3 --op remember --since 2026-01-01
audit prune --older-than 3 --tenant default
projects merge aaa bbb --apply
projects repair --apply
sleep --no-learn --no-share --log-file sleep.log`
  .split('\n')
  .map((line) => line.split(' '));

/** These take more words as their text. */
const TAKES_WORDS: ReadonlySet<string> = new Set(['supersede', 'goal push']);

interface Case {
  readonly rest: readonly string[];
  /** The words that spoil the line; the message must hold the first. */
  readonly piece: Gen<readonly string[]>;
}

const COUNT_MISS = oneOf([map(int(0, 9), (n) => String(-n)), map(int(0, 9), (n) => `${n}.5`)]);
const FRACTION_MISS = map(both(int(0, 9), pick([-0.5, 1.5])), ([n, past]) => String(past + Math.sign(past) * n));

function casesOf(line: readonly string[]): Case[] {
  const [verb = ''] = line;
  const { flags, destructive, words } = new Map<string, VerbSpec>(Object.entries(COMMANDS)).get(verb)!;
  const reads = Object.values(flags).flat();
  const takesValue = [...(flags.values ?? []), ...(flags.lists ?? []), ...(flags.numbers ?? [])];
  const valued = line.flatMap((flag, i): Case[] => {
    if (!flag.startsWith('--') || !takesValue.includes(flag.slice(2))) return [];
    const sample = line[i + 1]!;
    const rest = [...line.slice(0, i), ...line.slice(i + 2)];
    const miss = /^\d+$/.test(sample) ? COUNT_MISS : sample.startsWith('0.') ? FRACTION_MISS : undefined;
    const bare: Case = { rest, piece: just([flag]) };
    // `--budget 0` asks for no text at all.
    return miss && flag !== '--budget' ? [bare, { rest, piece: map(miss, (value) => [flag, value]) }] : [bare];
  });
  const wrongFlag = ['global', 'tenant', 'tenant-id', 'forse'].filter((name) => !reads.includes(name));
  const word = pick(['more.txt', 'dry-run', 'mem_keep2']);
  return [
    ...valued,
    ...(destructive ? [{ rest: line, piece: map(pick(wrongFlag), (name) => [`--${name}`, 'ann']) }] : []),
    ...((words || destructive || ['import', 'outcome'].includes(verb)) &&
    ![verb, line.slice(0, 2).join(' ')].some((form) => TAKES_WORDS.has(form))
      ? [{ rest: line, piece: map(word, (text) => [text]) }]
      : []),
  ];
}

/** What the verb table does not say. */
const BY_HAND: readonly Case[] = [
  ...['complete', 'suspend', 'resume'].map((verb) => ({
    rest: ['goal', verb],
    piece: map(int(1, 999), (n) => [`g_${n}`]),
  })),
  { rest: ['outcome', '--good', '--id', 'mem_keep'], piece: just(['--bad']) },
  { rest: ['slack', 'backfill', '--channel', 'C1'], piece: just(['--tenant', 'ann']) },
  { rest: ['invalidate', 'noon'], piece: just(['--global']) },
  { rest: ['recall', 'deploy'], piece: just(['--limit', '0']) },
  { rest: ['tokens'], piece: just(['--days', '0']) },
  { rest: ['refine'], piece: just(['dry-run']) },
  { rest: ['wm', 'flush'], piece: just(['dry-run']) },
  { rest: ['session', 'show', '--id', 's1'], piece: just(['--limit']) },
  { rest: ['predict', 'the-move-slips', '--class', 'move'], piece: just(['--estimate', '']) },
  { rest: ['supersede', 'mem_supersede', 'new-text', '--tag', 'one'], piece: just(['--tag', '']) },
  { rest: ['supersede', 'mem_supersede', 'new-text', '--tag', 'one'], piece: just(['--tag', ' ']) },
  { rest: ['remember', 'tomorrow-at-noon', '--tag', 'one'], piece: just(['--tag']) },
  { rest: ['audit', 'prune', '--older-than', '1', '--tenant', 'default'], piece: just(['--tenant']) },
];

/** `piece` before one of the flags of `rest`, or after its last word. */
function typed(rest: readonly string[], piece: readonly string[], place: number): string[] {
  const places = [rest.length, ...rest.flatMap((part, i) => (part.startsWith('--') ? [i] : []))];
  const at = places[place % places.length]!;
  return [...rest.slice(0, at), ...piece, ...rest.slice(at)];
}

/** A project store and a global one, with what the lines act on. */
async function world() {
  const config = { embeddings: { enabled: false } };
  const project = makeStore('unusable', { config });
  const global = makeStore('unusable-global', { config });
  vi.stubEnv('HIPPO_HOME', global.root);
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  for (const originProject of ['aaa', 'bbb']) {
    writeEntry(project.root, { ...createMemory(`the ${originProject} release runs every Friday`), originProject });
  }
  for (const name of ['decide', 'supersede', 'forget', 'reject', 'keep', 'lose']) {
    const note = createMemory(`the ${name} deploy runs at noon`, { tenantId: 'default' });
    writeEntry(project.root, { ...note, id: `mem_${name}` });
  }
  for (const text of ['tiny note', 'the same words', 'the  same words']) {
    writeEntry(project.root, createMemory(text, { source: 'capture', confidence: 'observed', tenantId: 'default' }));
  }
  replaceDetectedConflicts(project.root, [
    { memoryAId: 'mem_keep', memoryBId: 'mem_lose', reason: 'times', score: 0.9 },
  ]);
  writeFileSync(join(project.base, 'notes.txt'), 'the release train leaves on Tuesday');
  const cases = [{ id: 'one', query: 'deploy', expectedIds: ['mem_keep'] }];
  writeFileSync(join(project.base, 'corpus.json'), JSON.stringify({ cases }));
  const hippo = (args: readonly string[]) => runCliAs(args, { cwd: project.base });
  const goal = (await hippo(['goal', 'push', 'first', '--session-id', 's1'])).stdout.trim();
  for (const args of [
    ['predict', 'the-launch-slips', '--class', 'launch', '--estimate', '2'],
    ['wm', 'push', '--scope', 'plan', '--content', 'keep'],
    ['snapshot', 'save', '--task', 'ship', '--summary', 'ready', '--next-step', 'test'],
  ]) {
    const result = await hippo(args);
    expect(result.status, result.stderr).toBe(0);
  }
  const dbs = Object.entries({ project, global }).map(([name, { root: at }]) => ({ name, db: openStoreAt(at) }));
  const tables = dbs[0]!.db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'memories_%'`)
    // SAFETY: the query selects one TEXT column under this name.
    .all() as Array<{ name: string }>;
  const rows = () =>
    new Map(
      dbs.flatMap(({ name, db }) =>
        tables.map((table) => [
          `${name} ${table.name}`,
          JSON.stringify(db.prepare(`SELECT * FROM ${table.name}`).all()),
        ]),
      ),
    );
  return { hippo, goal, rows, close: () => dbs.forEach(({ db }) => db.close()) };
}

it('every destructive verb limits words except free text and the rule page', () => {
  const unlimited = Object.entries<VerbSpec>(COMMANDS)
    .filter(([, row]) => row.destructive && !row.words)
    .map(([verb]) => verb);
  expect(unlimited.sort()).toEqual(['rules', 'supersede']);
});

async function cardForms(cwd: string): Promise<Record<string, string[]>> {
  const created = await runCliAs(['card', 'create', '--title', 'review'], { cwd });
  expect(created.status, created.stderr).toBe(0);
  const id = created.stdout.split(' ')[2]!;
  return {
    title: ['create'],
    author: ['comment', id, '--body', 'ready'],
    body: ['comment', id],
    outcome: ['complete', id],
    reason: ['block', id],
    run: ['heartbeat', id],
    runtime: ['claim', id],
    session: ['claim', id, '--runtime', 'cli'],
    status: ['list'],
  };
}

const VALUED_VERBS = Object.entries<VerbSpec>(COMMANDS).filter(([, { flags }]) => flags.values || flags.lists);

it.each(VALUED_VERBS)('%s names each bare value or list flag', async (verb, { flags }) => {
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const { base: cwd } = makeStore('bare-flags');
  const forms = verb === 'card' ? await cardForms(cwd) : undefined;
  for (const name of [...(flags.values ?? []), ...(flags.lists ?? [])]) {
    if (name === flags.mayBeBare) continue;
    const args = forms ? (forms[name] ?? ['create', '--title', 'test']) : [];
    const result = await runCliAs([verb, ...args, `--${name}`], { cwd });
    expect(result.status, `${verb} --${name}`).toBe(1);
    if (forms) expect(result.stderr).toContain(`--${name}`);
    else expect(result.stderr).toBe(`--${name} requires a value. Nothing was changed.\n`);
  }
});

it('refuses an empty tenant before pruning but leaves out an empty reason when resolving', async () => {
  const { hippo, close } = await world();
  try {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 86_400_000 });
    const audit = async () => (await hippo(['audit', 'list', '--json'])).stdout;
    const before = await audit();
    expect(JSON.parse(before).length).toBeGreaterThan(0);
    for (const tenant of [['--tenant', ''], ['--tenant='], ['--tenant', '--tenant', 'default']]) {
      const result = await hippo(['audit', 'prune', '--older-than', '1', ...tenant]);
      expect([result.status, result.stderr]).toEqual([1, '--tenant requires a value. Nothing was changed.\n']);
      expect(await audit()).toBe(before);
    }
    const resolved = await hippo(['resolve', '1', '--keep', 'mem_keep', '--forget', '--reason', '']);
    expect([resolved.status, resolved.stderr]).toEqual([0, '--reason is empty, so it was left out.\n']);
    expect(resolved.stdout).toContain('kept mem_keep, deleted mem_lose');
    const forgotten = await hippo(['forget', 'mem_forget', '--reason=']);
    expect([forgotten.status, forgotten.stderr]).toEqual([0, '--reason is empty, so it was left out.\n']);
  } finally {
    vi.useRealTimers();
    close();
  }
});

const NO_WORD_FORMS: readonly [keyof typeof COMMANDS, string[]][] = [
  ['import', ['--vault', 'notes', '--name', 'work']],
  ['import', ['--agents']],
  ['learn', ['--git', '--days', '1']],
  ['setup', ['--all']],
  ['capture', ['--transcript', 'session.jsonl']],
  ['daily-runner', []],
  ['share', ['--auto']],
  ['brief', ['refresh', 'acme/app']],
  ['goal', ['complete', 'goal_1', '--outcome', '0.1']],
  ['sync', []],
  ['init', ['--no-hooks']],
  ['github', ['dlq', 'replay', '7']],
  ['slack', ['dlq', 'replay', '7']],
];

it.each([
  ['clear', ' '],
  ['flush', ' '],
  ['flush', ''],
])('wm %s refuses the blank session %j, which means every session', async (form, blank) => {
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const run = vi.spyOn(COMMANDS.wm, 'run').mockResolvedValue(undefined);
  const result = await runCliAs(['wm', form, '--session', blank], { cwd: root });
  expect([result.status, result.stderr]).toEqual([1, expect.stringContaining('--session requires a value')]);
  expect(run).not.toHaveBeenCalled();
  run.mockRestore();
});

it.each(NO_WORD_FORMS)('%s %j refuses a stray word before the verb loads', async (verb, args) => {
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const run = vi.spyOn(COMMANDS[verb], 'run').mockResolvedValue(undefined);
  try {
    const line = [verb, ...args];
    const result = await runCliAs([...line, 'dry-run'], { cwd: root });
    expect([result.status, result.stderr]).toEqual([2, expect.stringContaining('Unexpected word "dry-run"')]);
    expect(run).not.toHaveBeenCalled();
    expect((await runCliAs(line, { cwd: root })).status).toBe(0);
    expect(run).toHaveBeenCalledOnce();
  } finally {
    run.mockRestore();
  }
});

it('recall accepts a bare salience threshold', async () => {
  const { base: cwd } = makeStore('salience', { config: { embeddings: { enabled: false } } });
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  const result = await runCliAs(['recall', 'deploy', '--salience-threshold'], { cwd });
  expect(result.status, result.stderr).toBe(0);
});

it.each<[string[], number]>([
  [['--salience-threshold', '--salience-threshold', '5'], 5],
  [['--salience-threshold', '5', '--salience-threshold'], 1],
])('recall uses the last salience threshold in %j', (args, expected) => {
  const { flags } = parseArgs(['node', 'hippo', 'recall', 'x', ...args]);
  expect(parseRecallFlags(cliApiContext(root, 'default'), flags).stages.salienceThreshold).toBe(expected);
});

it('a word or a value that a command cannot use is named, and no store changes', async () => {
  const removing = Object.entries<VerbSpec>(COMMANDS).flatMap(([verb, { destructive }]) => (destructive ? [verb] : []));
  const covered = new Set(LINES.map(([verb]) => verb));
  // `hippo rules` keeps one file and no rows, and its page needs a model.
  expect(
    removing.filter((verb) => !covered.has(verb)),
    'removing verbs with no line',
  ).toEqual(['rules']);
  for (const [verb] of NO_WORD_FORMS) covered.add(verb);
  const limited = Object.entries<VerbSpec>(COMMANDS).flatMap(([verb, row]) => (row.words ? [verb] : []));
  expect(limited.filter((verb) => !covered.has(verb) && !BY_HAND.some(({ rest }) => rest[0] === verb))).toEqual([]);

  let now = await world();
  let before = now.rows();
  const typedIn = (words: readonly string[]) => words.map((part) => (part === 'GOAL' ? now.goal : part));
  const check = async ({ line, bad }: { line: readonly string[]; bad: string }) => {
    const { status, stderr } = await now.hippo(typedIn(line));
    const after = now.rows();
    const changed = [...before.keys()].filter((table) => before.get(table) !== after.get(table));
    if (changed.length > 0) {
      now.close();
      now = await world();
      before = now.rows();
    }
    expect(changed, 'tables that a refused line changed').toEqual([]);
    expect(status, 'exit code of a line hippo cannot use').not.toBe(0);
    expect(stderr, 'the message names the word').toContain(bad);
  };
  try {
    await check({ line: ['resolve', '1', '--keep', 'mem_keep', 'dry-run', '--forget'], bad: 'dry-run' });
    for (const [n, { rest, piece }] of [...BY_HAND, ...LINES.flatMap(casesOf)].entries()) {
      const drawn = both(piece, int(0, 9));
      const spoiled = map(drawn, ([words, place]) => ({ line: typed(rest, words, place), bad: words[0]! }));
      await forAll(700 + n, 1, spoiled, check);
    }
    // Last, since these change the store: a line that never works would be refused for another reason.
    for (const words of LINES) {
      const { status, stderr } = await now.hippo(typedIn(words));
      const line = words.join(' ');
      expect({ line, status, stderr }, 'the line works as it is').toMatchObject({ line, status: 0 });
    }
  } finally {
    now.close();
  }
});
