// E10 lane A: scopeAdmitSql, run on a real store's memories table, admits exactly what passesScopeFilterForRecall admits.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { RequestStores } from '../../src/db/index.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { passesScopeFilterForRecall } from '../../src/base/scope/recall-scope.js';
import { scopeAdmitSql } from '../../src/store/sqlite/runtime/rule-sql.js';
import { writeEntryIn } from '../../src/store/sqlite/fixtures.js';
import { makeRoot } from '../_helpers/make-root.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { writeEntry } from '../_helpers/root-forms.js';
import { openStore } from '../../src/store/sqlite/runtime/handles.js';
import { storeFilesOf } from '../_helpers/env-global-opens.js';
import { both, forAll, pick } from '../_helpers/property.js';

const OWN_A = 'personal:private:a';
const SCOPES: ReadonlyArray<string | null> = [
  null,
  '',
  'team',
  'slack:private:C1',
  'SLACK:PRIVATE:x',
  'unknown:legacy',
  OWN_A,
  'personal:private:b',
  'Personal:private:a',
  'team:private:x_y',
  'team:private:xzy',
  'team:private:p%q',
  'team:private:pZZq',
  ' team:private:x_y',
];

describe('scopeAdmitSql parity on a real store', () => {
  let root: string;

  beforeAll(() => {
    root = makeRoot('scope-parity');
    SCOPES.forEach((scope, i) =>
      writeEntry(root, createMemory(`parity row number ${i}`, { scope, tenantId: 'default' })),
    );
  });

  afterAll(() => {
    removeDir(root);
  });

  it('agrees with scopeAdmitSql and default-denies arbitrary mixed-case private scopes', async () => {
    const candidateChoices: readonly string[] = [
      'Slack:Private:C1',
      'GITHUB:PRIVATE:eng',
      'Jira:pRiVaTe:Room_9',
      'team:private:C1',
      'quarantine:private:unscoped',
      'Quarantine:Private:team:eng',
      'personal:private:alice',
      'Personal:Private:alice',
      'Slack:Private:p%q',
      'Team_1:pRiVaTe:x_y',
      'quarantine:private:p%q_r',
      'unknown:legacy',
    ];
    const openChoices: readonly (string | null)[] = [null, '', '   ', 'team:eng', 'team:a%b_c', 'team:private%x'];
    const cols: readonly ('' | 'm.')[] = ['', 'm.'];
    let seq = 0;
    const modes: readonly ('none' | 'own' | 'grant')[] = ['none', 'none', 'own', 'grant'];
    const gen = both(both(pick(candidateChoices), pick(openChoices)), both(pick(cols), pick(modes)));
    const session = new RequestStores();
    const files = storeFilesOf(root, { session });
    const db = openStore(root, files.opens);
    try {
      await forAll(86, 24, gen, ([[candidateScope, pubScope], [col, mode]]) => {
        const tenantId = `p-${seq++}`;
        const hasWildcard = candidateScope.includes('%') || candidateScope.includes('_');
        const siblingScope = hasWildcard
          ? candidateScope.replace(/%/g, 'ZZ').replace(/_/g, 'Z')
          : 'slack:private:other';
        const candEntry = createMemory(`candidate scope note ${seq}`, { scope: candidateScope, tenantId });
        const siblingEntry = createMemory(`sibling scope note ${seq}`, { scope: siblingScope, tenantId });
        const pubEntry = createMemory(`open scope note ${seq}`, { scope: pubScope, tenantId });
        writeEntryIn(files, candEntry);
        writeEntryIn(files, siblingEntry);
        writeEntryIn(files, pubEntry);

        const ownScope = mode === 'own' ? candidateScope : undefined;
        const grants = mode === 'grant' ? [candidateScope] : undefined;
        const { sql, params } = scopeAdmitSql(col, ownScope, grants);
        const alias = col === 'm.' ? ' m' : '';
        const stmt = db.prepare(`SELECT ${col}id FROM memories${alias} WHERE ${col}id = ? AND ${sql}`);

        const sqlCand = stmt.get(candEntry.id, ...params) !== undefined;
        const jsCand = passesScopeFilterForRecall(candidateScope, undefined, ownScope, grants);
        const sqlSibling = stmt.get(siblingEntry.id, ...params) !== undefined;
        const jsSibling = passesScopeFilterForRecall(siblingScope, undefined, ownScope, grants);
        const sqlPub = stmt.get(pubEntry.id, ...params) !== undefined;
        const jsPub = passesScopeFilterForRecall(pubScope, undefined, ownScope, grants);

        const expectedCand = mode === 'own' || (mode === 'grant' && !/^personal:private:/i.test(candidateScope));
        const outcome = {
          parity: sqlCand === jsCand && sqlSibling === jsSibling && sqlPub === jsPub,
          admit: jsCand === expectedCand && sqlCand === expectedCand && jsPub && !jsSibling,
        };
        expect(outcome).toEqual({ parity: true, admit: true });
      });
    } finally {
      session.close();
    }
  });
});
