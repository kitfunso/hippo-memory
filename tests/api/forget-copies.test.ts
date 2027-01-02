// A forget takes hippo's own copies of the note from the chat, and names each other row that still holds its words.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { chatCopiesOf, forget, promote, rawArchive, removalTarget } from '../../src/api/index.js';
import { COMPACTION_SOURCE_PREFIX, type MemoryEntry, USER_MESSAGE_TAG } from '../../src/base/memory/entry.js';
import { SESSION_DIGEST_TAG } from '../../src/base/session/session-digest-row.js';
import { homeProjectNames } from '../../src/base/scope/project-identity.js';
import { quarantineScopeFor } from '../../src/base/scope/recall-scope.js';
import { removalLines } from '../../src/surface/render/also-removed.js';
import type { FullContext } from '../_helpers/api-ctx.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeRoot, makeStore } from '../_helpers/make-root.js';
import { loadEveryTenantEntries } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { onHandle } from '../_helpers/test-session.js';

const { apiCtx, writeEntry } = sessionPerTest();

const NOTE = 'Never deploy the Alder service on Friday';
const ANA = 'personal:private:ana';
type Fields = Partial<MemoryEntry>;

const CHAT: Fields = { source: 'capture', confidence: 'observed' };
const COMPACTED: Fields = { source: `${COMPACTION_SOURCE_PREFIX}s1`, confidence: 'observed' };
const TYPED: Fields = { source: USER_MESSAGE_TAG, tags: [USER_MESSAGE_TAG], kind: 'raw', confidence: 'observed' };
const DIGEST: Fields = { source: SESSION_DIGEST_TAG, tags: [SESSION_DIGEST_TAG], confidence: 'observed' };

let root: string;
let globalRoot: string;
let ctx: FullContext;

beforeEach(() => {
  globalRoot = makeRoot('copies-global');
  vi.stubEnv('HIPPO_HOME', globalRoot);
  root = makeRoot('copies');
  ctx = apiCtx(root);
});

function add(content: string, over: Fields = {}): string {
  const row = { ...createMemory(content), originProject: 'acme/birch', ...over };
  writeEntry(root, row);
  return row.id;
}

const left = () => loadEveryTenantEntries(root).map((row) => row.id);

/** What a forget of the note does, after the dry run said the same and changed nothing. */
async function forgetNote(id = add(NOTE), by = ctx) {
  const before = left();
  const { copies, alsoHolds } = await chatCopiesOf(by, await removalTarget(by, id, false));
  expect(left()).toEqual(before);
  const done = await forget(by, id);
  const gone = (done.alsoRemoved ?? []).filter((row) => row.kind === 'chat copy').map((row) => row.id);
  expect([copies.map((row) => row.id), alsoHolds]).toEqual([gone, done.alsoHolds ?? []]);
  return { gone, named: done.alsoHolds ?? [] };
}

