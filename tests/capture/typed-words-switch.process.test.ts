// With capture.userMessages off, a chat's end and its compaction keep none of the words the person typed.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { chatWorld, type ChatWorld } from '../_helpers/chat-world.js';
import { loadActiveTaskSnapshot } from '../_helpers/root-forms.js';

const TYPED = 'My manager Zebedee asks for the layoffs table again';

function chatWith(userMessages: boolean): ChatWorld {
  const w = chatWorld({ config: { capture: { userMessages } } });
  w.say('user', TYPED);
  w.say('assistant', 'The table is ready.');
  return w;
}

async function compact(w: ChatWorld): Promise<string> {
  const input = { session_id: 's1', transcript_path: path.join(w.home, 'chat.jsonl'), cwd: w.folder };
  const run = await w.hippo(['pre-compact'], { input: JSON.stringify({ ...input, hook_event_name: 'PreCompact' }) });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
}

/** The files under the home folder, but the chat itself, that hold `words` in any byte. */
const filesWith = (w: ChatWorld, words: string): string[] =>
  fs
    .readdirSync(w.home, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && file.name !== 'chat.jsonl')
    .map((file) => path.join(file.parentPath, file.name))
    .filter((file) => fs.readFileSync(file, 'latin1').includes(words));

function handoffs(w: ChatWorld): string {
  const db = openHippoDb(w.root);
  try {
    return JSON.stringify(db.prepare('SELECT * FROM session_handoffs').all());
  } finally {
    closeHippoDb(db);
  }
}

describe('with capture.userMessages off', () => {
  it.each([['the end of a chat'], ['the end of a reply', '--close', 'turn']])(
    '%s keeps no typed word',
    async (_name, ...args) => {
      const w = chatWith(false);
      await w.end(...args);
      expect(handoffs(w)).toBe('[]');
      expect(filesWith(w, 'Zebedee')).toEqual([]);
    },
  );

  it('a compaction keeps no typed word, and still asks for the memories', async () => {
    const w = chatWith(false);
    expect(await compact(w)).toContain('hippo');
    expect(loadActiveTaskSnapshot(w.root, 'default')).toBeNull();
    expect((await w.hippo(['compact-resume'])).stdout).not.toContain('Zebedee');
    expect(filesWith(w, 'Zebedee')).toEqual([]);
  });

  it('the summary of a compaction leaves its memories, not its list of typed messages', async () => {
    const w = chatWith(false);
    await compact(w);
    const lesson = 'Run the export test before each release, because a release without it failed';
    const summary = `<summary>\nAll user messages:\n- ${TYPED}\n\nMemories for hippo:\n- ${lesson}\n</summary>`;
    const input = { session_id: 's1', transcript_path: path.join(w.home, 'chat.jsonl'), cwd: w.folder };
    const post = { ...input, hook_event_name: 'PostCompact', compact_summary: summary };
    expect((await w.hippo(['post-compact'], { input: JSON.stringify(post) })).stdout).toContain('saved 1 memory');
    expect(w.holding('export test')).toHaveLength(1);
    expect(filesWith(w, 'Zebedee')).toEqual([]);
  });

  it('a snapshot that the person saved stays, and the handoff takes it', async () => {
    const w = chatWith(false);
    const own = ['--task', 'Ship the export', '--summary', 'Export wired', '--next-step', 'Test it'];
    await w.hippo(['snapshot', 'save', ...own, '--session', 's1']);
    await compact(w);
    expect(loadActiveTaskSnapshot(w.root, 'default')?.task).toBe('Ship the export');
    await w.end();
    expect(handoffs(w)).toContain('Export wired');
    expect(filesWith(w, 'Zebedee')).toEqual([]);
  });
});

it('with it on, both keep the words', async () => {
  const w = chatWith(true);
  await compact(w);
  expect(loadActiveTaskSnapshot(w.root, 'default')?.task).toBe(TYPED);
  await w.end();
  expect(handoffs(w)).toContain('Zebedee');
});
