import { describe, it, expect, beforeAll, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { copyToGlobal, writeEntry } from '../_helpers/root-forms.js';

const SCRIPTS = join(import.meta.dirname, '..', '..', 'scripts');
const READER = pathToFileURL(join(SCRIPTS, 'lib', 'recall-rows.mjs')).href;
const READER_USERS = [
  'build-eval-corpus.mjs',
  'build-eval-corpus-llm.mjs',
  'jev-rerank-query.mjs',
  'jev-retrieval-ab-paraphrase.mjs',
  'jev-score-store.mjs',
  'rerank-3arm-ab.mjs',
  'crossenc-rerank-ab.mjs',
];
const OTHER_STORE_READ = /\bDatabaseSync\b|\bloadAllEntries(?:Wire)?\b|\bSELECT\b[^;`]*?\bFROM\s+memories\b/i;
const LOCAL_KEPT = 'KEPT a team-a row in the project store';
const GLOBAL_KEPT = 'KEPT a team-a row in the global store';
const PROMOTED = 'PROMOTED a team-a rule copied to the global store';

/** The rows recallRows() gives a script started in `cwd` as tenant team-a with `hippoHome` as its global store. */
function readerRows(cwd: string, hippoHome: string): Array<{ id: string; content: string }> {
  const script = `const { recallRows } = await import(${JSON.stringify(READER)});
console.log(JSON.stringify(recallRows().map(({ id, content }) => ({ id, content }))));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HIPPO_HOME: hippoHome, HIPPO_TENANT: 'team-a' },
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout);
}

describe('the eval scripts read only the rows a default recall returns', () => {
  let project: string;
  let local: string;
  let global: string;
  let originalId: string;

  beforeAll(async () => {
    ({ base: project, root: local } = makeStore('recall-rows'));
    global = makeRoot('recall-rows-global');
    vi.stubEnv('HIPPO_HOME', global);
    const kept = createMemory(LOCAL_KEPT, { tenantId: 'team-a' });
    const original = createMemory(PROMOTED, { tenantId: 'team-a' });
    originalId = original.id;
    for (const entry of [
      kept,
      original,
      createMemory('LEAK a row of tenant team-b', { tenantId: 'team-b' }),
      createMemory('LEAK a personal row of another owner', { tenantId: 'team-a', scope: 'personal:private:bob' }),
      createMemory('LEAK a quarantined row', { tenantId: 'team-a', scope: quarantineScopeFor(null) }),
      { ...createMemory('LEAK a superseded row', { tenantId: 'team-a' }), supersededBy: kept.id },
    ]) {
      writeEntry(local, entry);
    }
    await copyToGlobal(local, original.id, { tenantId: 'team-a' });
    writeEntry(global, createMemory(GLOBAL_KEPT, { tenantId: 'team-a' }));
    vi.unstubAllEnvs();
  });

  it('leaves out other tenants, personal, quarantined and superseded rows, and keeps a promoted row as its local original', () => {
    const rows = readerRows(project, global);
    expect(rows.map((r) => r.content).sort()).toEqual([GLOBAL_KEPT, LOCAL_KEPT, PROMOTED]);
    expect(rows.find((r) => r.content === PROMOTED)?.id).toBe(originalId);
  });

  it.each([
    [
      'a junction',
      () => {
        const link = join(project, 'home-link');
        symlinkSync(local, link, 'junction');
        return link;
      },
    ],
    ['a case variant', () => join(project, '.HIPPO')],
  ])('reads the project store once when HIPPO_HOME names it through %s', (_, hippoHome) => {
    const rows = readerRows(project, hippoHome());
    expect(rows.map((r) => r.content).sort()).toEqual([LOCAL_KEPT, PROMOTED]);
  });
});

describe('a shared project store keeps the operator global store out of the default rows', () => {
  it('reads only the project store when its config sets sharedStore', () => {
    const { base: project, root: local } = makeStore('recall-rows-shared', { config: { sharedStore: true } });
    const global = makeRoot('recall-rows-shared-global');
    vi.stubEnv('HIPPO_HOME', global);
    writeEntry(local, createMemory(LOCAL_KEPT, { tenantId: 'team-a' }));
    writeEntry(global, createMemory(GLOBAL_KEPT, { tenantId: 'team-a' }));
    vi.unstubAllEnvs();
    expect(readerRows(project, global).map((r) => r.content)).toEqual([LOCAL_KEPT]);
  });
});

describe('jev-score-store takes a store only through its own options', () => {
  it('stops on an option it does not know before it reads a store or sends a request', () => {
    const { base: project } = makeStore('jev-score-args');
    const global = makeRoot('jev-score-args-global');
    vi.stubEnv('HIPPO_HOME', global);
    writeEntry(global, createMemory('a global row long enough for the scorer to send', { tenantId: 'team-a' }));
    vi.unstubAllEnvs();
    const sent = join(project, 'sent.log');
    const stub = join(project, 'record-fetch.mjs');
    writeFileSync(
      stub,
      `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url) => { appendFileSync(${JSON.stringify(sent)}, String(url)); return new Response('{}', { status: 400 }); };`,
    );
    const r = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(stub).href, join(SCRIPTS, 'jev-score-store.mjs'), '--db', join(project, 'other.db')],
      {
        cwd: project,
        encoding: 'utf8',
        env: { ...process.env, HIPPO_HOME: global, HIPPO_TENANT: 'team-a', TYPESAFE_API_KEY: 'test-key' },
      },
    );
    expect(r.stderr).toMatch(/Unknown option '--db'/);
    expect(r.status).not.toBe(0);
    expect(existsSync(sent), 'the script sent a request').toBe(false);
  });
});

describe('the eval scripts open the store only through recallRows', () => {
  it.each(READER_USERS)('%s', (name) => {
    const text = readFileSync(join(SCRIPTS, name), 'utf8');
    expect(text.match(OTHER_STORE_READ)?.[0], `${name} reads the store around recallRows`).toBeUndefined();
    expect(text, `${name} no longer calls recallRows`).toMatch(/\brecallRows\(/);
  });
});