describe('the copies that hippo saved from the chat', () => {
  async function saveMessages(...texts: string[]) {
    const rows = texts.map((text) => ({ ...createMemory(text), ...TYPED, originProject: 'acme/birch' }));
    return ctx.store.captures.write(rows, { lean: true, dedup: { tenantId: 'default' } });
  }

  it.each(
    [
      ['tmp/logs', '/tmp/logs'],
      ['tmp/logs', './tmp/logs'],
      ['tmp/logs', '~/tmp/logs'],
      ['./tmp/logs', '../tmp/logs'],
      ['env', '.env'],
      ['force', '--force'],
      ['x', '-x'],
    ].flatMap(([a, b]) => [
      [a, b],
      [b, a],
    ]),
  )('forgetting %s leaves the rule, message and later save for %s', async (first, second) => {
    const prefix = first.includes('/') ? 'Always write logs to ' : 'Always run the build with ';
    const note = prefix + first;
    const other = prefix + second;
    const id = add(note, CHAT);
    const typed = add(`Remember this: ${note}.`, TYPED);
    const keep = [add(other, CHAT), add(`Remember this: ${other}.`, TYPED)];
    const { gone } = await forgetNote(id);
    expect.soft([gone, left().sort()]).toEqual([[typed], keep.sort()]);
    expect(await saveMessages(`Note this: ${note}.`, `Note this: ${other}.`)).toEqual(['rejected', 'captured']);
  });

  it.each([`\`${NOTE}\``, `[${NOTE}]`, `- ${NOTE}`, `${NOTE}.`, `'${NOTE}'`])(
    'remove the typed message with punctuation: %s',
    async (text) => {
      const id = add(text, TYPED);
      expect((await forgetNote()).gone).toEqual([id]);
      expect(await saveMessages(text)).toEqual(['rejected']);
    },
  );

  it.each(['Use pnpm', 'pnpm'])('keeps a short labelled message out after forgetting %s', async (note) => {
    const text = `Remember this: ${note}.`;
    const id = add(text, TYPED);
    expect((await forgetNote(add(note, CHAT))).gone).toEqual([id]);
    expect(await saveMessages(text, `We can ${note} here.`)).toEqual(['rejected', 'captured']);
  });

  it.each([
    ['/home/alice/build/cache', '[home]/build/cache'],
    [String.raw`C:\Users\alice\tools\seed.ps1`, String.raw`[home]\tools\seed.ps1`],
  ])('removes both local and shared copies of %s', async (path, shared) => {
    const rule = (where: string) => `Always store the billing cache under ${where} before running integration tests.`;
    const copies = [add(rule(path), CHAT), add(rule(shared), TYPED)];
    expect.soft((await forgetNote(add(rule(path)))).gone.sort()).toEqual(copies.sort());
    expect(await saveMessages(rule(path), `Remember this: ${rule(shared)}`)).toEqual(['rejected', 'rejected']);
  });

  it('go with the note: the one of the end, of a chat summary and the typed message, pinned ones too', async () => {
    const copies = [
      add(`${NOTE}.`, { ...CHAT, pinned: true }),
      add(`rule: ${NOTE.toLowerCase()}`, COMPACTED),
      add(`Remember this: ${NOTE}!`, TYPED),
    ];
    const { gone, named } = await forgetNote();
    expect([gone.sort(), named, left()]).toEqual([copies.sort(), [], []]);
  });

  it('finds an earlier unscoped save when the note has an open name', async () => {
    const copy = add(NOTE, CHAT);
    const message = add(`${NOTE}. Ask first.`, TYPED);
    expect(await forgetNote(add(NOTE, { scope: 'backend' }))).toEqual({
      gone: [copy],
      named: [{ id: message, raw: true }],
    });
  });

  it.each([ANA, 'team:private:pay', 'unknown:legacy'])('keeps a delete in %s inside its scope', async (scope) => {
    const by = apiCtx(root, 'default', { subject: 'api_key:ana', role: 'admin', owner: 'ana' });
    const copy = add(NOTE, { ...CHAT, scope });
    const others = [add(NOTE, CHAT), add(`${NOTE}. Ask first.`, { ...TYPED, scope: 'team:private:other' })];
    expect(await forgetNote(add(NOTE, { scope }), by)).toEqual({ gone: [copy], named: [] });
    expect(left().sort()).toEqual(others.sort());
    const checks = [scope, null, 'team:private:other'].map((at) => ({
      row: { content: NOTE, scope: at, originProject: 'acme/birch' },
      projectNames: [],
    }));
    expect(await by.store.rejections.forgottenAmong?.('default', checks)).toEqual([true, false, false]);
  });

  it('go with an archived note, and take their own shared copy with them', async () => {
    const copy = { ...createMemory(NOTE), originProject: 'acme/birch', ...CHAT, strength: 1, retrievalCount: 9 };
    writeEntry(root, copy);
    await promote(ctx, add(`${NOTE}.`, CHAT));
    const shared = { ...copy, id: 'mem_5a5a5a5a5a5a', source: 'shared:birch', originProject: '' };
    writeEntry(globalRoot, shared);
    const done = await rawArchive(ctx, add(NOTE, { kind: 'raw' }), 'old');
    expect(done.alsoRemoved).toContainEqual({ id: shared.id, kind: 'copy' });
    expect(done.keptCopies).toHaveLength(1);
    expect(left()).toEqual([]);
  });

  it('are found under each name that the project of the store has', async () => {
    ({ root } = makeStore('copies-named'));
    const git = join(dirname(root), '.git');
    mkdirSync(git, { recursive: true });
    writeFileSync(join(git, 'config'), '[remote "origin"]\n\turl = https://github.com/acme/cedar.git\n');
    ctx = apiCtx(root);
    const names = homeProjectNames(await ctx.store.folderFiles.home());
    expect(names.length).toBeGreaterThan(1);
    const copies = names.map((originProject) => add(NOTE, { ...CHAT, originProject }));
    const other = add(NOTE, { ...CHAT, originProject: 'acme/birch' });
    const { gone } = await forgetNote(add(NOTE, { originProject: names.at(-1) }));
    expect([gone.sort(), left()]).toEqual([copies.sort(), [other]]);
  });

  it('of a note for all projects are those that name no project', async () => {
    const copies = [add(NOTE, { ...CHAT, originProject: '' }), add(NOTE, { ...CHAT, originProject: null })];
    const other = add(NOTE, CHAT);
    const { gone } = await forgetNote(add(NOTE, { originProject: '' }));
    expect([gone.sort(), left()]).toEqual([copies.sort(), [other]]);
  });

  it.each<[string, string | null, string, string | null, 'goes' | 'is named' | 'is left alone']>([
    ['a named note takes the same words with no name', 'acme/birch', NOTE, null, 'goes'],
    ['a named note names a longer row with no name', 'acme/birch', `${NOTE}. Ask first.`, null, 'is named'],
    ['a named note leaves the words of another repository', 'acme/birch', NOTE, 'acme/cedar', 'is left alone'],
    ['an unnamed note names the rule of a repository', null, NOTE, 'acme/birch', 'is named'],
  ])('on a shared store, %s', async (_name, noteProject, text, originProject, fate) => {
    writeFileSync(join(root, 'config.json'), JSON.stringify({ sharedStore: true }));
    ctx = apiCtx(root);
    const id = add(text, { ...CHAT, originProject });
    const { gone, named } = await forgetNote(add(NOTE, { originProject: noteProject }));
    expect(gone).toEqual(fate === 'goes' ? [id] : []);
    expect(named).toEqual(fate === 'is named' ? [{ id, raw: false }] : []);
    expect(left()).toEqual(fate === 'goes' ? [] : [id]);
  });

  it('are found with the email masked, as the chat saved them', async () => {
    const mail = (to: string) => `Always mail the Alder report to ${to}`;
    const copy = add(mail('[email]'), CHAT);
    const other = add(mail('cedar@alder.example'), CHAT);
    const { gone } = await forgetNote(add(mail('birch@alder.example')));
    expect([gone, left()]).toEqual([[copy], [other]]);
  });

  it('of a note with no words, only signs, are none', async () => {
    const other = add('\u{1f44d}\u{1f44d}', CHAT);
    expect(await forgetNote(add('\u{1f642}\u{1f642}'))).toEqual({ gone: [], named: [] });
    expect(left()).toEqual([other]);
  });

  it('leave no marks of their own', async () => {
    add(`Remember this: ${NOTE}`, TYPED);
    const count = () => onHandle(root, (db) => db.prepare('SELECT COUNT(*) AS n FROM forgotten_values').get());
    await forgetNote();
    expect(count()).toEqual({ n: 1 });
  });
});

