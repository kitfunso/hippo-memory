// A note that a person deletes stays deleted when its chat ends later, whichever way the chat is saved.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getHippoDbPath } from '../../src/db/connect.js';
import { DatabaseSync } from '../../src/db/sqlite.js';
import { serve } from '../../src/server.js';
import { chatWorld, idIn, type ChatWorld } from '../_helpers/chat-world.js';
import { compactionRows, postCompactPayload, summaryWith } from '../_helpers/compaction-hooks.js';

const RULE = 'Never deploy the Alder service on Friday';
const PROMISE = 'Hippo will not save these words again as a note from what was said so far.';

const FULL_DISK =
  "CREATE TRIGGER no_mark BEFORE INSERT ON forgotten_values BEGIN SELECT RAISE(ABORT, 'the disk is full'); END";

/** A note saved by hand and deleted, as the person asks for in a chat. */
async function savedAndForgotten(w: ChatWorld, text: string): Promise<string> {
  const id = idIn(await w.hippo(['remember', text]));
  const { stdout } = await w.hippo(['forget', id]);
  return stdout;
}

function alter(w: ChatWorld, sql: string): void {
  const db = new DatabaseSync(getHippoDbPath(w.root));
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

describe('a deleted note and the end of its chat', () => {
  it('stays deleted, note and typed message', async () => {
    const w = chatWorld();
    w.say('user', `Remember this: ${RULE}.`, -5);
    await savedAndForgotten(w, RULE);
    const log = await w.end();
    expect(w.holding('Alder')).toEqual([]);
    expect(log).toMatch(/Captured 0 items \(0 skipped as duplicates, [12] rejected\)/);
  });

  it('goes with its note when `hippo supersede --undo` takes the wrong text back', async () => {
    const w = chatWorld();
    const old = idIn(await w.hippo(['remember', 'Always deploy the Alder service on Friday']));
    w.say('user', `Remember this: ${RULE}.`, -5);
    const wrong = /→ (\S+)/.exec((await w.hippo(['supersede', old, RULE])).stdout)![1]!;
    await w.end();
    expect(w.holding(RULE)).toHaveLength(3);

    const { stdout } = await w.hippo(['supersede', '--undo', wrong]);

    expect(stdout.match(/Also removed copy that hippo saved from the chat/g)).toHaveLength(2);
    expect(w.rows().map((row) => row.id)).toEqual([old]);
    expect((await w.hippo(['recall', 'deploy the Alder service on Friday'])).stdout).not.toContain('Never');
  });

  it('is named by the undo when it holds the wrong text among other words', async () => {
    const w = chatWorld();
    const old = idIn(await w.hippo(['remember', 'Always deploy the Alder service on Friday']));
    w.say('user', `We decided: ${RULE}.`, -5);
    await w.hippo(['supersede', old, RULE]);
    await w.end();
    const longer = w.rows().filter((row) => row.source !== 'cli');

    const { stdout } = await w.hippo(['supersede', '--undo', old]);

    expect(longer.length).toBeGreaterThan(0);
    for (const { id } of longer) {
      expect(stdout).toContain(`Saved from the chat, holds these words and stays: ${id}. To remove it too, run`);
    }
  });

  it('stays when it says the text that an undo restores, and no command tells to delete it', async () => {
    const w = chatWorld();
    const typed = `Remember this: ${RULE} and never the Birch service.`;
    w.say('user', typed, -5);
    await w.end();
    const note = w.rows().find((row) => row.source === 'capture')!.id;
    const wrong = /→ (\S+)/.exec((await w.hippo(['supersede', note, RULE])).stdout)![1]!;
    const first = w.rows().length;
    w.say('user', typed, 5);
    await w.end();
    expect(w.rows().length).toBeGreaterThan(first);
    const right = w.rows().flatMap((row) => (row.id === wrong ? [] : [row.id]));

    const { status, stdout } = await w.hippo(['supersede', '--undo', note]);

    expect(status).toBe(0);
    expect(stdout).not.toContain('hippo forget');
    expect(w.rows().map((row) => row.id)).toEqual(right);
  });

  it('removes the typed message through the local server key as the dry run says', async () => {
    const w = chatWorld();
    w.say('user', `Remember this: ${RULE}.`, -5);
    await w.end();
    const id = w.rows().find((row) => row.source === 'capture')!.id;
    const typed = w.rows().find((row) => row.source === 'user-message')!;
    expect(typed.owner).toBe('user:local');
    const server = await serve({ hippoRoot: w.root, port: 0 });
    try {
      const opts = { env: { HIPPO_REQUIRE_SERVER: '1' } };
      const copy = `copy that hippo saved from the chat ${typed.id}`;
      expect((await w.hippo(['forget', id, '--dry-run'], opts)).stdout).toContain(`Would also remove ${copy}`);
      expect((await w.hippo(['forget', id], opts)).stdout).toContain(`Also removed ${copy}`);
      expect(w.holding('Alder')).toEqual([]);
    } finally {
      await server.stop();
    }
  });

  it('keeps an open named note out of an unscoped chat save', async () => {
    const w = chatWorld();
    w.say('user', `Remember this: ${RULE}.`, -5);
    const id = idIn(await w.hippo(['remember', RULE, '--scope', 'backend']));
    expect((await w.hippo(['forget', id])).stdout).toContain(PROMISE);
    await w.end();
    expect(w.holding('Alder')).toEqual([]);
  });

  it('stays deleted when the note writes names of code in backticks', async () => {
    const w = chatWorld();
    const rule = "Always use `hippo`'s CLI for the Alder service";
    w.say('user', `Remember this: ${rule}.`, -5);
    await savedAndForgotten(w, rule);
    await w.end();
    expect(w.holding('Alder')).toEqual([]);
  });

  it('saves both the note and the typed message when nothing was deleted', async () => {
    const w = chatWorld();
    w.say('user', `Remember this: ${RULE}.`, -5);
    await w.end();
    expect(w.holding('Alder')).toHaveLength(2);
  });

  it('stays out, note and typed message, when the person rejects it', async () => {
    const w = chatWorld();
    w.say('user', `Remember this: ${RULE}.`, -5);
    const id = idIn(await w.hippo(['remember', RULE]));
    await w.hippo(['reject', id, '--reason', 'wrong']);
    await w.end();
    expect(w.holding('Alder')).toEqual([]);
  });

  it.each([[[]], [['--close', 'notes']]])(
    'stays deleted when the chat was saved %j before and after',
    async (close) => {
      const w = chatWorld();
      w.say('user', `Remember this: ${RULE}.`, -5);
      await w.end(...close);
      const note = w.rows().find((row) => row.source === 'capture');
      await w.hippo(['forget', note?.id ?? '']);
      w.say('user', 'Go on with the tests.', 1);
      w.say('assistant', 'Done.', 1);
      await w.end(...close);
      expect(w.holding('Go on')).not.toEqual([]);
      expect(w.holding('Alder').filter((row) => /^(capture|user-message)/.test(row))).toEqual([]);
    },
  );

  it('stays deleted when the agent deletes it in the same chat and says so', async () => {
    const w = chatWorld();
    w.say('user', `Remember this: ${RULE}.`, -5);
    const id = idIn(await w.hippo(['remember', RULE]));
    w.say('user', 'Please delete that note.', -2);
    await w.hippo(['forget', id]);
    w.say('assistant', `I decided to remove the note "${RULE}".`, 1);
    await w.end();
    expect(w.holding('Alder')).toEqual([]);
  });

  it.each([
    ['a folder with no Git', { git: false }],
    ['a folder with Git', { git: true }],
  ])('stays deleted in %s', async (_name, options) => {
    const w = chatWorld(options);
    w.say('user', `${RULE} because the CI is slow.`, -5);
    await savedAndForgotten(w, RULE);
    await w.end();
    expect(w.holding('Alder')).toEqual([]);
  });

  it('keeps out a typed message that the capture makes no note of', async () => {
    const w = chatWorld();
    w.say('user', 'My home address is 5 Elm Street. Please add it to the contact page.', -5);
    await savedAndForgotten(w, 'My home address is 5 Elm Street.');
    await w.end();
    expect(w.holding('Elm Street')).toEqual([]);
  });

  it('keeps the other rule of a message whose deleted sentence keeps the message out', async () => {
    const w = chatWorld();
    w.say('user', 'Add a retry to the fetch in src/net.ts.', -9);
    w.say('user', `${RULE}. Always run the linter before a commit.`, -5);
    await savedAndForgotten(w, RULE);
    const log = await w.end();
    expect(w.holding('Alder')).toEqual([]);
    expect(w.holding('linter')).toEqual(['capture: Always run the linter before a commit']);
    expect(log).toMatch(/rejected\)/);
  });

  it('saves what the person types after the delete, the same words too', async () => {
    const w = chatWorld();
    w.say('user', `Remember this: ${RULE}.`, -5);
    await savedAndForgotten(w, RULE);
    w.say('user', `${RULE}, but never on Monday too.`, 1);
    await w.end();
    expect(w.holding('Monday').map((row) => row.split(':')[0])).toEqual(['capture', 'user-message']);
  });

  it('saves a message that is typed again after the delete, by its later time', async () => {
    const w = chatWorld();
    w.say('user', `${RULE}.`, -5, 'first');
    await savedAndForgotten(w, RULE);
    w.say('user', `${RULE}.`, 1, 'second');
    await w.end();
    expect(w.holding('Alder').map((row) => row.split(':')[0])).toEqual(['capture', 'user-message']);
    expect(w.rows().find((row) => row.source === 'user-message')?.artifactRef).toBe('session:s1/second');
  });

  it('counts a second delete: what was said between the two stays out', async () => {
    const w = chatWorld();
    await savedAndForgotten(w, RULE);
    w.say('user', `${RULE}.`);
    await savedAndForgotten(w, RULE);
    await w.end();
    expect(w.holding('Alder')).toEqual([]);
  });

  it('saves the note by hand again, and the chat adds no copy', async () => {
    const w = chatWorld();
    w.say('user', `Remember this: ${RULE}.`, -5);
    await savedAndForgotten(w, RULE);
    await w.hippo(['remember', RULE]);
    await w.end();
    expect(w.holding('Alder')).toEqual([`cli: ${RULE}`]);
  });
});

