// The patch of a Claude Code edit writes leading tabs as spaces; guards must get the lines of the file.
import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TurnWork } from '../../src/base/guards/turn-work.js';
import { withRepoWork } from '../../src/surface/capture/turn-reader.js';
import {
  clock,
  commandLine,
  editResult,
  replyLine,
  toolResult,
  userLine,
  writeTranscript,
} from '../_helpers/guard-transcript.js';
import { folder, patient, read, removeFolders, repo, save, write } from '../_helpers/guard-turn.js';

afterAll(removeFolders);
// The reader's git budget must not depend on how busy the test machine is.
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));

const filesOf = (...lines: Parameters<typeof writeTranscript>[1]): TurnWork['files'] =>
  withRepoWork(read([userLine(0, 'go'), ...lines, replyLine(100, 'done')]), patient).files;

/** Writes a file with a modified time inside the turn. */
function touch(dir: string, name: string, text: string): void {
  write(dir, name, text);
  utimesSync(join(dir, name), new Date(clock(10)), new Date(clock(10)));
}

const edit = (before: string | null, oldString: string, newString: string) => ({
  filePath: '/r/f.py',
  originalFile: before,
  oldString,
  newString,
});

describe('a tab-indented file', () => {
  const block = ['\tone', '\t\ttwo\tx'];
  const next = ['\tuno', '\t\tdos\ty'];

  it.each([
    ['whole lines', edit(`a\n${block.join('\n')}\n`, block.join('\n'), next.join('\n')), block, next],
    ['the middle of a line', edit('\tif a == 1:\n', 'a == 1', 'b == 2'), ['\tif a == 1:'], ['\tif b == 2:']],
  ])('gives the real lines of an edit of %s', (_name, result, removed, added) => {
    const [file] = filesOf(toolResult(5, result, removed, added));
    expect([file.removed, file.added]).toEqual([removed, added]);
  });

  it.each([
    ['of whole lines', '\tone', '\tuno', ['\tone']],
    // Only the patch and the fragments are known here, so the removed line keeps its spaces.
    ['from the middle of a line', 'one', 'uno', ['  one']],
  ])('keeps the added line of a big file after an edit %s', (_name, from, to, removed) => {
    const dir = folder();
    touch(dir, 'f.py', 'a\n\tuno\n');
    const result = { ...edit(null, from, to), filePath: `${dir}/f.py` };
    const files = filesOf(toolResult(5, result, ['\tone'], ['\tuno']));
    expect(files.map((f) => [f.removed, f.added])).toEqual([[removed, ['\tuno']]]);
  });

  it('drops a file whose added line a shell command took away again', () => {
    const dir = folder();
    touch(dir, 'f.py', '\tone\n');
    const change = { ...edit('\tone\n', '\tone\n', '\tone\n\tbad\n'), filePath: `${dir}/f.py` };
    expect(filesOf(toolResult(5, change, [], ['\tbad']), commandLine(9, 'sed -i /bad/d f.py', dir))).toEqual([]);
  });

  const before = 'a\n\tkept\n\tgone\n';
  const after = 'a\n\tkept\n';

  it.each([
    ['an edit', { originalFile: before, oldString: '\tgone\n', newString: '' }],
    ['an overwrite of a big file', { originalFile: null, content: after }],
  ])('drops a line that a commit added and %s removed', (_name, result) => {
    const dir = repo();
    write(dir, 'f.py', 'a\n');
    save(dir, -50, 'base');
    write(dir, 'f.py', before);
    const sha = save(dir, 10, 'add');
    touch(dir, 'f.py', after);
    const files = filesOf(
      editResult(5, `${dir}/f.py`, 'a\n', 'a\n', before),
      commandLine(9, 'git commit -am add', dir),
      replyLine(20, sha),
      toolResult(30, { filePath: `${dir}/f.py`, ...result }, ['\tgone'], []),
    );
    expect(files.map((f) => f.added)).toEqual([['\tkept']]);
  });

  it('leaves a line that really starts with two spaces', () => {
    const [file] = filesOf(editResult(5, '/r/f.py', '\ty\n  x\n', '  x', '  y'));
    expect([file.removed, file.added]).toEqual([['  x'], ['  y']]);
  });
});