describe('what stays', () => {
  it.each(['forget', 'archive'])('keeps a message saved during %s', async (action) => {
    const id = add(NOTE, action === 'archive' ? { kind: 'raw' } : {});
    const entries = ctx.store.entriesWhere.bind(ctx.store);
    let fresh = '';
    let now = Date.now();
    const by = { ...ctx, infra: { ...ctx.infra, clock: () => new Date(now) } };
    vi.spyOn(ctx.store, 'entriesWhere').mockImplementationOnce((filter, page) => {
      fresh = add(NOTE, { ...TYPED, created: new Date(++now).toISOString() });
      return entries(filter, page);
    });
    const done = action === 'archive' ? await rawArchive(by, id, 'old') : await forget(by, id);
    expect([left(), done.alsoHolds ?? []]).toEqual([[fresh], []]);
  });

  it.each<[string, string, Fields]>([
    ['a longer message', `${NOTE}, and tell Cedar first`, TYPED],
    ['a message with another label', `Cedar said: ${NOTE}`, TYPED],
    ['a typed question', `${NOTE}?`, TYPED],
    ['a full-width question', `${NOTE}？`, TYPED],
    ['an invalidated edit', NOTE, { ...CHAT, confidence: 'stale', tags: ['invalidated'] }],
    ['a rule with a label', `Backend: ${NOTE}`, CHAT],
    ['a session digest', `${NOTE}.`, DIGEST],
    ['a chat note that a person wrote anew', NOTE, { ...CHAT, confidence: 'verified' }],
  ])('%s, which the reply names with its command', async (_name, text, fields) => {
    const id = add(text, fields);
    const { gone, named } = await forgetNote();
    expect([gone, named, left()]).toEqual([[], [{ id, raw: fields.kind === 'raw' }], [id]]);
  });

  it('keeps a typed question even when the deleted note was a question', async () => {
    const id = add(`${NOTE}？`, TYPED);
    expect(await forgetNote(add(`${NOTE}?`))).toEqual({ gone: [], named: [{ id, raw: true }] });
  });

  it('a rule without the label of the note', async () => {
    const id = add('Always use tabs', { ...CHAT, pinned: true });
    const { gone, named } = await forgetNote(add('Backend: always use tabs.'));
    expect([gone, named, left()]).toEqual([[], [{ id, raw: false }], [id]]);
  });

  it('a message that goes on after the same first 40 words', async () => {
    const words = Array.from({ length: 45 }, (_, i) => `w${i}`).join(' ');
    const id = add(`${words} and more`, TYPED);
    const { gone, named } = await forgetNote(add(words));
    expect([gone, named]).toEqual([[], [{ id, raw: true }]]);
  });

  it.each<[string, string, Fields]>([
    ['a note that a person saved by hand', NOTE, {}],
    ['a copy of another project', NOTE, { ...CHAT, originProject: 'acme/cedar' }],
    ['a copy of another tenant', NOTE, { ...CHAT, tenantId: 'other' }],
    ["another person's copy", NOTE, { ...CHAT, scope: ANA }],
    ['a copy in a private channel', NOTE, { ...CHAT, scope: 'slack:private:C1' }],
    ['a rule with other words', 'Frontend: always deploy on Friday', CHAT],
    ['a message that says the opposite', `Do not say this: never ${NOTE}`, TYPED],
  ])('%s, and the reply does not name it', async (_name, text, fields) => {
    const id = add(text, fields);
    expect(await forgetNote()).toEqual({ gone: [], named: [] });
    expect(left()).toEqual([id]);
  });

  it.each([null, 'ben'])('names a readable copy by %s without exposing a held copy', async (owner) => {
    const id = add(NOTE, { ...CHAT, owner });
    const hidden = add(NOTE, { ...CHAT, scope: quarantineScopeFor(null) });
    const ana = apiCtx(root, 'default', { subject: 'api_key:ana', role: 'member', owner: 'ana' });
    const { gone, named } = await forgetNote(add(NOTE, { owner: 'ana' }), ana);
    expect([gone, named]).toEqual([[], [{ id, raw: false, readOnly: true }]]);
    expect(removalLines({ alsoHolds: named }, '')[0]).toContain('Your key cannot remove it.');
    expect(left().sort()).toEqual([id, hidden].sort());
  });

  it('warns when the chat search fails after the note is gone', async () => {
    const id = add(NOTE);
    vi.spyOn(ctx.store, 'entriesWhere').mockRejectedValueOnce(new Error('busy'));
    const report = await forget(ctx, id);
    expect(left()).toEqual([]);
    expect(removalLines(report, '')).toContainEqual(expect.stringContaining('Could not check the chat'));
  });

  it('every copy, when the delete of the note is refused', async () => {
    const copy = add(NOTE, CHAT);
    const note = add(NOTE, { kind: 'raw' });
    await expect(forget(ctx, note)).rejects.toThrow('raw is append-only');
    expect(left().sort()).toEqual([copy, note].sort());
  });

  it('every copy, when no person asked for the archive', async () => {
    const copy = add(NOTE, CHAT);
    await rawArchive(ctx, add(NOTE, { kind: 'raw' }), 'its file is gone', { unasked: true });
    expect(left()).toEqual([copy]);
  });

  it('a copy that cannot go, which the reply names', async () => {
    const id = add(NOTE, CHAT);
    const note = add(NOTE);
    const fail = `CREATE TRIGGER stay BEFORE DELETE ON memories WHEN OLD.id = '${id}' BEGIN SELECT RAISE(ABORT, 'no'); END`;
    onHandle(root, (db) => db.exec(fail));
    expect((await forget(ctx, note)).alsoHolds).toEqual([{ id, raw: false }]);
    expect(left()).toEqual([id]);
  });
});
