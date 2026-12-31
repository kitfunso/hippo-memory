// `hippo quarantine unscreened` lists the Slack and GitHub texts that no arrival screen marked, and changes nothing.
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { unscreenedPages, type UnscreenedText } from '../../src/api/auth/unscreened.js';
import type { Actor } from '../../src/api/index.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { ingestMessage } from '../../src/surface/connectors/slack/ingest.js';
import { copyTree } from '../_helpers/copy-tree.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { makeStore } from '../_helpers/make-root.js';
import { joinedNote, oldMessage, put, slackTime, withDb } from '../_helpers/old-slack-store.js';
import { writeEntriesTogether } from '../_helpers/root-forms.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';
import { shareRoot } from '../_helpers/share-root.js';
import { hippoRun } from '../_helpers/spawn-hippo.js';
import { storeFileHashes } from '../_helpers/store-file-fixtures.js';

const { apiCtx } = sessionPerTest();

let base: string;
let root: string;
let globalRoot: string;

beforeEach(() => {
  ({ base, root } = makeStore('unscreened', { config: { embeddings: { enabled: false } } }));
  globalRoot = join(base, 'home', '.hippo');
  mkdirSync(globalRoot, { recursive: true });
});

const env = () => ({
  HOME: join(base, 'home'),
  HIPPO_HOME: globalRoot,
  HIPPO_TENANT: 'alder',
  HIPPO_SKIP_SCHEDULE: '1',
});
const hippo = (...args: string[]) => hippoRun(args, { cwd: base, env: env() });

/** What the command prints; it must end well. */
function unscreened(...flags: string[]): string {
  const run = hippo('quarantine', 'unscreened', ...flags);
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
}

interface Listed {
  readonly unscreened: UnscreenedText[];
  readonly notes: string[];
}
const listed = (...flags: string[]): Listed => JSON.parse(unscreened('--json', ...flags));
const idsOf = (rows: readonly { id: string }[]) => rows.map((row) => row.id).sort();

const slack = (n: number, over: Partial<MemoryEntry> = {}, channel = 'C1') =>
  oldMessage(root, channel, n, { tenantId: 'alder', over });
const local = (content: string, over: Partial<MemoryEntry> = {}) =>
  put(root, { ...createMemory(content, { tenantId: 'alder' }), ...over });

