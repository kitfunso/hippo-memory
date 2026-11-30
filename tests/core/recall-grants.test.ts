import { describe, expect, it } from 'vitest';
import { eligibleSummaryParents } from '../../src/api/summary-parents.js';
import {
  passesScopeFilterForRecall,
  readerReaches,
  recallGrantsOf,
  recallScopeFilter,
  scopeReaderOf,
} from '../../src/base/scope/recall-scope.js';
import { scopeAdmitSql } from '../../src/store/sqlite/runtime/rule-sql.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';

const S = 'slack:private:C1';
const T = 'slack:private:C2';
const U = 'slack:private:C3';
const OWN = 'personal:private:a';
const SCOPES: ReadonlyArray<string | null> = [
  null,
  '',
  'team',
  S,
  'SLACK:PRIVATE:x',
  'unknown:legacy',
  OWN,
  'personal:private:b',
  'Personal:private:a',
  T,
];

describe('recallGrantsOf', () => {
  it('keeps the restricted grants of a member once, and no team or personal scope', () => {
    expect(recallGrantsOf({ role: 'member', scopes: [S, 'team', 'personal:private:x', S] })).toEqual([S]);
  });

  it('gives a viewer its grants as it gives a member', () => {
    expect(recallGrantsOf({ role: 'viewer', scopes: [S] })).toEqual([S]);
  });

  it('gives an admin nothing, whatever it holds', () => {
    expect(recallGrantsOf({ role: 'admin', scopes: [S] })).toBeUndefined();
  });

  it('gives a caller with no grants nothing', () => {
    expect(recallGrantsOf({ role: 'member', scopes: [] })).toBeUndefined();
    expect(recallGrantsOf({ role: 'member' })).toBeUndefined();
  });
});

describe('recallScopeFilter with grants', () => {
  it('carries the grants of a default read in the exact mode', () => {
    expect(recallScopeFilter(undefined, 'exact', OWN, [S])).toStrictEqual({
      mode: 'default-deny',
      ownScope: OWN,
      grants: [S],
    });
  });

  it('leaves an empty or absent list out of the filter', () => {
    const today = { mode: 'default-deny', ownScope: OWN };
    expect(recallScopeFilter(undefined, 'exact', OWN, [])).toStrictEqual(today);
    expect(recallScopeFilter(undefined, 'exact', OWN)).toStrictEqual(today);
  });

  it('gives a named scope the exact filter and no grants', () => {
    expect(recallScopeFilter(S, 'exact', OWN, [S, U])).toStrictEqual({ mode: 'exact', value: S });
  });

  it('gives the additive mode no grants', () => {
    expect(recallScopeFilter(undefined, 'additive', undefined, [S])).toStrictEqual({
      mode: 'default-deny',
      ownScope: undefined,
    });
  });
});

describe('scopeAdmitSql with grants', () => {
  it.each([
    ['', undefined],
    ['m.', undefined],
    ['', OWN],
    ['m.', OWN],
  ] as const)('an empty or absent list is the text and params it was, col %j own %s', (col, own) => {
    expect(scopeAdmitSql(col, own, [])).toStrictEqual(scopeAdmitSql(col, own));
    expect(scopeAdmitSql(col, own, undefined)).toStrictEqual(scopeAdmitSql(col, own));
  });

  it('binds the grants as one JSON list after the own scope', () => {
    const { sql, params } = scopeAdmitSql('m.', OWN, [S, U]);
    expect(sql).toContain('m.scope IN (SELECT value FROM json_each(?))');
    expect(params.slice(-2)).toEqual([OWN, JSON.stringify([S, U])]);
  });
});

describe('the JS default read of a granted member', () => {
  it('admits what the by-id reach of the same grants admits', () => {
    const grants = [S, 'unknown:legacy'];
    const reader = scopeReaderOf({ role: 'member', scopes: grants, owner: 'a' });
    for (const scope of SCOPES) {
      expect(passesScopeFilterForRecall(scope, undefined, OWN, grants), String(scope)).toBe(
        readerReaches(reader, scope),
      );
    }
  });
});

describe('eligibleSummaryParents with grants', () => {
  const parent = createMemory('rollup of channel notes', { scope: S, dagLevel: 2, tags: ['dag-summary'] });

  it('keeps a level-2 parent of a granted scope', () => {
    expect(eligibleSummaryParents([parent], undefined, undefined, undefined, [S])).toEqual([parent]);
  });

  it('drops it for another grant or none', () => {
    expect(eligibleSummaryParents([parent], undefined, undefined, undefined, [T])).toEqual([]);
    expect(eligibleSummaryParents([parent], undefined, undefined, undefined)).toEqual([]);
  });
});
