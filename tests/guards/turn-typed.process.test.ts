// What the user typed in a turn, as the turn reader gives it.
import { describe, expect, it } from 'vitest';
import { clock, commandLine, replyLine, userLine } from '../_helpers/guard-transcript.js';
import { read } from '../_helpers/guard-turn.js';

describe('the typed text of a turn', () => {
  it.each([
    ['a message', 'restart it', {}, 'restart it'],
    [
      'a message beside an open file',
      [
        { type: 'text', text: '<ide_opened_file>a.ts</ide_opened_file>' },
        { type: 'text', text: 'restart it' },
      ],
      {},
      'restart it',
    ],
    ['a task notice', '<task-notification>restart it</task-notification>', {}, ''],
    ['another chat', 'restart it', { isMeta: true, promptSource: 'system' }, ''],
  ])('gives what the user typed for %s', (_name, content, extra, typed) => {
    const turn = read([userLine(0, 'older'), userLine(1, content, extra), replyLine(2, 'a')]);
    expect(turn.work.user).toBe(typed);
  });

  it('gives a message typed while the agent worked beside the first one', () => {
    const queued = {
      type: 'attachment',
      timestamp: clock(2),
      attachment: {
        type: 'queued_command',
        commandMode: 'prompt',
        origin: { kind: 'human' },
        prompt: 'and restart it',
      },
    };
    const turn = read([userLine(0, 'load the config'), commandLine(1, 'ls', '/'), queued, replyLine(3, 'a')]);
    expect(turn.work.user).toBe('load the config\nand restart it');
  });
});
