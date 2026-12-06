import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { rejectValue } from '../../src/domain/trust/reject-flow.js';
import { sqliteStore } from '../_helpers/env-global-opens.js';
import { makeRoot } from '../_helpers/make-root.js';
import {
  deleteEntry,
  loadLastRecall,
  saveIndex,
  writeEntry,
  batchWriteAndDeleteInFolder,
} from '../_helpers/root-forms.js';
import { parseMemoryId } from '../../src/base/memory/memory-id.js';

let root: string;
const indexPath = (): string => path.join(root, 'index.json');

beforeEach(() => {
  root = makeRoot('index-mirror');
});

// Pins the write-path-cost fix: no hippo path writes index.json.
// Each write site gets its own test so re-adding a writeIndexMirror to any one turns it red.
describe('index.json is written by no hippo path', () => {
  it('writeEntry leaves no index.json', () => {
    writeEntry(root, createMemory('writeEntry leaves index.json alone'));
    expect(fs.existsSync(indexPath())).toBe(false);
  });

  it('batchWriteAndDelete leaves no index.json', () => {
    batchWriteAndDeleteInFolder(root, [createMemory('batch leaves index.json alone')], []);
    expect(fs.existsSync(indexPath())).toBe(false);
  });

  it('deleteEntry leaves no index.json', () => {
    const entry = createMemory('delete leaves index.json alone');
    writeEntry(root, entry);
    deleteEntry(root, entry.id);
    expect(fs.existsSync(indexPath())).toBe(false);
  });

  it('saveIndex leaves no index.json', () => {
    writeEntry(root, createMemory('saveIndex leaves index.json alone'));
    saveIndex(root, loadLastRecall(root));
    expect(fs.existsSync(indexPath())).toBe(false);
  });

  it('reject leaves no index.json', async () => {
    const entry = createMemory('reject leaves index.json alone');
    writeEntry(root, entry);
    await rejectValue(sqliteStore(root), {
      tenantId: entry.tenantId,
      actor: 'test',
      reason: 'index-mirror-writers test',
      memoryId: parseMemoryId(entry.id),
    });
    expect(fs.existsSync(indexPath())).toBe(false);
  });

  it('a pre-existing index.json is byte-identical after every write path runs', async () => {
    const sentinel = 'not valid json, just a sentinel that must survive untouched';
    fs.writeFileSync(indexPath(), sentinel, 'utf8');

    writeEntry(root, createMemory('sentinel writeEntry'));
    batchWriteAndDeleteInFolder(root, [createMemory('sentinel batch')], []);
    const toDelete = createMemory('sentinel delete');
    writeEntry(root, toDelete);
    deleteEntry(root, toDelete.id);
    saveIndex(root, loadLastRecall(root));
    const toReject = createMemory('sentinel reject');
    writeEntry(root, toReject);
    await rejectValue(sqliteStore(root), {
      tenantId: toReject.tenantId,
      actor: 'test',
      reason: 'sentinel',
      memoryId: parseMemoryId(toReject.id),
    });

    expect(fs.readFileSync(indexPath(), 'utf8')).toBe(sentinel);
  });
});
