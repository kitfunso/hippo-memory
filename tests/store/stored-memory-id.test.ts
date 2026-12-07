import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../src/base/errors/api-errors.js';
import { MemoryIdError } from '../../src/base/memory/memory-id.js';
import { objectById } from '../../src/domain/objects/lifecycle.js';
import { PROCESS } from '../../src/domain/objects/processes.js';
import { makeRoot } from '../_helpers/make-root.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { objectsAt, sessionDb } = sessionPerTest();

let home: string;
beforeEach(() => {
  home = makeRoot('stored-memory-id');
});

function insertProcessWithMemoryId(memoryId: string): number {
  const db = sessionDb(home);
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    const result = db
      .prepare(
        `INSERT INTO processes(memory_id, tenant_id, process_name, steps, version, status, created_at)
         VALUES (?, 'default', 'p', '[]', 1, 'active', '2026-12-06T00:00:00.000Z')`,
      )
      .run(memoryId);
    return Number(result.lastInsertRowid);
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

describe('a stored memory id that will not parse', () => {
  it.each(['', '   '])('fails the read with MemoryIdError naming the table and row (%j)', async (bad) => {
    const id = insertProcessWithMemoryId(bad);
    const read = () => objectById(objectsAt(home), PROCESS, 'default', id);
    await expect(read()).rejects.toBeInstanceOf(MemoryIdError);
    await expect(read()).rejects.not.toBeInstanceOf(ApiError);
    await expect(read()).rejects.toMatchObject({
      message: `processes.memory_id of row ${id}: empty memory id: '${bad}'`,
    });
  });

  it('reads a good stored id back as it is', async () => {
    const id = insertProcessWithMemoryId('mem_0123456789ab');
    const process = await objectById(objectsAt(home), PROCESS, 'default', id);
    expect(process?.memoryId).toBe('mem_0123456789ab');
  });
});
