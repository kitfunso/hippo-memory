import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeRoot } from '../_helpers/make-root.js';
import { loadActiveTaskSnapshot, saveActiveTaskSnapshot } from '../_helpers/root-forms.js';

describe('the active task mirror on a read', () => {
  it('is not rewritten when it already holds the same text, and is written when it is gone', () => {
    const root = makeRoot('active-task-mirror-read');
    const mirror = path.join(root, 'buffer', 'active-task.md');
    saveActiveTaskSnapshot(root, 'default', { task: 'ship', summary: 'moved', nextStep: 'gates', source: 'test' });
    const old = new Date('2026-01-01T00:00:00.000Z');
    fs.utimesSync(mirror, old, old);

    expect(loadActiveTaskSnapshot(root, 'default')?.task).toBe('ship');
    expect(fs.statSync(mirror).mtimeMs).toBe(old.getTime());

    fs.rmSync(mirror);
    expect(loadActiveTaskSnapshot(root, 'default')?.task).toBe('ship');
    expect(fs.readFileSync(mirror, 'utf8')).toContain('ship');
  });
});
