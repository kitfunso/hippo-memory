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

const filesOf = async (...lines: Parameters<typeof writeTranscript>[1]): Promise<TurnWork['files']> =>
  (await withRepoWork(read([userLine(0, 'go'), ...lines, replyLine(100, 'done')]), patient)).files;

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
  ])('gives the real lines of an edit of %s', async (_name, result, removed, added) => {
    const [file] = await filesOf(toolResult(5, result, removed, added));
    expect([file.removed, file.added]).toEqual([removed, added]);
  });

  it.each([
    ['of whole lines', '\tone', '\tuno', ['\tone']],
    // Only the patch and the fragments are known here, so the removed line keeps its spaces.
    ['from the middle of a line', 'one', 'uno', ['  one']],
  ])('keeps the added line of a big file after an edit %s', async (_name, from, to, removed) => {
    const dir = folder();
    touch(dir, 'f.py', 'a\n\tuno\n');
    const result = { ...edit(null, from, to), filePath: `${dir}/f.py` };
    const files = await filesOf(toolResult(5, result, ['\tone'], ['\tuno']));
    expect(files.map((f) => [f.removed, f.added])).toEqual([[removed, ['\tuno']]]);
  });

  it('drops a file whose added line a shell command took away again', async () => {
    const dir = folder();
    touch(dir, 'f.py', '\tone\n');
    const change = { ...edit('\tone\n', '\tone\n', '\tone\n\tbad\n'), filePath: `${dir}/f.py` };
    expect(await filesOf(toolResult(5, change, [], ['\tbad']), commandLine(9, 'sed -i /bad/d f.py', dir))).toEqual([]);
  });

  const before = 'a\n\tkept\n\tgone\n';
  const after = 'a\n\tkept\n';

  it.each([
    ['an edit', { originalFile: before, oldString: '\tgone\n', newString: '' }],
    ['an overwrite of a big file', { originalFile: null, content: after }],
  ])('drops a line that a commit added and %s removed', async (_name, result) => {
    const dir = repo();
    write(dir, 'f.py', 'a\n');
    save(dir, -50, 'base');
    write(dir, 'f.py', before);
    const sha = save(dir, 10, 'add');
    touch(dir, 'f.py', after);
    const files = await filesOf(
      editResult(5, `${dir}/f.py`, 'a\n', 'a\n', before),
      commandLine(9, 'git commit -am add', dir),
      replyLine(20, sha),
      toolResult(30, { filePath: `${dir}/f.py`, ...result }, ['\tgone'], []),
    );
    expect(files.map((f) => f.added)).toEqual([['\tkept']]);
  });

  it('leaves a line that really starts with two spaces', async () => {
    const [file] = await filesOf(editResult(5, '/r/f.py', '\ty\n  x\n', '  x', '  y'));
    expect([file.removed, file.added]).toEqual([['  x'], ['  y']]);
  });
});

describe('a big file, seen on the disk', () => {
  type Tool = readonly [result: object, removed: readonly string[], added: readonly string[]];

  /** The files of a turn whose tools got no old text, with `disk` as the turn left it. */
  function left(disk: string, ...tools: readonly Tool[]): Promise<TurnWork['files']> {
    const dir = folder();
    touch(dir, 'f.py', disk);
    const base = { filePath: `${dir}/f.py`, originalFile: null };
    return filesOf(
      ...tools.map(([result, removed, added], i) => toolResult(5 + i, { ...base, ...result }, removed, added)),
    );
  }

  const whole: Tool = [{ oldString: '\tx = 1', newString: '\tx = 2' }, ['\tx = 1'], ['\tx = 2']];
  const wholeBack: Tool = [{ oldString: '\tx = 2', newString: '\tx = 1' }, ['\tx = 2'], ['\tx = 1']];
  const middle: Tool = [{ oldString: '1', newString: '2' }, ['\tx = 1'], ['\tx = 2']];
  const middleBack: Tool = [{ oldString: '2', newString: '1' }, ['\tx = 2'], ['\tx = 1']];

  it.each([
    ['whole lines, then the middle of the line', whole, middleBack],
    ['the middle of a line, then whole lines', middle, wholeBack],
  ])('leaves no file when two edits take each other back: %s', async (_name, first, second) => {
    expect(await left('\tx = 1\n', first, second)).toEqual([]);
  });

  const deletion: Tool = [{ oldString: '  gone\n', newString: '' }, ['  gone'], []];
  const inLine: Tool = [{ oldString: 'a == 1', newString: 'b == 2' }, ['\tif a == 1:'], ['\tif b == 2:']];

  const overwrite: Tool = [{ content: 'a\nnew\n' }, ['old'], ['new']];

  it.each([
    ['an edit that only deletes a line', 'a\n  gone\n', deletion],
    ['an edit from the middle of a tab line', '\tif a == 1:\n', inLine],
    ['an overwrite', 'a\nold\n', overwrite],
  ])('leaves no file when the shell puts the old text back after %s', async (_name, disk, tool) => {
    expect(await left(disk, tool)).toEqual([]);
  });

  it('counts a removed line that is gone from the disk', async () => {
    expect((await left('a\n', deletion)).map((f) => f.removed)).toEqual([['  gone']]);
  });

  it('gives the tab lines that a formatter made of the spaces of a Write', async () => {
    const files = await left('\tnew\n', [{ content: '  new\n' }, ['old'], ['  new']]);
    expect(files.map((f) => f.added)).toEqual([['\tnew']]);
  });
});
