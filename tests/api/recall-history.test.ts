/**
 * J1 anchoring detector — pure module unit tests.
 *
 * Covers:
 * - hashQueryText determinism + token-sort collision behavior
 * - buildSessionKey null-char-delimiter collision safety
 * - detectAnchoring R1, R2, tie precedence, cooldown semantics (including
 *   cross-rule), minDominance threshold, recentRepeatWindow, edge cases
 * - RingBuffer FIFO + cap
 * - getOrCreateRing LRU eviction at session cap
 * - appendRecall + snapshotRing round-trip
 *
 * Pure module, no DB, no global state — runs as fast unit tests.
 *
 * Plan: docs/plans/2026-05-26-j1-anchoring-detector.md.
 */

import { describe, it, expect } from 'vitest';
import {
  buildSessionKey,
  RingBuffer,
  getOrCreateRing,
  appendRecall,
  snapshotRing,
} from '../../src/api/recall/session-rings.js';
import {
  hashQueryText,
  detectAnchoring,
  type RecallHistoryEntry,
  type RecallHistorySnapshot,
} from '../../src/api/recall/anchoring.js';
import { evalNow } from '../../src/infra/eval-switches.js';

function entry(queryHash: number, topMemoryId: string | null, anchoredOn?: string): RecallHistoryEntry {
  const e: RecallHistoryEntry = { queryHash, topMemoryId, ts: '2026-05-27T00:00:00Z' };
  if (anchoredOn !== undefined) e.anchoredOn = anchoredOn;
  return e;
}

describe('hashQueryText', () => {
  it.each([
    ['is deterministic across calls', 'foo bar baz', 'foo bar baz'],
    ['is case-insensitive', 'FOO bar', 'foo BAR'],
    ['collapses whitespace + ignores punctuation', 'foo,  bar!', 'foo bar'],
  ] as const)('%s', (_title, query, variant) => {
    expect(hashQueryText(query)).toBe(hashQueryText(variant));
  });

  it('returns 0 on empty string', () => {
    expect(hashQueryText('')).toBe(0);
  });

  it('collides on token reorder (textual normalization, v1)', () => {
    // Plan v3: V1 uses sorted-token normalization for "semantic distinctness".
    // Embedding-based distinctness is J1-v2. Locks the v1 design choice.
    expect(hashQueryText('bar foo')).toBe(hashQueryText('foo bar'));
  });

  it('distinguishes different token sets', () => {
    expect(hashQueryText('foo bar')).not.toBe(hashQueryText('foo baz'));
  });

  // Codex round-3 P2 catch: ASCII-only regex collapsed Unicode to empty
  // hash 0, false R1 collisions across distinct non-English queries.
  it('preserves Unicode letters across scripts (CJK, Cyrillic, Arabic)', () => {
    const jp = hashQueryText('テスト 環境');
    const cn = hashQueryText('测试 环境');
    const ru = hashQueryText('тест окружение');
    const ar = hashQueryText('اختبار بيئة');
    // None should hash to 0 (empty token set).
    expect(jp).not.toBe(0);
    expect(cn).not.toBe(0);
    expect(ru).not.toBe(0);
    expect(ar).not.toBe(0);
    // Distinct scripts produce distinct hashes (no false R1 collision).
    expect(jp).not.toBe(cn);
    expect(jp).not.toBe(ru);
    expect(ru).not.toBe(ar);
  });

  it('preserves accented Latin (composed forms)', () => {
    // Accents should NOT collapse; café and cafe are linguistically distinct.
    expect(hashQueryText('café')).not.toBe(hashQueryText('cafe'));
  });

  // Codex round-4 P2 catch: 1-2 char filler tokens inflated distinct-query
  // counts and caused false R2 memory_dominance fires on phrasing variants.
  // Filter is length >= 3, so `a` / `is` / `to` / `of` drop but `the` /
  // `bug` / `login` stay. (Forward-claim-detector applies a richer STOP_WORDS
  // set; hashQueryText keeps it minimal — length >=3 alone — to avoid
  // baking domain vocabulary into the hash.)
  it('collapses queries differing only by 1-2 char filler tokens', () => {
    // 1-char filler.
    expect(hashQueryText('a login bug')).toBe(hashQueryText('login bug'));
    // 2-char filler.
    expect(hashQueryText('is login bug')).toBe(hashQueryText('login bug'));
    // Multiple 1-2 char fillers.
    expect(hashQueryText('is a login bug')).toBe(hashQueryText('login bug'));
    // 3+ char tokens (including `the`) are intentionally kept; they may
    // carry domain meaning so we don't try to filter all stop words.
    expect(hashQueryText('the login bug')).not.toBe(hashQueryText('login bug'));
  });

  // Codex round-5 P2 catch: when all tokens are short (<3 chars), the
  // >=3 filter would collapse the entire query to empty -> hash 0.
  // Fallback: use the unfiltered normalized tokens when filter empties.
  it('does NOT collapse all-short-token queries to hash 0 (CJK + acronyms)', () => {
    const cn = hashQueryText('测试 环境'); // 2-char CJK tokens
    const ai = hashQueryText('AI UI'); // 2-char acronyms
    const jp = hashQueryText('テスト'); // 3-char ok, but verify still
    expect(cn).not.toBe(0);
    expect(ai).not.toBe(0);
    expect(jp).not.toBe(0);
    // Distinct all-short-token queries produce distinct hashes (no false R1).
    expect(cn).not.toBe(ai);
    expect(hashQueryText('测试')).not.toBe(hashQueryText('环境'));
    expect(hashQueryText('AI')).not.toBe(hashQueryText('UI'));
  });
});

