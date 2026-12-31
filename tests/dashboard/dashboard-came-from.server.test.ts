// The drawer says where a memory came from, whether its chat's file is here, and nothing that its reader may not see.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Layer, type MemoryEntry } from '../../src/base/memory/entry.js';
import { remember } from '../../src/api/memories/remember.js';
import type { MemorySource } from '../../src/api/dashboard/types.js';
import { apiCtx } from '../_helpers/api-ctx.js';
import {
  get,
  isoAgo,
  makeStore,
  seed,
  startDashboard,
  type RunningDashboard,
  type TmpStore,
} from '../_helpers/dashboard-fixture.js';
import { makeRoot } from '../_helpers/make-root.js';

const SAVED_ON_PURPOSE = 'Saved on purpose, by a person or an agent';
const NO_CHAT = 'Hippo did not note which chat.';
const CODEX_ID = '019a0000-1111-7222-8333-00000000000a';
const ROLLOUT = 'rollout-2026-01-02T03-04-05-019a0000-1111-7222-8333-00000000000b';

let store: TmpStore;
let dash: RunningDashboard;
let home = '';
let apiSaved = '';

const words = (text: string, madeFrom: string[] = []): MemorySource => ({ words: text, chat: null, madeFrom });
const chat = (kind: string, id: string, fileHere: boolean | null = false): MemorySource => ({
  words: kind,
  chat: { id, day: isoAgo(5), fileHere },
  madeFrom: [],
});
const inChat = (source: string, id: string): Partial<MemoryEntry> => ({ source, sourceSessionId: id });
const merge = (parents: string[]): Partial<MemoryEntry> => ({
  source: 'consolidation',
  layer: Layer.Semantic,
  parents,
});

const ROWS: readonly (readonly [string, Partial<MemoryEntry>, MemorySource])[] = [
  ['a typed message', { ...inChat('user-message', 's-typed'), kind: 'raw' }, chat('a typed message', 's-typed')],
  ['a session summary', inChat('compaction:s-sum', 's-sum'), chat('session summary', 's-sum')],
  ['a captured note', inChat('capture', 's-note'), chat('a captured note', 's-note')],
  ['a tool error', inChat('tool-failure', 's-err'), chat('a saved tool error', 's-err')],
  ['a note saved in a chat', inChat('cli', 's-cli'), chat('a note saved on purpose', 's-cli')],
  [
    'a shared copy of a chat note',
    inChat('shared:alder:2026-01-02T03:04:05.000Z', 's-copy'),
    chat('a copy from another store', 's-copy'),
  ],
  [
    'an imported file',
    { source: 'agent-memory:claude-code:p-0123456789ab/notes.md#0123456789ab' },
    words("Claude Code's memory file notes.md"),
  ],
  ['an import of the old kind', { source: 'claude-memory:birch.md' }, words("Claude Code's memory file birch.md")],
  [
    'an import of an unknown agent',
    { source: 'agent-memory:newtool:p-0123456789ab/notes.md#0123456789ab' },
    words("An agent's memory file"),
  ],
  ['an address', { artifactRef: 'https://example.test/notes/7' }, words('https://example.test/notes/7')],
  [
    'a session address, which is not shown',
    { source: 'capture', artifactRef: 'session:s-hidden' },
    words(`A note captured from a chat. ${NO_CHAT}`),
  ],
  [
    'a merged note, though the sleep noted a chat',
    { ...merge(['mem_r_a', 'mem_r_b']), sourceSessionId: 's-merge' },
    words('2 other memories (merge of related memories)', ['mem_r_a', 'mem_r_b']),
  ],
  [
    'two tool errors of one chat that were merged',
    { ...merge(['mem_r_err1', 'mem_r_err2']), sourceSessionId: 's-twice' },
    words('2 other memories (merge of related memories)', ['mem_r_err1', 'mem_r_err2']),
  ],
  [
    'a shared copy of a merged note, whose parts stayed at home',
    { ...merge(['mem_gone']), source: 'promoted:/made/up/alder/.hippo' },
    words('Other memories (merge of related memories)'),
  ],
  ['a note that a reviewer edited, which names the held row', { parents: ['mem_r_a'] }, words(SAVED_ON_PURPOSE)],
  [
    'a fact taken from a note',
    { extractedFrom: 'mem_r_a', dagLevel: 1 },
    words('Another memory (a fact taken from it)', ['mem_r_a']),
  ],
  ['a save on purpose', { source: 'cli-global' }, words(SAVED_ON_PURPOSE)],
  ['a summary that sleep wrote', { dagLevel: 2 }, words('A summary that hippo wrote from other memories')],
  ['an import by name', { source: 'import:chatgpt' }, words('Imported from chatgpt')],
  ['a shared copy', { source: 'shared:alder:2026-01-02T03:04:05.000Z' }, words('Shared from the project alder')],
  ['a shared copy with no project', { source: 'shared::2026-01-02T03:04:05.000Z' }, words('Shared from another store')],
  ['a promoted copy', { source: 'promoted:/made/up/alder/.hippo' }, words("Copied from a project's own store")],
  ['a typed object', { source: 'decision' }, words('A saved decision')],
  ['a note from git', { source: 'git' }, words('Learned from git history')],
  ['a failure under watch', { source: 'autolearn' }, words('A command that failed under hippo watch')],
  ['a digest with no chat', { source: 'session-digest' }, words('Session digest')],
  ['an unknown word', { source: 'zebra-feed' }, words('zebra-feed')],
  ['nothing', { source: '' }, words('Hippo did not note where this came from')],
  ['an old tool error with no chat', { source: 'tool-failure' }, words(`A saved tool error. ${NO_CHAT}`)],
  [
    'an old merge that names no memory',
    { source: 'consolidation' },
    words('A merge of related memories. Hippo did not note which memories.'),
  ],
];

