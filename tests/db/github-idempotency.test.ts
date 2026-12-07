import { describe, it, expect, beforeEach } from 'vitest';
import { openHippoDb, closeHippoDb } from '../../src/db/index.js';
import {
  githubEventSeen as hasSeenKey,
  markGitHubEventSeen as markKeySeen,
  githubEventMemory as lookupMemoryByKey,
} from '../../src/store/sqlite/connectors/github.js';
import { makeRoot } from '../_helpers/make-root.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';

describe('github idempotency', () => {
  let root: string;
  beforeEach(() => {
    root = makeRoot('gh-idem');
  });

  it('hasSeenKey returns false then true after markKeySeen', () => {
    const db = openHippoDb(root);
    try {
      expect(hasSeenKey(db, 'k1')).toBe(false);
      markKeySeen(db, { idempotencyKey: 'k1', deliveryId: 'd1', eventName: 'issues', memoryId: parseMemoryId('m123') });
      expect(hasSeenKey(db, 'k1')).toBe(true);
    } finally {
      closeHippoDb(db);
    }
  });

  it('lookupMemoryByKey returns the recorded memory_id', () => {
    const db = openHippoDb(root);
    try {
      markKeySeen(db, {
        idempotencyKey: 'k2',
        deliveryId: 'd2',
        eventName: 'pull_request',
        memoryId: parseMemoryId('mABC'),
      });
      expect(lookupMemoryByKey(db, 'k2')).toBe('mABC');
    } finally {
      closeHippoDb(db);
    }
  });

  it('lookupMemoryByKey returns null when the key has not been seen', () => {
    const db = openHippoDb(root);
    try {
      expect(lookupMemoryByKey(db, 'never')).toBeNull();
    } finally {
      closeHippoDb(db);
    }
  });

  it('markKeySeen accepts memoryId=null (early-write before memory persists)', () => {
    const db = openHippoDb(root);
    try {
      markKeySeen(db, { idempotencyKey: 'k3', deliveryId: 'd3', eventName: 'push', memoryId: null });
      expect(hasSeenKey(db, 'k3')).toBe(true);
      expect(lookupMemoryByKey(db, 'k3')).toBeNull();
    } finally {
      closeHippoDb(db);
    }
  });

  it('INSERT OR IGNORE: duplicate markKeySeen does not throw or overwrite', () => {
    const db = openHippoDb(root);
    try {
      markKeySeen(db, {
        idempotencyKey: 'k4',
        deliveryId: 'd4',
        eventName: 'issues',
        memoryId: parseMemoryId('m-first'),
      });
      // Second call with different metadata must not throw and must not overwrite memory_id.
      markKeySeen(db, {
        idempotencyKey: 'k4',
        deliveryId: 'd4-other',
        eventName: 'pull_request',
        memoryId: parseMemoryId('m-second'),
      });
      expect(lookupMemoryByKey(db, 'k4')).toBe('m-first');
    } finally {
      closeHippoDb(db);
    }
  });
});
