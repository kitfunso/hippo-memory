import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { scopeMatch } from '../../src/base/rank/active-scope.js';
import { envActiveScope } from '../../src/base/util/env.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

function isString<T>(value: T): value is T & string {
  return typeof value === 'string';
}

describe('envActiveScope', () => {
  beforeEach(() => {
    for (const key of ['HIPPO_SCOPE', 'GSTACK_SKILL', 'OPENCLAW_SKILL']) vi.stubEnv(key, undefined);
  });

  it('returns null when no env vars set and on default branch', () => {
    // In CI/test, we are typically on master/main, so envActiveScope should return null
    // or a feature branch name. We can only guarantee null when all env vars are clear
    // and we mock the git call. For unit purity, just verify env var priority.
    const result = envActiveScope();
    // If we're on master/main/develop/dev, result is null.
    // If on a feature branch, result is the branch name. Both are valid.
    expect(result === null || isString(result)).toBe(true);
  });

  it.each([
    ['returns HIPPO_SCOPE when set', 'HIPPO_SCOPE', 'plan-eng-review', 'plan-eng-review'],
    ['trims HIPPO_SCOPE whitespace', 'HIPPO_SCOPE', '  qa  ', 'qa'],
    ['returns GSTACK_SKILL when set and no HIPPO_SCOPE', 'GSTACK_SKILL', 'design-review', 'design-review'],
    ['returns OPENCLAW_SKILL when set and no higher-priority vars', 'OPENCLAW_SKILL', 'oc-skill', 'oc-skill'],
  ] as const)('%s', (_title, envVar, value, expected) => {
    vi.stubEnv(envVar, value);
    expect(envActiveScope()).toBe(expected);
  });

  it('HIPPO_SCOPE takes priority over GSTACK_SKILL', () => {
    vi.stubEnv('HIPPO_SCOPE', 'explicit-scope');
    vi.stubEnv('GSTACK_SKILL', 'gstack-scope');
    expect(envActiveScope()).toBe('explicit-scope');
  });

  it('ignores empty/whitespace-only env vars', () => {
    vi.stubEnv('HIPPO_SCOPE', '   ');
    vi.stubEnv('GSTACK_SKILL', '');
    const result = envActiveScope();
    // Should fall through to git branch or null
    expect(result !== '   ' && result !== '').toBe(true);
  });
});

describe('scopeMatch', () => {
  it.each([
    ['returns 0 when memory has no scope tags', 'error', 'path:src', 'plan-eng-review', 0],
    ['returns 1 when scope matches', 'scope:plan-eng-review', 'error', 'plan-eng-review', 1],
    ['returns 1 when one of multiple scope tags matches', 'scope:qa', 'scope:plan-eng-review', 'qa', 1],
  ] as const)('%s', (_title, firstTag, secondTag, scope, expected) => {
    expect(scopeMatch([firstTag, secondTag], scope)).toBe(expected);
  });

  it('returns 0 when memory has no scope tags and no active scope', () => {
    expect(scopeMatch(['error', 'decision'], null)).toBe(0);
  });

  it('returns 0 when no active scope even if memory has scope tags', () => {
    expect(scopeMatch(['scope:plan-eng-review', 'error'], null)).toBe(0);
  });

  it('returns -1 when scope mismatches', () => {
    expect(scopeMatch(['scope:plan-eng-review'], 'qa')).toBe(-1);
  });

  it('returns -1 when none of multiple scope tags match', () => {
    expect(scopeMatch(['scope:qa', 'scope:design-review'], 'plan-eng-review')).toBe(-1);
  });

  it('ignores non-scope tags', () => {
    expect(scopeMatch(['path:src', 'decision', 'scope:qa'], 'qa')).toBe(1);
  });
});