/** The parts the rows above are made from. */
const PARTS = ['mem_r_a', 'mem_r_b', 'mem_r_err1', 'mem_r_err2'];

beforeAll(async () => {
  store = makeStore('dash-came-from');
  for (const id of PARTS) seed(store.hippoRoot, `made-up part ${id}`, { id });
  ROWS.forEach(([name, over], i) => seed(store.hippoRoot, `made-up memory: ${name}`, { id: `mem_r_${i}`, ...over }));
  apiSaved = (await remember(apiCtx(store.hippoRoot), { content: 'the Alder part list is in one file' })).id;
  dash = await startDashboard(store.hippoRoot);
});

afterAll(async () => {
  await dash?.close();
  store?.cleanup();
});

beforeEach(() => {
  home = makeRoot('came-from-home', { init: false });
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'COPILOT_HOME']) vi.stubEnv(key, '');
});

async function detail(port: number, id: string): Promise<{ source: MemorySource; body: string }> {
  const reply = await get(port, `/api/memory/${id}`);
  expect(reply.status, reply.body).toBe(200);
  // SAFETY: a 200 of this route is a MemoryDetail.
  const { source } = JSON.parse(reply.body) as { source: MemorySource };
  return { source, body: reply.body };
}

/** Writes an empty file at `parts` under the throwaway home. */
function put(...parts: string[]): string {
  const file = path.join(home, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

describe('where a memory came from', () => {
  it.each(ROWS.map(([name, , expected], i) => [name, `mem_r_${i}`, expected] as const))(
    'says it for %s',
    async (_name, id, expected) => {
      const { source, body } = await detail(dash.port, id);
      expect(source).toEqual(expected);
      expect(body).not.toContain('/made/up');
      expect(body).not.toContain('session:s-hidden');
    },
  );

  it('says it for a save through the api with no source', async () => {
    expect((await detail(dash.port, apiSaved)).source).toEqual(words(SAVED_ON_PURPOSE));
  });
});

describe("whether the chat's file is still here", () => {
  const chatRow = (id: string, session: string): void => {
    seed(store.hippoRoot, `made-up note of ${id}`, { id, ...inChat('capture', session) });
  };
  const here = async (id: string): Promise<boolean | null | undefined> =>
    (await detail(dash.port, id)).source.chat?.fileHere;

  beforeAll(() => {
    chatRow('mem_f_claude', 's-claude');
    chatRow('mem_f_codex', CODEX_ID);
    chatRow('mem_f_rollout', ROLLOUT);
    chatRow('mem_f_copilot', 's-copilot');
    chatRow('mem_f_climb', '../../x');
  });

  it.each([
    ['Claude Code', 'mem_f_claude', ['.claude', 'projects', 'made-up-folder', 's-claude.jsonl']],
    [
      'Codex',
      'mem_f_codex',
      ['.codex', 'sessions', '2026', '01', '02', `rollout-2026-01-02T03-04-05-${CODEX_ID}.jsonl`],
    ],
    ['Codex under its whole file name', 'mem_f_rollout', ['.codex', 'sessions', '2026', `${ROLLOUT}.jsonl`]],
    ['Copilot CLI', 'mem_f_copilot', ['.copilot', 'session-state', 's-copilot', 'events.jsonl']],
  ])('finds a %s file, and no longer after it is deleted', async (_agent, id, parts) => {
    const file = put(...parts);
    expect(await here(id)).toBe(true);
    fs.rmSync(file);
    expect(await here(id)).toBe(false);
  });

  it('does not join an id that is no file name to a path', async () => {
    // Where `projects/<folder>/../../x.jsonl` leads: a join of the id would find it.
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'made-up-folder'), { recursive: true });
    put('.claude', 'x.jsonl');
    expect(await here('mem_f_climb')).toBeNull();
  });

  it('does not say with no home folder set', async () => {
    // Empty makes os.homedir() throw on Windows.
    vi.stubEnv('HOME', undefined);
    vi.stubEnv('USERPROFILE', undefined);
    expect(await here('mem_f_claude')).toBeNull();
  });
});

