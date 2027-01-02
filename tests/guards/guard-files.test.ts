import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { answerOf, openQuestion, type GuardEvent } from '../../src/base/guards/guard-log.js';
import { guardFiles, type GuardEntry, type GuardFiles } from '../../src/infra/guards/guard-files.js';
import { makeRoot } from '../_helpers/make-root.js';

const CODE = 'function guard(ctx) { return []; }\n';

function setUp(...names: string[]) {
  const root = makeRoot('guards', { init: false });
  const files = guardFiles(root);
  const notes = names.map((name) => {
    const note = join(root, `${name}.md`);
    writeFileSync(note, `---\ntype: feedback\n---\nNever do ${name}.\n`);
    files.save(note, CODE);
    return note;
  });
  return { root, files, notes };
}

const only = (files: GuardFiles): GuardEntry => {
  const [entry, ...rest] = files.list();
  expect(rest).toEqual([]);
  return entry;
};

const event = (
  guard: string,
  kind: 'asked' | 'wrong' | 'kept',
  turn: string,
  at = new Date().toISOString(),
): GuardEvent => ({ at, guard, kind, session: 's1', turn });

/** One question per turn; `null` leaves it unanswered. */
function ask(files: GuardFiles, guard: string, answers: ('wrong' | 'kept' | null)[], at?: string): void {
  answers.forEach((answer, i) => {
    files.append(event(guard, 'asked', `t${i}`, at));
    if (answer) files.append(event(guard, answer, `t${i}`, at));
  });
}

const states = (files: GuardFiles): Record<string, string> =>
  Object.fromEntries(files.list().map((g) => [g.id, g.state]));

describe('the off rule', () => {
  it('turns off only the guard that got a wrong answer', () => {
    vi.useFakeTimers();
    try {
      const { files, notes } = setUp('a', 'b');
      const [bad, other] = files.list().map((g) => g.id);
      ask(files, other, ['kept', 'kept']);
      ask(files, bad, ['wrong']);
      expect(states(files)).toEqual({ [bad]: 'off', [other]: 'live' });
      ask(files, bad, ['kept']);
      expect(states(files)[bad]).toBe('off');
      vi.advanceTimersByTime(1000);
      // An id does not name its note, so save both again.
      for (const note of notes) files.save(note, CODE);
      expect(states(files)).toEqual({ [bad]: 'live', [other]: 'live' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count the answer to a question asked before the guard was saved again', () => {
    const { files } = setUp('a');
    const id = only(files).id;
    files.append(event(id, 'asked', 't1', '2000-01-01T00:00:00.000Z'));
    files.append(event(id, 'wrong', 't1'));
    expect(only(files).state).toBe('live');
  });

  it('does not count events from before the guard was saved', () => {
    const { files } = setUp('a');
    ask(files, only(files).id, ['wrong', 'wrong', 'wrong'], '2000-01-01T00:00:00.000Z');
    expect(only(files).state).toBe('live');
  });
});

describe('the open question', () => {
  it('is only that of this session and turn, until it has an answer', () => {
    const asked = event('g', 'asked', 't1');
    expect(openQuestion([asked], 's1', 't1')).toEqual(asked);
    expect(openQuestion([asked], 's2', 't1')).toBeUndefined();
    expect(openQuestion([asked], 's1', 't2')).toBeUndefined();
    expect(openQuestion([asked, event('g', 'kept', 't1')], 's1', 't1')).toBeUndefined();
  });

  it.each([
    ['Not broken: x', 'wrong'],
    ['**Not broken:** x', 'wrong'],
    ['\n  \nNot broken: x', 'wrong'],
    ['Broken: x', 'kept'],
    ['Ordered: x', 'kept'],
    ['Broken: the check is not broken', 'kept'],
    ['Done.\nNot broken: x', 'kept'],
    ['', 'kept'],
  ])('reads the answer %j as %s', (reply, answer) => {
    expect(answerOf(reply)).toBe(answer);
  });
});

describe('guard files', () => {
  it('is live, then changed after an edit of the note, then gone after it is deleted', () => {
    const { files, notes } = setUp('a');
    expect(only(files)).toMatchObject({ state: 'live', code: CODE, record: { note: notes[0] } });
    writeFileSync(notes[0], '---\ntype: feedback\n---\nAlways do a.\n');
    expect(only(files).state).toBe('changed');
    rmSync(notes[0]);
    expect(only(files).state).toBe('gone');
  });

  it('stays live after an edit of the frontmatter only', () => {
    const { files, notes } = setUp('a');
    writeFileSync(notes[0], '---\ntype: feedback\nmodified: today\n---\nNever do a.\n');
    expect(only(files).state).toBe('live');
  });

  it('replaces the guard on a second save, and removes it by any spelling of the path', () => {
    const { files, notes } = setUp('a');
    const spelled = process.platform === 'win32' ? notes[0].toUpperCase().replaceAll('\\', '/') : notes[0];
    files.save(spelled, 'second');
    expect(only(files)).toMatchObject({ state: 'live', code: 'second' });
    expect(files.remove(spelled)).toBe(true);
    expect(files.remove(notes[0])).toBe(false);
    expect(files.list()).toEqual([]);
  });

  it('names a guard with a bad header, skips a damaged log line, and reads the rest', () => {
    const { root, files } = setUp('a', 'b');
    const [broken, good] = files.list().map((g) => g.id);
    const file = join(root, 'guards', `${broken}.js`);
    writeFileSync(file, readFileSync(file, 'utf8').replace('hippo-guard', 'hippo-gvard'));
    appendFileSync(join(root, 'guards', 'log.jsonl'), 'not json\n{"kind":"asked"}\n');
    ask(files, good, ['wrong', 'wrong', 'wrong']);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(files.events()).toHaveLength(6);
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(files.list()).toContainEqual({ id: broken, state: 'damaged', file });
      expect(states(files)[good]).toBe('off');
    } finally {
      stderr.mockRestore();
    }
    expect(readdirSync(join(root, 'guards'))).toHaveLength(3);
  });

  it('reads the event after a log line that broke off with no newline', () => {
    const { root, files } = setUp('a');
    files.append(event('g', 'asked', 't1'));
    appendFileSync(join(root, 'guards', 'log.jsonl'), '\n{"kind":"ask');
    files.append(event('g', 'kept', 't1'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(files.events().map((e) => e.kind)).toEqual(['asked', 'kept']);
    } finally {
      stderr.mockRestore();
    }
  });

  it('keeps the other guards running when one note cannot be read', () => {
    const { files, notes } = setUp('a', 'b');
    rmSync(notes[0]);
    mkdirSync(notes[0]);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      expect(Object.values(states(files)).sort()).toEqual(['damaged', 'live']);
    } finally {
      stderr.mockRestore();
    }
  });
});