describe('each save from a chat asks about the deleted note', () => {
  it('hippo capture --file, and its dry run says the same', async () => {
    const w = chatWorld();
    await savedAndForgotten(w, RULE);
    const file = path.join(w.home, 'chat.txt');
    fs.writeFileSync(file, `${RULE}.\n`);
    const dry = await w.hippo(['capture', '--file', file, '--dry-run']);
    expect(dry.stdout).toMatch(/\[reject\] .*Alder.* - matches a deleted note/);
    const { stdout } = await w.hippo(['capture', '--file', file]);
    expect([stdout, dry.stdout]).toEqual(Array(2).fill(expect.stringMatching(/Captured 0 items \(.* 1 rejected\)/)));
    expect(w.holding('Alder')).toEqual([]);
  });

  it('hippo capture --global asks the marks of the global store', async () => {
    const w = chatWorld();
    const id = idIn(await w.hippo(['remember', RULE, '--global']));
    const forgot = await w.hippo(['forget', id], { cwd: w.home });
    expect(forgot.stdout.trim()).toBe(`Forgot ${id}`);
    const file = path.join(w.home, 'chat.txt');
    fs.writeFileSync(file, `${RULE}.\n`);
    const { stdout } = await w.hippo(['capture', '--file', file, '--global']);
    expect(stdout).toMatch(/Captured 0 items \(.* 1 rejected\)/);
  });

  it('a chat summary item with several sentences', async () => {
    const w = chatWorld();
    await savedAndForgotten(w, RULE);
    const items = [`Rule: Work in small steps here. ${RULE}. Ask Dana first.`, 'Decision: we store dates as UTC here'];
    const input = postCompactPayload('s1', w.folder, summaryWith(items));
    await w.hippo(['post-compact'], { input });
    expect(w.holding('Alder')).toEqual([]);
    expect(w.holding('UTC')).toHaveLength(1);
    expect(compactionRows(w.root)).toMatchObject([
      { status: 'done', summary: null, items_json: JSON.stringify([items[1]]) },
    ]);
  });
});