describe('what a reader is not told', () => {
  it('names no memory that the hub would not open, and counts none of them', async () => {
    const root = store.hippoRoot;
    const hidden = [
      seed(root, 'made-up part of another tenant', { id: 'mem_h_tenant', tenantId: 'tenant_b' }).id,
      seed(root, 'made-up part that is personal', { id: 'mem_h_own', scope: 'personal:private:bob' }).id,
      seed(root, 'made-up part that was replaced', { id: 'mem_h_closed', supersededBy: 'mem_r_a' }).id,
    ];
    seed(root, 'made-up merge of four', { id: 'mem_h_some', ...merge(['mem_r_a', ...hidden]) });
    seed(root, 'made-up merge of hidden parts', { id: 'mem_h_none', ...merge(hidden) });
    seed(root, 'made-up fact of a hidden note', { id: 'mem_h_fact', extractedFrom: hidden[1], dagLevel: 1 });

    for (const [id, expected] of [
      ['mem_h_some', words('Other memories (merge of related memories)', ['mem_r_a'])],
      ['mem_h_none', words('Other memories (merge of related memories)')],
      ['mem_h_fact', words('Another memory (a fact taken from it)')],
    ] as const) {
      const { source, body } = await detail(dash.port, id);
      expect(source).toEqual(expected);
      for (const other of hidden) expect(body).not.toContain(other);
    }
  });

  it('sends no chat id from a store that serves many people', async () => {
    const team = makeStore('dash-came-from-team');
    fs.writeFileSync(path.join(team.hippoRoot, 'config.json'), JSON.stringify({ sharedStore: true }));
    seed(team.hippoRoot, 'made-up team note', { id: 'mem_t_note', ...inChat('capture', 's-team-chat') });
    const shared = await startDashboard(team.hippoRoot);
    try {
      const { source, body } = await detail(shared.port, 'mem_t_note');
      expect(source).toEqual(words('A chat (a captured note)'));
      expect(body).not.toContain('s-team-chat');
    } finally {
      await shared.close();
      team.cleanup();
    }
  });
});