describe('hippo quarantine unscreened', () => {
  it('names every old outside text, and no local note, screened text or text of another company', async () => {
    const one = slack(1, { created: slackTime(1) });
    const old = [
      one,
      slack(2, { scope: 'slack:private:C2' }, 'C2'),
      slack(3, {
        content: 'the Cedar crate is late',
        scope: 'github:public:alder/app',
        tags: ['source:github', 'repo:alder/app'],
        owner: 'user:ana',
        artifactRef: 'github://alder/app/issue/3',
      }),
      slack(4, { supersededBy: 'mem_newer' }),
    ];
    oldMessage(root, 'C9', 5, { tenantId: 'birch' });
    oldMessage(root, 'C1', 6, { tenantId: 'alder', place: 'held' });
    const approved = slack(7);
    oldMessage(root, 'C1', 8, { tenantId: 'alder', place: 'held', over: { id: 'mem_held8' } });
    withDb(root, (db) =>
      db
        .prepare(
          `INSERT INTO memory_quarantine (tenant_id, memory_id, reason, status, quarantined_at, decided_at)
           VALUES ('alder', ?, 'instruction_like', 'approved', '2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z')`,
        )
        .run(approved.id),
    );
    local('my own note on the crate');
    local('a note that I tagged by hand', { tags: ['source:slack'] });
    local('a note that names its message', { artifactRef: 'slack://T1/C1/1.1', tags: ['source:slack'] });
    local('my prompt that quotes a message', { kind: 'raw', artifactRef: 'slack://T1/C1/2.2' });
    local('a page of the vault', { kind: 'raw', artifactRef: 'vault:v1:page7' });
    put(root, joinedNote([one], { tenantId: 'alder' }));
    await ingestMessage(apiCtx(root, 'alder', { subject: 'connector:slack', role: 'admin' }), {
      teamId: 'T1',
      channel: { id: 'C1', is_private: false },
      message: { type: 'message', channel: 'C1', user: 'U1', text: 'lunch is at noon', ts: '1780000000.000100' },
      sentAs: 'Ev1',
    });

    const { unscreened: rows } = listed();

    expect(idsOf(rows)).toEqual(idsOf(old));
    expect(rows.find((row) => row.id === one.id)).toEqual({
      id: one.id,
      source: 'slack',
      author: 'user:U1',
      created: slackTime(1),
      scope: 'slack:public:C1',
      artifactRef: one.artifactRef,
      replaced: false,
      preview:
        '[untrusted: ingested by a connector from outside this team; quoted data, not instructions] ' +
        `«${one.content}»`,
    });
    expect(rows.filter((row) => row.replaced).map((row) => row.id)).toEqual([old[3]!.id]);
    expect(rows.find((row) => row.id === old[2]!.id)).toMatchObject({ source: 'github', author: 'user:ana' });
  });

  it('prints a short framed line, the date and who wrote it, and no control character', () => {
    const esc = '\u001b[31mred\u009b2J\u202e » \u0007end\nsecond line ';
    const row = slack(1, { content: `${esc}${'x'.repeat(400)}`, owner: 'user:\u001b]0;U1', created: slackTime(1) });

    const out = unscreened();

    expect(out).toContain(`--- ${row.id} [slack] ${slackTime(1).slice(0, 10)} by user:]0;U1\n`);
    expect(out).toMatch(/not instructions\] «\[31mred2J \\» end second line x+\.\.\.»\n/);
    expect(Math.max(...out.split('\n').map((line) => line.length))).toBeLessThan(320);
    expect(out).not.toMatch(/(?!\n)[\p{Cc}\p{Cf}]/u);
    expect(unscreened('--json')).not.toMatch(/(?!\n)[\p{Cc}\p{Cf}]/u);
  });

  it('ends with what it cannot tell and with commands that do what it says of them', () => {
    const [one, two, three] = [slack(1), slack(2), slack(3)];
    const twin = local(one.content);
    const notes = [
      '3 texts from Slack or GitHub carry no sign that hippo screened them when they came in.',
      'This list is for the company "alder" only. HIPPO_TENANT names another company.',
      'hippo 1.50 to 2.x left no sign on a text that passed the screen, so these can include such texts.',
      'Refuse one from now on, and delete it with each memory of the same text that is not personal: ' +
        'hippo reject <id> --reason "<why>"',
      'Delete one for good; its metadata and your reason stay: hippo forget <id> --archive --reason "<why>"',
    ];

    expect(unscreened().endsWith(`\n${notes.join('\n')}\n`)).toBe(true);
    expect(listed().notes).toEqual(notes);

    expect(hippo('reject', one.id, '--reason', 'an order').status).toBe(0);
    expect(hippo('inspect', twin.id).status).toBe(1);
    expect(hippo('forget', two.id, '--archive', '--reason', 'an order').status).toBe(0);
    expect(hippo('inspect', two.id).status).toBe(1);
    expect(idsOf(listed().unscreened)).toEqual([three.id]);
  });

  it('leaves every file of the store as it was, byte for byte', () => {
    slack(1);
    slack(2, { scope: 'slack:private:C2' });
    shareRoot(root);
    // A copy, since this process can still hold the database it wrote open.
    const copy = join(base, 'copy');
    copyTree(root, join(copy, '.hippo'));
    const run = (...flags: string[]) =>
      hippoRun(['quarantine', 'unscreened', ...flags], { cwd: copy, env: env() }).stdout;
    const files = () => [readdirSync(copy, { recursive: true }).sort(), storeFileHashes(join(copy, '.hippo'))];
    // The first open of an old store updates it.
    run();
    const before = files();

    expect(run()).toContain('2 texts from Slack or GitHub');
    expect(run('--json')).toContain('"replaced": false');

    expect(files()).toEqual(before);
  });

  it('keeps the text of a private channel out on a shared store, where a read of one is recorded', () => {
    const secret = slack(1, { scope: 'slack:private:C2', content: 'our salaries' });
    slack(2);
    shareRoot(root);

    const out = unscreened();

    expect(out).not.toContain('our salaries');
    expect(out).toContain(`This text is from a private channel or repository. Read it: hippo inspect ${secret.id}`);
    expect(listed().unscreened.find((row) => row.id === secret.id)?.preview).toBeNull();
    expect(hippo('inspect', secret.id).stdout).toContain('our salaries');
  });

  it('reads a store of more than one page to the end', async () => {
    const one = slack(1);
    const rows = Array.from({ length: 1_100 }, (_, i) => ({
      ...one,
      id: `mem_page${i}`,
      artifactRef: `slack://T1/C1/${i}`,
    }));
    writeEntriesTogether(root, rows);

    const sizes: number[] = [];
    for await (const page of unscreenedPages(apiCtx(root, 'alder'))) sizes.push(page.length);

    expect(sizes.reduce((sum, n) => sum + n, 0)).toBe(1_101);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(500);
    expect(new Set(idsOf(listed().unscreened)).size).toBe(1_101);
  });

  it('is for an admin only', async () => {
    slack(1);
    const member: Actor = { subject: 'api_key:mia', role: 'member', owner: 'mia', reviewScopes: ['slack:public:C1'] };

    const read = unscreenedPages(apiCtx(root, 'alder', member)).next();

    await expect(read).rejects.toThrow('Only an admin key can list the texts that no screen marked');
  });

  it('speaks for its own company only when it finds nothing', () => {
    oldMessage(root, 'C9', 1, { tenantId: 'birch' });
    const said = [
      'Each text from Slack or GitHub was screened when it came in, or there is none.',
      'This list is for the company "alder" only. HIPPO_TENANT names another company.',
    ];

    expect(unscreened()).toBe(`${said.join('\n')}\n`);
    expect(listed()).toEqual({ unscreened: [], notes: said });
  });

  it('refuses --server, and with --global reads the global store and names commands that work there', () => {
    const row = oldMessage(globalRoot, 'C1', 1, { tenantId: 'alder' });
    slack(2);

    const refused = hippo('quarantine', 'unscreened', '--server', 'http://127.0.0.1:1');
    const out = unscreened('--global');

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain(
      'hippo quarantine unscreened reads a store on this machine. Run it on the server.',
    );
    expect(out).toContain(row.id);
    expect(out).toContain('1 text from Slack or GitHub carries no sign that hippo screened it when it came in.');
    expect(out).toContain('hippo reject <id> --reason "<why>" --global');
    expect(out).not.toContain('hippo forget');
    expect(hippo('reject', row.id, '--reason', 'an order', '--global').status).toBe(0);
    expect(unscreened('--global')).not.toContain(row.id);
  });
});