describe('what the agent says in its own words, which carry no time', () => {
  const COOKIE = 'Login fix: it works now because the cookie is set per domain';
  const PORT = 'Decision: the Alder API runs on port 4000 again after the rollback';

  /** A chat with one reply and one summary, each with words of a note that was deleted just now. It
   * opens `opened` minutes from now, before its first message. */
  async function chatFrom(minutes: number, opened = minutes): Promise<ChatWorld> {
    const w = chatWorld();
    await savedAndForgotten(w, 'The Alder API runs on port 4000. It works now.');
    const chat = path.join(w.home, 'chat.jsonl');
    const at = (from: number) => new Date(Date.now() + from * 60_000).toISOString();
    const message = { role: 'user', content: 'Please look at the login page.' };
    const lines = [
      { type: 'queue-operation', timestamp: at(minutes) },
      { type: 'system', timestamp: at(opened) },
      { type: 'user', cwd: w.folder, timestamp: at(minutes), message },
    ];
    fs.appendFileSync(chat, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
    w.say('assistant', `${COOKIE}.\n\n${PORT}.`, minutes);
    const payload = JSON.parse(postCompactPayload('s1', w.folder, summaryWith([COOKIE, PORT])));
    await w.hippo(['post-compact'], { input: JSON.stringify({ ...payload, transcript_path: chat }) });
    return w;
  }
  const sources = (w: ChatWorld, words: string): string[] =>
    w.holding(words).map((row) => row.slice(0, row.indexOf(':')));

  it('is saved by all three saves of a chat that began after the delete', async () => {
    const w = await chatFrom(1);
    await w.end();
    expect(sources(w, 'cookie')).toEqual(['compaction', 'session-digest']);
    expect(sources(w, 'port 4000')).toEqual(['capture', 'compaction', 'session-digest']);
  });

  it.each([
    ['with a message', -5],
    ['with no message yet', 1],
  ])('stays out of all three when the chat was open at the delete, %s', async (_, minutes) => {
    const w = await chatFrom(minutes, -5);
    await w.end();
    expect([...w.holding('cookie'), ...w.holding('port 4000')]).toEqual([]);
    expect(w.holding('login page')).toHaveLength(1);
  });
});

describe('what forget prints', () => {
  it('says what stays out, and how to save a new version', async () => {
    const said = await savedAndForgotten(chatWorld(), RULE);
    expect(said).toContain(PROMISE);
    expect(said).toContain('Did you say a new version in this chat? Save it with `hippo remember`.');
  });

  it('names each copy from the chat that goes and that stays, first as a dry run', async () => {
    const w = chatWorld();
    w.say('user', `Remember this: ${RULE}.`, -5);
    w.say('user', `${RULE}, and tell Cedar first.`, -5);
    await w.end();
    const rows = w.rows();
    const idOf = (source: string, text: string) =>
      rows.find((row) => row.source === source && row.content.startsWith(text))!.id;
    const [saved, typed] = [idOf('capture', 'Remember'), idOf('user-message', 'Remember')];
    const longer = [idOf('capture', RULE), idOf('user-message', RULE)];
    const id = idIn(await w.hippo(['remember', RULE, '--force']));
    const said = (verb: string) =>
      `  ${verb} copy that hippo saved from the chat ${saved} (pinned)\n` +
      `  ${verb} copy that hippo saved from the chat ${typed}\n` +
      `  Saved from the chat, holds these words and stays: ${longer[0]}. ` +
      `To remove it too, run \`hippo forget ${longer[0]}\`.\n` +
      `  Saved from the chat, holds these words and stays: ${longer[1]}. ` +
      `To remove it too, run \`hippo forget ${longer[1]} --archive --reason "<why>"\`.\n`;
    expect((await w.hippo(['forget', id, '--dry-run'])).stdout).toContain(said('Would also remove'));
    expect((await w.hippo(['forget', id])).stdout).toContain(said('Also removed'));
    expect(
      w
        .rows()
        .map((row) => row.id)
        .sort(),
    ).toEqual(longer.sort());
  });

  it.each([
    ['a lesson from Git', "UPDATE memories SET source = 'git-learn'", []],
    ['a raw note', "UPDATE memories SET kind = 'raw'", ['--archive', '--reason', 'old']],
  ])('says so for %s too', async (_name, change, flags) => {
    const w = chatWorld();
    const id = idIn(await w.hippo(['remember', RULE]));
    alter(w, change);
    expect((await w.hippo(['forget', id, ...flags])).stdout).toContain(PROMISE);
    w.say('user', `${RULE}.`, -5);
    await w.end();
    expect(w.holding('Alder')).toEqual([]);
  });

  it('names the memory file of a note that an agent wrote, and promises nothing', async () => {
    const w = chatWorld();
    const id = idIn(await w.hippo(['remember', RULE]));
    alter(
      w,
      `UPDATE memories SET source = 'agent-memory:claude-code:p-0123456789ab/deploy.md::friday/0123456789ab#00ff' WHERE id = '${id}'`,
    );
    const { stdout } = await w.hippo(['forget', id]);
    expect(stdout).toContain(
      "This note comes from Claude Code's memory file deploy.md. Delete it there too, or hippo imports it again at the next sleep.",
    );
    expect(stdout).not.toContain(PROMISE);
  });

  it('promises nothing for a note that sleep merged, since its sources stay', async () => {
    const w = chatWorld();
    const id = idIn(await w.hippo(['remember', RULE]));
    alter(w, `UPDATE memories SET source = 'consolidation' WHERE id = '${id}'`);
    expect((await w.hippo(['forget', id])).stdout.trim()).toBe(`Forgot ${id}`);
  });
});

describe('when the marks cannot be written or read', () => {
  it('keeps the note and says why, when its marks cannot be written', async () => {
    const w = chatWorld();
    const id = idIn(await w.hippo(['remember', RULE]));
    alter(w, FULL_DISK);
    const { status, stderr } = await w.hippo(['forget', id]);
    expect([status, stderr.trim()]).toEqual([1, `Cannot forget ${id}: the disk is full`]);
    expect(w.holding('Alder')).toEqual([`cli: ${RULE}`]);
  });

  it('names the note that a running server could not delete', async () => {
    const w = chatWorld();
    const id = idIn(await w.hippo(['remember', RULE]));
    alter(w, FULL_DISK);
    const server = await serve({ hippoRoot: w.root, port: 0 });
    try {
      const { status, stderr } = await w.hippo(['forget', id], { env: { HIPPO_REQUIRE_SERVER: '1' } });
      // The server runs in this process, so its log lines stand before the words of the command.
      expect([status, stderr.trim().split('\n').at(-1)]).toEqual([1, `Cannot forget ${id}: internal server error`]);
    } finally {
      await server.stop();
    }
    expect(w.rows()).toHaveLength(1);
  });

  it('keeps the note and says why, when the table of the marks is lost', async () => {
    const w = chatWorld();
    const id = idIn(await w.hippo(['remember', RULE]));
    alter(w, 'DROP TABLE forgotten_values');
    const { status, stderr } = await w.hippo(['forget', id]);
    expect([status, stderr.trim()]).toEqual([1, `Cannot forget ${id}: no such table: forgotten_values`]);
    expect(w.rows()).toHaveLength(1);
  });

  it('saves nothing from the chat and says so, when the marks cannot be read', async () => {
    const w = chatWorld();
    w.say('user', 'Always run the linter before a commit.', -5);
    alter(w, 'DROP TABLE forgotten_values');
    const log = await w.end();
    expect(w.rows()).toEqual([]);
    expect(log).toContain('no such table: forgotten_values');
  });
});
