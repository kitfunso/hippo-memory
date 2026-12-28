// Some Node versions read a text only up to its first zero byte: a person's text with one is refused, a program's
// is stored with a sign in its place, and an older store's is mended, so no note is read back short.
import { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { remember, sleepWholeStore, supersede } from '../../src/api/index.js';
import { objectCreate } from '../../src/api/objects/objects.js';
import { rememberUntrusted } from '../../src/api/memories/remember.js';
import { captureError } from '../../src/domain/learn/autolearn.js';
import { getHippoDbPath } from '../../src/db/connect.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot } from '../_helpers/make-root.js';
import { arr, both, forAll, map, pick } from '../_helpers/property.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { apiCtx, readEntry, writeEntry } = sessionPerTest();

const NUL = '\0';
const words = (min: number) =>
  map(arr(pick(['port', 'eight', ' ', '\n', ':private:', 'é', '🦛', NUL, NUL]), min, 6), (parts) => parts.join(''));
const marked = (text: string): string => text.replaceAll(NUL, '\uFFFD');

it('a note a person saves is read back whole or refused by name, in its text, lead-in and scope', async () => {
  const root = makeRoot('zero-byte-person');
  const ctx = apiCtx(root);
  const old = await remember(ctx, { content: 'the port of the first draft' });
  let refused = 0;
  await forAll(3, 60, both(words(1), both(words(0), words(0))), async ([text, [lead, place]]) => {
    const note = { content: `note ${text} end`, leadIn: `lead ${lead} in`, scope: `team${place}x` };
    const bad = Object.values(note).some((field) => field.includes(NUL));
    if (bad) {
      refused++;
      await expect(remember(ctx, note)).rejects.toThrow(/^(memory content|lead-in|scope) holds a zero byte/);
    } else {
      const { id } = await remember(ctx, note);
      expect(readEntry(root, id)).toMatchObject({ content: note.content, scope: note.scope });
    }
    if (!text.includes(NUL)) return;
    await expect(supersede(ctx, old.id, note.content)).rejects.toThrow(/zero byte/);
    const decision = { decisionText: 'freeze the port', context: note.content };
    await expect(objectCreate(ctx, 'decision', decision)).rejects.toThrow(/^decision holds a zero byte/);
  });
  expect(refused).toBeGreaterThan(20);
});

it('a note a program saves keeps every word, with a sign where the zero byte was', async () => {
  const root = makeRoot('zero-byte-program');
  const ctx = apiCtx(root);
  const now = new Date('2026-12-01T00:00:00Z');
  await forAll(4, 60, both(words(1), both(words(0), words(0))), ([text, [lead, place]]) => {
    const row = createMemory(`note ${text} end`, { leadIn: `lead ${lead} in`, scope: `team${place}x` });
    writeEntry(root, row);
    const { content, leadIn, scope } = readEntry(root, row.id)!;
    expect([content, leadIn, scope]).toEqual([row.content, row.leadIn!, row.scope!].map(marked));
  });
  const failed = captureError({ command: 'cat x.bin', exitCode: 1, stderr: `Error: bad${NUL}block 7` }, undefined, now);
  const kept = await remember(ctx, { content: failed.content });
  expect(readEntry(root, kept.id)!.content).toContain('bad\uFFFDblock 7');
  const post = {
    content: `the live port${NUL} is 9090`,
    kind: 'raw',
    event: { connector: 'slack', eventId: 'e1' },
  } as const;
  const said = await rememberUntrusted(ctx, post);
  expect(readEntry(root, said.id)!.content).toBe('the live port\uFFFD is 9090');
});

it('sleep shows the whole of a note an older hippo stored with a zero byte, and hides its private scope', async () => {
  const root = makeRoot('zero-byte-old');
  const row = createMemory('the build log is here', { scope: 'team' });
  writeEntry(root, row);
  const old = new DatabaseSync(getHippoDbPath(root));
  onTestFinished(() => old.close());
  old
    .prepare('UPDATE memories SET content = ?, lead_in = ?, scope = ? WHERE id = ?')
    .run(`the build${NUL} log is here`, `which${NUL} log`, `team${NUL}:private:pay`, row.id);
  expect(readEntry(root, row.id)!.content).not.toContain('\uFFFD');

  await sleepWholeStore(apiCtx(root), { noShare: true });

  expect(readEntry(root, row.id)).toMatchObject({
    content: 'the build\uFFFD log is here',
    leadIn: 'which\uFFFD log',
    scope: 'team\uFFFD:private:pay',
  });
});