describe('buildSessionKey', () => {
  it('uses null-char delimiter to prevent colon-collision', () => {
    // tenantId 'api_key:hk_x' could collide with another tenant 'api' + session 'key:hk_x'
    // if delimiter were ':'. NUL ensures uniqueness.
    expect(buildSessionKey('api_key:hk_x', 'sess1')).toBe('api_key:hk_x\x00sess1');
    expect(buildSessionKey('api_key:hk_x', 'sess1')).not.toBe(buildSessionKey('api_key', 'hk_x:sess1'));
  });
});

describe('detectAnchoring — R1 query_repeat', () => {
  it('fires when query+top repeats within recentRepeatWindow', () => {
    const hist: RecallHistorySnapshot = [entry(100, 'mem_a'), entry(200, 'mem_b')];
    const hint = detectAnchoring(hist, 100, 'mem_a');
    expect(hint).not.toBeNull();
    expect(hint!.reason).toBe('query_repeat');
    expect(hint!.memoryId).toBe('mem_a');
  });

  it('does NOT fire when query matches but top is different', () => {
    const hist: RecallHistorySnapshot = [entry(100, 'mem_a')];
    expect(detectAnchoring(hist, 100, 'mem_b')).toBeNull();
  });

  it('does NOT fire when query repeat is outside recentRepeatWindow', () => {
    // Default window = 5. Put the matching entry 6 back.
    const hist: RecallHistorySnapshot = [
      entry(100, 'mem_a'), // [0] — outside window=5 when slice(-5) runs on 6+ entries
      entry(201, 'x'),
      entry(202, 'x'),
      entry(203, 'x'),
      entry(204, 'x'),
      entry(205, 'x'),
    ];
    expect(detectAnchoring(hist, 100, 'mem_a')).toBeNull();
  });

  it('does NOT fire when currentTopMemoryId is null', () => {
    const hist: RecallHistorySnapshot = [entry(100, null)];
    expect(detectAnchoring(hist, 100, null)).toBeNull();
  });

  it.each(['', '   '])('gives no hint, and does not throw, for a blank top id (%j)', (blank) => {
    const hist: RecallHistorySnapshot = [entry(100, blank), entry(100, blank)];
    expect(detectAnchoring(hist, 100, blank)).toBeNull();
  });
});

describe('detectAnchoring — R2 memory_dominance', () => {
  it('fires when same memory wins >=3 distinct queries (including current)', () => {
    const hist: RecallHistorySnapshot = [entry(100, 'mem_a'), entry(200, 'mem_a')];
    const hint = detectAnchoring(hist, 300, 'mem_a');
    expect(hint).not.toBeNull();
    expect(hint!.reason).toBe('memory_dominance');
    expect(hint!.memoryId).toBe('mem_a');
    expect(hint!.queryCount).toBe(3);
  });

  it('does NOT fire below minDominance threshold', () => {
    const hist: RecallHistorySnapshot = [entry(100, 'mem_a')];
    expect(detectAnchoring(hist, 200, 'mem_a')).toBeNull();
  });

  it('counts only DISTINCT queryHashes (same query repeated does not inflate)', () => {
    const hist: RecallHistorySnapshot = [
      entry(100, 'mem_a'),
      entry(100, 'mem_a'), // duplicate query — only counted once
    ];
    // Current is also queryHash=100 → still only 1 distinct queryHash → no R2
    expect(detectAnchoring(hist, 100, 'mem_a')?.reason).not.toBe('memory_dominance');
  });
});

