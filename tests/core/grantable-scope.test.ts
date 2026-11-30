import { describe, expect, it } from 'vitest';
import { assertGrantableScope } from '../../src/base/scope/recall-scope.js';
import { BadRequestError } from '../../src/base/errors/api-errors.js';
import { MAX_ID_LEN } from '../../src/base/util/limits.js';

const PERSONAL = 'personal:private:oid-m';
const RESTRICTED = 'slack:private:c1';
const restrictedOfLength = (length: number): string => 'slack:private:'.padEnd(length, 'x');

function refusalOf(scope: string, op: 'grant' | 'ungrant'): string | null {
  try {
    assertGrantableScope(scope, op);
  } catch (err) {
    if (err instanceof BadRequestError) return err.message;
    throw err;
  }
  return null;
}

describe('assertGrantableScope', () => {
  it('refuses a personal scope on grant, with the route text', () => {
    expect(refusalOf(PERSONAL, 'grant')).toBe(
      `${PERSONAL} is a personal scope: only its owner reads it, and no grant can change that`,
    );
    expect(refusalOf('PERSONAL:x', 'grant')).toBe(
      'PERSONAL:x is a personal scope: only its owner reads it, and no grant can change that',
    );
  });

  it('refuses a padded scope on grant, with the route text', () => {
    expect(refusalOf(` ${RESTRICTED}`, 'grant')).toBe('scope must not start or end with a space');
    expect(refusalOf(`${RESTRICTED} `, 'grant')).toBe('scope must not start or end with a space');
  });

  it('refuses a scope over the length cap on grant, with the route text, and takes one at the cap', () => {
    expect(refusalOf(restrictedOfLength(MAX_ID_LEN + 1), 'grant')).toBe(`scope exceeds ${MAX_ID_LEN}-character cap`);
    expect(refusalOf(restrictedOfLength(MAX_ID_LEN), 'grant')).toBeNull();
    expect(refusalOf(restrictedOfLength(MAX_ID_LEN + 1), 'ungrant')).toBeNull();
  });

  it('refuses a scope that is not restricted, on grant and ungrant', () => {
    for (const op of ['grant', 'ungrant'] as const) {
      expect(refusalOf('public-notes', op)).toBe(
        'public-notes is not a restricted scope; it is already readable by default',
      );
    }
  });

  it('passes a restricted scope, and lets an ungrant take a padded one as stored', () => {
    expect(refusalOf(RESTRICTED, 'grant')).toBeNull();
    expect(refusalOf(RESTRICTED, 'ungrant')).toBeNull();
    expect(refusalOf(`${RESTRICTED} `, 'ungrant')).toBeNull();
    expect(refusalOf(` ${RESTRICTED}`, 'ungrant')).toBeNull();
  });
});
