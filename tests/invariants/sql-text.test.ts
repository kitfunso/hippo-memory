import { describe, expect, it } from 'vitest';
import { triggerStatement } from '../../scripts/invariants/sql-text.mjs';

describe('triggerStatement', () => {
  it('throws when no BEGIN opens a body', () => {
    expect(() => triggerStatement('t3', 'CREATE TRIGGER t3 AFTER INSERT ON t')).toThrow('no BEGIN');
  });
});
