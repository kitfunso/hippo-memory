/**
 * J3.2 forward-claim detector — unit tests.
 *
 * Calibration: HIGH PRECISION, LOW RECALL. Patterns are intentionally
 * narrow; expect negative cases to outnumber positives. Documented in
 * src/domain/learn/forward-claim-detector.ts header.
 *
 * Plan: docs/plans/2026-05-26-j32-auto-injection.md (Task 1, Task 9).
 */

import { describe, it, expect } from 'vitest';
import { detectForwardClaim } from '../../src/domain/learn/forward-claim-detector.js';

describe('detectForwardClaim — positive matches', () => {
  it.each([
    ['matches "will take" verb phrase', 'this migration will take 3 days', 'will take'],
    ['matches "estimate <N>"', 'estimate 5 days for the auth rewrite', 'estimate'],
  ] as const)('%s', (_title, text, expected) => {
    const m = detectForwardClaim(text);
    expect(m).not.toBeNull();
    expect(m!.phrase.toLowerCase()).toContain(expected);
  });

  it.each([
    ['matches "should take" verb phrase', 'the refactor should take a week', 'should take'],
    ['matches "ship by" verb phrase', 'we should ship by Friday', 'ship by'],
    ['matches "ETA 10 days"', 'ETA: 10 days', 'eta'],
    ['matches "by next <day>"', 'done by next Monday', 'by next'],
    ['matches "in ~2 weeks"', 'in ~2 weeks', '~2 weeks'],
    ['matches "estimate ~3 days" (tilde after whitespace)', 'estimate ~3 days', 'estimate ~3'],
    ['matches "~5 hour build" (tilde after newline)', 'build target:\n~5 hour build', '~5 hour'],
    ['matches "should finish by"', 'should finish by Tuesday', 'should finish by'],
    ['matches "will take 1 hour"', 'this will take 1 hour', 'will take 1 hour'],
    ['case-insensitive', 'Will Take 3 Days', 'will take'],
  ] as const)('%s', (_title, text, expected) => {
    const m = detectForwardClaim(text);
    expect(m?.phrase.toLowerCase()).toContain(expected);
  });

  // Codex review round 1 caught: \b before ~ requires a word char
  // immediately preceding. These three cases previously failed silently.
  it('matches "~3 days for migration" (tilde at start of string)', () => {
    const m = detectForwardClaim('~3 days for migration');
    expect(m?.phrase.toLowerCase()).toContain('~3 days');
  });
});

describe('detectForwardClaim — negative cases (no false positives)', () => {
  it.each([
    ['returns null for past-tense statement', 'the migration took 3 days last week'],
    ['returns null for query without quantifier', 'what should I do?'],
    ['returns null for "by friday" alone (no "next" prefix)', 'by friday'],
    ['returns null for empty string', ''],
    ['returns null for unrelated knowledge query', 'tell me about the auth flow'],
    ['returns null for code snippet without forward verb', 'useEffect cleanup function pattern'],
    ['returns null for "BETAtesting" — word boundary respected on ETA', 'BETAtesting documentation'],
    ['returns null for "how does this ship in Docker?" (ship-in without duration)', 'how does this ship in Docker?'],
    ['returns null for "should ship by EOD" (no duration unit)', 'should ship by EOD'],
    ['returns null for "ship by close of business" (no duration unit)', 'ship by close of business'],
    ['returns null for "estimate ownership transfer" (no digit after estimate)', 'estimate ownership transfer'],
  ] as const)('%s', (_title, text) => {
    expect(detectForwardClaim(text)).toBeNull();
  });

  // Codex round 2 P2: verb-only matches without a quantifier produced
  // cry-wolf hints on non-estimate queries. These cases used to match
  // and produce planning-fallacy hints when the query shared a token
  // with an existing prediction class.
  it('returns null for "who will take ownership of auth?" (no time quantifier)', () => {
    expect(detectForwardClaim('who will take ownership of auth?')).toBeNull();
  });
});

describe('detectForwardClaim — token extraction', () => {
  it('strips stop words and short tokens', () => {
    const m = detectForwardClaim('this auth migration will take 3 days');
    expect(m).not.toBeNull();
    // Should contain "auth" and "migration" (domain tokens), not "this" / "will" / "take"
    expect(m!.classQueryTokens).toContain('auth');
    expect(m!.classQueryTokens).toContain('migration');
    expect(m!.classQueryTokens).not.toContain('this');
    expect(m!.classQueryTokens).not.toContain('will');
    expect(m!.classQueryTokens).not.toContain('take');
  });

  it('keeps a CJK class word whole, so it reaches the class match', () => {
    const m = detectForwardClaim('数据库迁移 will take 3 days');
    expect(m!.classQueryTokens).toContain('数据库迁移');
  });

  it('drops pure-numeric tokens', () => {
    const m = detectForwardClaim('refactor will take 5 days');
    expect(m).not.toBeNull();
    expect(m!.classQueryTokens).toContain('refactor');
    expect(m!.classQueryTokens).not.toContain('5');
  });

  it('keeps tokens >= 3 chars only', () => {
    const m = detectForwardClaim('os will take 3 days');
    expect(m).not.toBeNull();
    // "os" is 2 chars — dropped
    expect(m!.classQueryTokens).not.toContain('os');
  });

  it('handles punctuation in query', () => {
    const m = detectForwardClaim('migration-effort: will take 3 days?');
    expect(m).not.toBeNull();
    expect(m!.classQueryTokens).toContain('migration');
    expect(m!.classQueryTokens).toContain('effort');
  });

  // Codex round 2 P3: duration units leaking into class tokens caused
  // wrong-class wins / ties when a tenant had a class containing 'days'
  // or 'weeks'. These tokens MUST drop from class resolution because
  // every forward-claim regex requires them as the quantifier suffix.
  it('strips duration units (days, weeks, etc.) from class tokens', () => {
    const m = detectForwardClaim('migration effort will take 3 days');
    expect(m).not.toBeNull();
    expect(m!.classQueryTokens).toContain('migration');
    expect(m!.classQueryTokens).toContain('effort');
    expect(m!.classQueryTokens).not.toContain('days');
    expect(m!.classQueryTokens).not.toContain('day');
  });

  it.each([
    ['strips week, month, hour, minute units too', 'auth refactor will take 2 weeks', 'weeks', 'week'],
    ['strips singular and plural duration units', 'this should take 1 hour', 'hour', 'hours'],
  ] as const)('%s', (_title, text, firstToken, secondToken) => {
    const m = detectForwardClaim(text);
    expect(m).not.toBeNull();
    expect(m!.classQueryTokens).not.toContain(firstToken);
    expect(m!.classQueryTokens).not.toContain(secondToken);
  });
});
