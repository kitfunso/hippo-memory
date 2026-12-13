import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { registerWorkspace } from '../../src/host/workspace-registry.js';
import { holdWriteLock, undoAll } from '../_helpers/store-worker-server.js';
import { needsHippoDb } from '../_helpers/store-switch.js';
import { ageSchema, churnWal, storeFileHashes } from '../_helpers/store-file-fixtures.js';
import { initTestStore } from '../_helpers/store-template.js';
import { trySymlink } from '../_helpers/symlink.js';
import {
  RECALL_HEADING,
  GLOBAL_PIN,
  RECALLED,
  RECALL_ON,
  remember,
  pin,
  within,
  world,
  project,
  payload,
  turn,
  contextOf,
  refusal,
  leftAlone,
  walAndShm,
} from '../_helpers/context-prompt-route.js';

// Part 2 of 3 of the POST /v1/context/prompt tests: linked, nested, locked and read-only stores, and late recall.
afterEach(undoAll);

describe.skipIf(needsHippoDb('db'))('POST /v1/context/prompt', () => {
  it('answers 409 for a listed folder whose .hippo links to a store outside it', async () => {
    const w = await world();
    const outside = project(w, 'outside-store', undefined, false);
    pin(join(outside, '.hippo'), 'the outside store pin');
    const listed = within(w, 'linked-store');
    if (!trySymlink(join(outside, '.hippo'), join(listed, '.hippo'), 'junction')) return;
    registerWorkspace(w.home, listed);
    const refused = await refusal(await turn(w, payload(listed)));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('workspaces.json does not list') });
    expect(refused.text).not.toContain('the outside store pin');
  });

  it('a nested checkout reads its own store, and a bare .hippo folder falls back to the global store', async () => {
    const w = await world();
    const outer = project(w, 'outer');
    pin(join(outer, '.hippo'), 'the outer checkout pin');
    const inner = join(outer, 'packages', 'inner');
    initTestStore(join(inner, '.hippo'));
    registerWorkspace(w.home, inner);
    pin(join(inner, '.hippo'), 'the inner checkout pin');
    const deep = join(inner, 'src');
    mkdirSync(deep);
    const innerText = await contextOf(await turn(w, payload(deep)));
    expect(innerText).toContain('the inner checkout pin');
    expect(innerText).not.toContain('the outer checkout pin');
    expect(await contextOf(await turn(w, payload(outer, 's-2')))).toContain('the outer checkout pin');
    const bare = within(w, 'bare');
    mkdirSync(join(bare, '.hippo'));
    const bareText = await contextOf(await turn(w, payload(bare, 's-3')));
    expect(bareText).toContain(GLOBAL_PIN);
    expect(existsSync(join(bare, '.hippo', 'hippo.db'))).toBe(false);
  });

  it('two projects at once each get their own pins under their own recall and isolation settings', async () => {
    const w = await world();
    const a = project(w, 'proj-a', { ...RECALL_ON, contextProjectIsolation: false });
    const b = project(w, 'proj-b', { pinnedInject: { promptRecall: false }, contextProjectIsolation: true });
    for (const [base, name] of [
      [a, 'alpha'],
      [b, 'bravo'],
    ] as const) {
      const root = join(base, '.hippo');
      pin(root, `the ${name} project pin`);
      pin(root, `the ${name} pin from another project`, { originProject: 'elsewhere' });
      remember(root, `${name}: ${RECALLED}`);
    }
    const [alpha, bravo] = await Promise.all([
      turn(w, payload(a, 's-a')).then(contextOf),
      turn(w, payload(b, 's-b')).then(contextOf),
    ]);
    expect(alpha).toContain('the alpha project pin');
    expect(alpha).toContain('the alpha pin from another project');
    expect(alpha).toContain(RECALL_HEADING);
    expect(alpha).toContain(`alpha: ${RECALLED}`);
    expect(alpha).not.toContain('bravo');
    expect(bravo).toContain('the bravo project pin');
    expect(bravo).not.toContain('the bravo pin from another project');
    expect(bravo).not.toContain(RECALL_HEADING);
    expect(bravo).not.toContain('alpha');
  });

  it('x-claude-hippo-recall off leaves the recall section out', async () => {
    const w = await world();
    const cwd = project(w, 'recall-off', RECALL_ON);
    remember(join(cwd, '.hippo'), RECALLED);
    expect(await contextOf(await turn(w, payload(cwd)))).toContain(RECALL_HEADING);
    const off = await contextOf(await turn(w, payload(cwd, 's-2'), { 'x-claude-hippo-recall': 'off' }));
    expect(off).toContain(GLOBAL_PIN);
    expect(off).not.toContain(RECALL_HEADING);
  });

  it('a late recall falls back to the pins and pauses recall for the next turns', async () => {
    const w = await world();
    const cwd = project(w, 'late-recall', RECALL_ON);
    remember(join(cwd, '.hippo'), RECALLED);
    expect(await contextOf(await turn(w, payload(cwd, 's-0')))).toContain(RECALL_HEADING);
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', '0');
    const late = await contextOf(await turn(w, payload(cwd, 's-1')));
    expect(late).toContain(GLOBAL_PIN);
    expect(late).not.toContain(RECALL_HEADING);
    vi.stubEnv('HIPPO_PROMPT_RECALL_MS', '4000');
    const paused = await contextOf(await turn(w, payload(cwd, 's-2')));
    expect(paused).toContain(GLOBAL_PIN);
    expect(paused).not.toContain(RECALL_HEADING);
  });

  it('answers the first prompt after start while a writer holds both store locks', async () => {
    const w = await world();
    const cwd = project(w, 'locked');
    pin(join(cwd, '.hippo'), 'the locked project pin');
    const locks = [holdWriteLock(w.home), holdWriteLock(join(cwd, '.hippo'))];
    const text = await contextOf(await turn(w, payload(cwd)));
    for (const lock of locks) lock.release();
    expect(text).toContain('the locked project pin');
    expect(text).toContain(GLOBAL_PIN);
  });

  it('a cold project store answers every turn while another process keeps writing to its WAL', async () => {
    const w = await world();
    const cwd = project(w, 'wal-churn');
    pin(join(cwd, '.hippo'), 'the churned project pin');
    await churnWal(join(cwd, '.hippo'), 4000);
    for (const session of ['s-1', 's-2', 's-3', 's-4', 's-5']) {
      expect(await contextOf(await turn(w, payload(cwd, session)))).toContain('the churned project pin');
    }
  });

  it('x-hippo-read-only on a closed store gives the same answer, leaves hippo.db byte for byte and makes no -wal or -shm', async () => {
    const w = await world();
    const cwd = project(w, 'read-only', RECALL_ON);
    const root = join(cwd, '.hippo');
    pin(root, 'the read-only project pin');
    remember(root, RECALLED);
    const before = storeFileHashes(root);
    expect(before).toMatchObject({ 'hippo.db-wal': null, 'hippo.db-shm': null });
    const ro = { 'x-hippo-read-only': '1' };
    const first = await contextOf(await turn(w, payload(cwd, 'ro-0'), ro));
    expect(first).toContain('the read-only project pin');
    expect(first).toContain(RECALL_HEADING);
    for (const session of ['ro-1', 'ro-2', 'ro-1']) {
      expect(await contextOf(await turn(w, payload(cwd, session), ro))).toBe(first);
    }
    expect(storeFileHashes(root)).toEqual(before);
    expect(await contextOf(await turn(w, payload(cwd, 'rw-1')))).toBe(first);
  });

  it('x-hippo-read-only answers 409 for a store with an older schema and leaves it unmigrated', async () => {
    const w = await world();
    const cwd = project(w, 'read-only-old');
    const root = join(cwd, '.hippo');
    pin(root, 'the old store pin');
    ageSchema(root);
    const before = storeFileHashes(root);
    const refused = await refusal(await turn(w, payload(cwd), { 'x-hippo-read-only': '1' }));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('older than this hippo') });
    expect(storeFileHashes(root)).toEqual(before);
  });

  it('x-hippo-read-only leaves the store folder with the same files, and is busy with one of -wal and -shm alone', async () => {
    const w = await world();
    const states = [
      ['closed', (root: string, content: string) => pin(root, content), 200],
      ['wal-alone', leftAlone('-wal'), 503],
      ['shm-alone', leftAlone('-shm'), 503],
      ['wal-and-shm', walAndShm, 200],
    ] as const;
    for (const [label, lay, status] of states) {
      const cwd = project(w, `read-only-${label}`);
      const root = join(cwd, '.hippo');
      lay(root, `the ${label} pin`);
      const before = readdirSync(root).sort();
      const res = await refusal(await turn(w, payload(cwd, `ro-${label}`), { 'x-hippo-read-only': '1' }));
      expect(res.status, `${label}: ${res.text}`).toBe(status);
      if (status === 200) expect(res.text, label).toContain(`the ${label} pin`);
      expect(readdirSync(root).sort(), label).toEqual(before);
    }
  });

  it('x-hippo-read-only answers 409 for an older schema before the holdout can answer 204', async () => {
    const w = await world();
    const cwd = project(w, 'read-only-old-held', { pilot: { holdoutRateBp: 10_000 } });
    const root = join(cwd, '.hippo');
    pin(root, 'the old held pin');
    ageSchema(root);
    const refused = await refusal(await turn(w, payload(cwd), { 'x-hippo-read-only': '1' }));
    expect(refused).toEqual({ status: 409, text: expect.stringContaining('older than this hippo') });
  });
});