describe('detectAnchoring — tie precedence + cooldown', () => {
  it('R2 wins on tie (both R1 and R2 conditions met → returns R2)', () => {
    // 3 distinct queryHashes returning mem_a (100, 200, 300). Current is
    // queryHash 100 + top mem_a → R1 fires (query 100 in window).
    // R2 also fires (distinct queries returning mem_a = {100, 200, 300} = 3).
    // Spec: R2 wins.
    const hist: RecallHistorySnapshot = [entry(100, 'mem_a'), entry(200, 'mem_a'), entry(300, 'mem_a')];
    const hint = detectAnchoring(hist, 100, 'mem_a');
    expect(hint).not.toBeNull();
    expect(hint!.reason).toBe('memory_dominance');
  });

  it('cooldown suppresses re-fire on same memory within window', () => {
    // History has R2 fire recorded as anchoredOn=mem_a in last entry.
    // Subsequent recall on mem_a should be suppressed by cooldown.
    const hist: RecallHistorySnapshot = [
      entry(100, 'mem_a'),
      entry(200, 'mem_a'),
      entry(300, 'mem_a', /*anchoredOn=*/ 'mem_a'), // R2 fired here
    ];
    // New recall, same top mem_a — cooldown should suppress.
    expect(detectAnchoring(hist, 400, 'mem_a')).toBeNull();
  });

  it('cooldown is PER-MEMORY: R1 can fire on different memory after R2 cooldown', () => {
    // R2 fired on mem_a (cooldown engaged for mem_a). Now next recall has
    // different top mem_b + repeated query → R1 fires on mem_b (different
    // memory, not in cooldown). Locks the cross-rule cooldown boundary.
    const hist: RecallHistorySnapshot = [
      entry(100, 'mem_a'),
      entry(200, 'mem_a'),
      entry(300, 'mem_a', /*anchoredOn=*/ 'mem_a'), // R2 fired on mem_a
      entry(400, 'mem_b'), // different top, no anchoredOn
    ];
    // Current recall: queryHash 400 (same as last entry's queryHash), top mem_b
    // → R1 should fire on mem_b (cooldown is for mem_a, not mem_b).
    const hint = detectAnchoring(hist, 400, 'mem_b');
    expect(hint).not.toBeNull();
    expect(hint!.reason).toBe('query_repeat');
    expect(hint!.memoryId).toBe('mem_b');
  });
});

describe('RingBuffer + helpers', () => {
  it('FIFO appends with MAX_HISTORY cap', () => {
    const ring = new RingBuffer();
    for (let i = 0; i < 15; i++) {
      appendRecall({ ring, queryHash: i, topMemoryId: `mem_${i}`, now: evalNow() });
    }
    // Cap is 10 — first 5 should be evicted.
    expect(ring.size()).toBe(10);
    const snap = snapshotRing(ring);
    expect(snap[0].queryHash).toBe(5); // first surviving = index 5
    expect(snap[9].queryHash).toBe(14);
  });

  it('getOrCreateRing returns same instance on repeated key', () => {
    const map = new Map<string, RingBuffer>();
    const r1 = getOrCreateRing(map, 'k1');
    const r2 = getOrCreateRing(map, 'k1');
    expect(r1).toBe(r2);
  });

  it('LRU evicts oldest key when session cap exceeded', () => {
    const map = new Map<string, RingBuffer>();
    const cap = 3;
    getOrCreateRing(map, 'a', cap);
    getOrCreateRing(map, 'b', cap);
    getOrCreateRing(map, 'c', cap);
    expect(Array.from(map.keys())).toEqual(['a', 'b', 'c']);
    getOrCreateRing(map, 'd', cap);
    // 'a' should be evicted (oldest); 'b', 'c', 'd' remain.
    expect(Array.from(map.keys())).toEqual(['b', 'c', 'd']);
  });

  it('LRU touches existing key to back of iteration order', () => {
    const map = new Map<string, RingBuffer>();
    const cap = 3;
    getOrCreateRing(map, 'a', cap);
    getOrCreateRing(map, 'b', cap);
    getOrCreateRing(map, 'c', cap);
    getOrCreateRing(map, 'a', cap); // touch — moves to back
    expect(Array.from(map.keys())).toEqual(['b', 'c', 'a']);
    getOrCreateRing(map, 'd', cap);
    expect(Array.from(map.keys())).toEqual(['c', 'a', 'd']); // b evicted, not a
  });

  it('appendRecall stores anchoredOn when provided', () => {
    const ring = new RingBuffer();
    appendRecall({ ring, queryHash: 100, topMemoryId: 'mem_a', now: evalNow(), anchoredOn: 'mem_b' });
    const snap = snapshotRing(ring);
    expect(snap[0].anchoredOn).toBe('mem_b');
  });
});
