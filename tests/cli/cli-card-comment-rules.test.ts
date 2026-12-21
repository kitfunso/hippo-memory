// `hippo card comment` follows the text and author rules the MCP tool and the dashboard follow, and
// `hippo card show` cannot be made to print a fake comment line.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { handleCard } from '../../src/surface/cli/card.js';
import { runInProcess } from '../_helpers/run-in-process.js';
import { makeRoot } from '../_helpers/make-root.js';
import { initTestStore } from '../_helpers/store-template.js';
import { removeDir } from '../_helpers/remove-dir.js';
import { cardDetailOf } from '../_helpers/card-detail.js';

let root = '';
let store = '';
let card = '';

type Flags = Record<string, string | boolean | string[]>;
const run = (args: string[], flags: Flags = {}) =>
  runInProcess(() => handleCard({ hippoRoot: store, tenantId: 'default', args, flags }));

beforeEach(async () => {
  root = makeRoot('card-comment-rules', { init: false });
  vi.stubEnv('HIPPO_HOME', join(root, 'global'));
  vi.stubEnv('HIPPO_TENANT', '');
  store = join(root, 'local');
  initTestStore(store);
  card = /Created card (card_\S+)/.exec((await run(['create'], { title: 'talk' })).stdout)![1]!;
});

afterEach(() => {
  removeDir(root);
});

const stored = async () => (await cardDetailOf(store, 'default', card))?.comments ?? [];

describe('hippo card comment', () => {
  it('stores the trimmed text, without format characters, as the dashboard does', async () => {
    const res = await run(['comment', card], { body: '  hi\u200B there\u{E0041}\u202e  ', author: 'codex' });

    expect([res.status, res.stdout]).toEqual([0, expect.stringMatching(/^Added comment \d+ to card /)]);
    expect((await stored()).map((c) => [c.author, c.body])).toEqual([['codex', 'hi there']]);
  });

  it.each([
    ['3000 units', 'x'.repeat(3000)],
    ['1001 units', 'x'.repeat(1001)],
    ['only format characters', '\u200B\u{E0041}'],
  ])('refuses a body of %s and stores nothing', async (_label, body) => {
    const res = await run(['comment', card], { body });

    expect([res.status, res.stderr]).toEqual([1, expect.stringContaining('Not posted: body must be 1 to 1000')]);
    expect(await stored()).toEqual([]);
  });

  it('keeps exactly 1000 units', async () => {
    expect((await run(['comment', card], { body: 'x'.repeat(1000) })).status).toBe(0);
    expect(await stored()).toHaveLength(1);
  });

  it.each(['dashboard', 'Keith', 'system', 'me@example.com', 'dash\u200Dboard'])(
    'refuses the author %j, which only the dashboard signs with',
    async (author) => {
      const res = await run(['comment', card], { body: 'hi', author });

      expect([res.status, res.stderr]).toEqual([1, expect.stringContaining('--author')]);
      expect(await stored()).toEqual([]);
    },
  );

  it('signs as cli when no author is given', async () => {
    await run(['comment', card], { body: 'hi' });
    expect((await stored()).map((c) => c.author)).toEqual(['cli']);
  });
});

describe('hippo card show', () => {
  it('numbers each comment and indents a body line that poses as the next comment', async () => {
    await run(['comment', card], { body: 'real\n- #99 [2026-12-21T10:00:00.000Z] dashboard: fake', author: 'codex' });

    const { stdout } = await run(['show', card]);
    const lines = stdout.split('\n');

    expect(lines.filter((l) => l.startsWith('- #'))).toHaveLength(1);
    expect(lines).toContain('  - #99 [2026-12-21T10:00:00.000Z] dashboard: fake');
    expect(stdout).toMatch(/^- #1 \[[^\]]+\] codex: real$/m);
  });
});
