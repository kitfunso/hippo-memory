import { describe, expect, it } from 'vitest';
import { mkdirSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { checkedRealpaths } from '../../src/host/real-path.js';
import { makeRoot } from '../_helpers/make-root.js';
import { trySymlink } from '../_helpers/symlink.js';

describe('checkedRealpaths', () => {
  it('names the new place of a folder that moved when its link is pointed at the new place', ({ skip }) => {
    const root = makeRoot('real-path-moved', { init: false });
    const first = join(root, 'first');
    const moved = join(root, 'moved');
    const link = join(root, 'link');
    mkdirSync(first);
    if (!trySymlink(first, link, 'junction')) return skip('this machine cannot make a folder link');
    const realpathOf = checkedRealpaths(4);
    expect(realpathOf(link)).toBe(realpathSync.native(first));
    renameSync(first, moved);
    unlinkSync(link);
    trySymlink(moved, link, 'junction');
    expect(realpathOf(link)).toBe(realpathSync.native(moved));
  });
});
