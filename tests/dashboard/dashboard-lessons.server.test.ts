import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeHippoDb, openHippoDb } from '../../src/db/index.js';
import { PRODUCTION_STRENGTH } from '../../src/base/memory/strength.js';
import { failureHash } from '../../src/base/records/failure-repeats.js';
import { DAY_MS } from '../../src/base/util/time.js';
import type { JsonValue } from '../../src/base/util/json.js';
import { buildLessons } from '../../src/api/dashboard/lessons.js';
import type { LessonQuery } from '../../src/base/ports/store/dashboard-reads.js';
import type { LessonOrigin, LessonRow, LessonsPage } from '../../src/api/dashboard/types.js';
import { evalNow } from '../../src/infra/eval-switches.js';
import { useDashboardFunctions } from '../../src/store/sqlite/reports/dashboard-functions.js';
import { useLessonFunctions } from '../../src/store/sqlite/reports/dashboard-lessons.js';
import { captureToolFailure } from '../../src/surface/capture/capture-error.js';
import { lessonFromFailure } from '../../src/surface/capture/failure-reading.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { failureTarget } from '../_helpers/failure-target.js';
import { recordStatementsAsync } from '../_helpers/count-statements.js';
import { writeEntriesTogether } from '../_helpers/root-forms.js';
import { sqliteStore } from '../_helpers/test-session.js';
import {
  dashboardOf,
  get,
  makeStore,
  parse,
  postJson,
  seed,
  startDashboard,
  type RunningDashboard,
  type TmpStore,
} from '../_helpers/dashboard-fixture.js';

const ALL: LessonOrigin[] = ['rule', 'mistake', 'written', 'teammate', 'auto'];
const ALL_QUERY = `origins=${ALL.join(',')}&limit=500`;

const ago = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString();

interface Lessons {
  readonly root: () => string;
  readonly port: () => number;
  readonly read: (query?: string) => Promise<LessonsPage>;
}

function lessonsDashboard(): Lessons {
  let store: TmpStore;
  let dash: RunningDashboard;
  beforeAll(async () => {
    store = makeStore('hippo-dash-lessons');
    dash = await startDashboard(store.hippoRoot, () => Date.now());
  });
  afterAll(async () => {
    await dash.close();
    store.cleanup();
  });
  return {
    root: () => store.hippoRoot,
    port: () => dash.port,
    read: async (query = '') => {
      const reply = await get(dash.port, `/api/lessons?fresh=1${query === '' ? '' : `&${query}`}`);
      expect(reply.status).toBe(200);
      return parse<LessonsPage>(reply);
    },
  };
}

const idsOf = (page: LessonsPage): string[] => page.rows.map((r) => r.id).sort();

function byId(page: LessonsPage): Record<string, LessonRow> {
  return Object.fromEntries(page.rows.map((row) => [row.id, row]));
}

const failed = (session: string, what: string): JsonValue => ({
  session_id: session,
  tool_name: 'Bash',
  error: `Exit code 1\nError: ${what}`,
});

const textOf = (what: string): string => lessonFromFailure(failed('A', what)).text!;

const contentOf = (page: LessonsPage, what: string): LessonRow | undefined =>
  page.rows.find((row) => row.content === textOf(what));

function restamp(root: string, id: string, created: string): void {
  const db = openHippoDb(root);
  try {
    db.prepare('UPDATE memories SET created = ? WHERE id = ?').run(created, id);
  } finally {
    closeHippoDb(db);
  }
}

describe('the window', () => {
  const dash = lessonsDashboard();

  beforeAll(() => {
    const root = dash.root();
    seed(root, 'three days old', { id: 'mem_w_in', created: ago(3) });
    seed(root, 'ten days old', { id: 'mem_w_10', created: ago(10) });
    seed(root, 'a raw receipt', { id: 'mem_w_raw', created: ago(1), kind: 'raw' });
    seed(root, 'replaced', { id: 'mem_w_gone', created: ago(1), kind: 'superseded', supersededBy: 'mem_w_in' });
    seed(root, 'odd stamp, inside', { id: 'mem_w_odd', created: ago(2) });
    seed(root, 'odd stamp, outside', { id: 'mem_w_odd_old', created: ago(20) });
    const spaced = (days: number): string =>
      ago(days)
        .replace('T', ' ')
        .replace(/\.\d+Z$/, '');
    restamp(root, 'mem_w_odd', spaced(2));
    restamp(root, 'mem_w_odd_old', spaced(20));
  });

  it('lists the last 7 days by default, with a row of another form of stamp inside it', async () => {
    const page = await dash.read();

    expect(idsOf(page)).toEqual(['mem_w_in', 'mem_w_odd']);
    expect(page).toMatchObject({ days: 7, limit: 50, total: 2 });
    expect(page.rows[0].created).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });

  it('lists the last 30 days at days=30, and never a raw or superseded row', async () => {
    const page = await dash.read('days=30');

    expect(idsOf(page)).toEqual(['mem_w_10', 'mem_w_in', 'mem_w_odd', 'mem_w_odd_old']);
    expect(page.days).toBe(30);
  });
});

describe('the origin of a row', () => {
  const dash = lessonsDashboard();
  const SEEDED: ReadonlyArray<readonly [LessonOrigin, string, string[]]> = [
    ['teammate', 'shared:team', []],
    ['teammate', 'shared:x', ['from-user']],
    ['rule', 'capture', ['from-user']],
    ['auto', 'capture', ['captured-note']],
    ['auto', 'consolidation', ['from-user']],
    ['mistake', 'tool-failure', []],
    ['written', 'cli', []],
    ['written', 'cli-global', []],
    ['written', 'decision', []],
    ['written', 'agent-memory:notes', []],
    ['written', 'claude-memory:notes', []],
    ['auto', 'compaction:abc', []],
    ['auto', 'session-digest', []],
    ['auto', 'autolearn', []],
    ['auto', 'git-learn', []],
    ['auto', 'auto-promote', []],
    ['auto', 'a-source-nobody-knows', []],
    ['written', 'promoted:my-project', []],
  ];

  beforeAll(() => {
    SEEDED.forEach(([, source, tags], i) => {
      seed(dash.root(), `row ${i} from ${source}`, { id: `mem_o_${i}`, source, tags, created: ago(1 + i / 100) });
    });
  });

  it('puts each source and tag under one origin, and the tally counts them all', async () => {
    const page = await dash.read(ALL_QUERY);
    const rows = byId(page);

    SEEDED.forEach(([origin], i) => expect([i, rows[`mem_o_${i}`].origin]).toEqual([i, origin]));
    expect(page.counts).toEqual({ rule: 1, mistake: 1, written: 6, teammate: 2, auto: 8 });
    expect(page.total).toBe(SEEDED.length);
  });

  it('hides auto rows by default but still counts them, and shows only them at origins=auto', async () => {
    const fewer = await dash.read();
    const autos = await dash.read('origins=auto');

    expect(fewer.origins).toEqual(['rule', 'mistake', 'written', 'teammate']);
    expect(fewer.rows.every((row) => row.origin !== 'auto')).toBe(true);
    expect(fewer.counts.auto).toBe(8);
    expect(fewer.total).toBe(10);
    expect(autos.origins).toEqual(['auto']);
    expect(autos.rows.map((row) => row.origin)).toEqual(Array(8).fill('auto'));
    expect(autos.total).toBe(8);
  });

  it('names the source of an auto row in words, and of no other row', async () => {
    const rows = byId(await dash.read(ALL_QUERY));

    expect(rows.mem_o_3.sourceWords).toBe('captured from a session');
    expect(rows.mem_o_4.sourceWords).toBe('merge of related memories');
    expect(rows.mem_o_11.sourceWords).toBe('session summary');
    expect(rows.mem_o_12.sourceWords).toBe('session digest');
    expect(rows.mem_o_13.sourceWords).toBe('learned from git history');
    expect(rows.mem_o_14.sourceWords).toBe('learned from git history');
    expect(rows.mem_o_15.sourceWords).toBe('promoted automatically');
    expect(rows.mem_o_16.sourceWords).toBe('a-source-nobody-knows');
    expect(rows.mem_o_0.sourceWords).toBeNull();
    expect(rows.mem_o_2.sourceWords).toBeNull();
    expect(rows.mem_o_17.sourceWords).toBeNull();
  });

  it('names the project of each row, and a mistake with no failure record has no came-back count', async () => {
    seed(dash.root(), 'a global lesson', { id: 'mem_o_global', originProject: '', created: ago(1) });
    seed(dash.root(), 'a lesson with no project', { id: 'mem_o_none', originProject: null, created: ago(1) });
    const rows = byId(await dash.read(ALL_QUERY));

    expect([rows.mem_o_6.projectKey, rows.mem_o_6.projectName]).toEqual(['p:alpha', 'alpha']);
    expect(rows.mem_o_global.projectKey).toBe('global');
    expect(rows.mem_o_none.projectKey).toBe('unassigned');
    expect(rows.mem_o_5.cameBack).toBeNull();
  });
});

describe('a failed command that came back', () => {
  const dash = lessonsDashboard();
  const EXPRESS = 'Cannot find module express';
  const LODASH = 'Cannot find module lodash';
  const EARLY = 'Cannot find module early';

  beforeAll(async () => {
    const capture = (session: string, what: string): Promise<string> =>
      captureToolFailure(failureTarget(dash.root()), failed(session, what));
    const outcomes = [
      await capture('A', EXPRESS),
      await capture('B', EXPRESS),
      await capture('B', EXPRESS),
      await capture('C', EXPRESS),
      await capture('A', EXPRESS),
      await capture('A', LODASH),
    ];
    expect(outcomes).toEqual(['stored', 'duplicate', 'duplicate', 'duplicate', 'duplicate', 'stored']);
    const { failureLog } = sqliteStore(dash.root());
    const base = { tenantId: 'default', tool: 'Bash' };
    const routine = { ...base, outcome: 'skipped-routine' as const, sigHash: failureHash(textOf(EXPRESS)) };
    await failureLog.record({ ...routine, sessionId: 'D' });
    seed(dash.root(), 'no failure was logged for this one', {
      id: 'mem_c_unlogged',
      source: 'tool-failure',
      created: ago(1),
    });
    seed(dash.root(), textOf(EARLY), { id: 'mem_c_early', source: 'tool-failure', created: ago(1) });
    const rated = { ...base, outcome: 'stored' as const, sigHash: failureHash(textOf(EARLY)) };
    await failureLog.record({ ...rated, sessionId: 'Q', now: ago(3) });
    await failureLog.record({ ...rated, sessionId: 'R', now: ago(2) });
    await failureLog.record({ ...rated, sessionId: 'S', now: ago(0.5) });
  });

  it('counts the rated failures of other sessions, once per time and once per session', async () => {
    const page = await dash.read('origins=mistake');

    expect(contentOf(page, EXPRESS)?.cameBack).toEqual({ times: 3, sessions: 2 });
  });

  it('counts a signature the log holds but nobody repeated as came back 0 times', async () => {
    const page = await dash.read('origins=mistake');

    expect(contentOf(page, LODASH)?.cameBack).toEqual({ times: 0, sessions: 0 });
  });

  it('shows no count for a mistake the log never saw', async () => {
    expect(byId(await dash.read('origins=mistake')).mem_c_unlogged.cameBack).toBeNull();
  });

  it('leaves out a failure logged before the lesson was created', async () => {
    expect(byId(await dash.read('origins=mistake')).mem_c_early.cameBack).toEqual({ times: 1, sessions: 1 });
  });

  it('sums the mistakes, the ones with a failure record and the ones that came back', async () => {
    const page = await dash.read('origins=mistake');

    expect(page.mistakes).toEqual({ total: 4, linked: 3, cameBack: 2 });
    expect(page.counts.mistake).toBe(4);
  });

  it('sorts a mistake that came back first among mistakes', async () => {
    const page = await dash.read('origins=mistake');

    expect(page.rows.map((row) => row.cameBack?.times ?? -1)).toEqual([3, 1, 0, -1]);
  });

  it('runs both joins on an automatic index, and never scans the rated rows', async () => {
    const { reads, clock } = dashboardOf(dash.root(), () => Date.now());
    const query: LessonQuery = { days: 30, origins: ALL, limit: 500 };
    const log = await recordStatementsAsync(async () => buildLessons(reads, await clock.at('default'), query));
    await reads.close();
    const read = log.reads.find(({ sql }) => sql.includes('WITH rated AS MATERIALIZED'))!;
    const db = openHippoDb(dash.root());
    try {
      useDashboardFunctions(db, { strength: PRODUCTION_STRENGTH, clock: evalNow });
      useLessonFunctions(db);
      // SAFETY: EXPLAIN QUERY PLAN rows carry a TEXT `detail` column.
      const rows = db.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).all(...read.params) as Array<{ detail: string }>;
      const plan = rows.map((row) => row.detail);

      expect(plan).toContainEqual(expect.stringContaining('SEARCH f USING AUTOMATIC COVERING INDEX (sig_hash=?)'));
      expect(plan).toContainEqual(expect.stringContaining('SEARCH r USING AUTOMATIC COVERING INDEX (sig_hash=?)'));
      expect(plan.filter((line) => /^SCAN r( |$)/.test(line))).toEqual([]);
    } finally {
      closeHippoDb(db);
    }
  });
});

describe('a lesson forgotten and learned again', () => {
  const dash = lessonsDashboard();

  it('counts the second session that hits it once, on the new lesson', async () => {
    const target = failureTarget(dash.root());
    expect(await captureToolFailure(target, failed('A', 'Cannot find module react'))).toBe('stored');
    const first = (await dash.read('origins=mistake')).rows;
    expect(first.map((row) => row.cameBack)).toEqual([{ times: 0, sessions: 0 }]);

    expect((await postJson(dash.port(), `/api/memory/${first[0].id}/forget`)).status).toBe(200);
    expect(await captureToolFailure(target, failed('B', 'Cannot find module react'))).toBe('stored');
    const second = (await dash.read('origins=mistake')).rows;

    expect(second).toHaveLength(1);
    expect(second[0].id).not.toBe(first[0].id);
    expect(second[0].cameBack).toEqual({ times: 1, sessions: 1 });
  });
});

describe('order and limit', () => {
  const dash = lessonsDashboard();
  const ROWS = 120;
  const seeded = Array.from({ length: ROWS }, (_, i) => ({
    ...createMemory(`written row ${i}`, { tags: [] }),
    id: `mem_l_${String(i).padStart(3, '0')}`,
    originProject: 'alpha',
    retrievalCount: i % 4,
    created: ago(1 + (i % 7) / 10),
  }));

  beforeAll(() => writeEntriesTogether(dash.root(), seeded));

  const expectedOrder = (): string[] => {
    const newestFirst = (a: string, b: string): number => (a < b ? 1 : a > b ? -1 : 0);
    return [...seeded]
      .sort(
        (a, b) => b.retrievalCount - a.retrievalCount || newestFirst(a.created, b.created) || (a.id < b.id ? -1 : 1),
      )
      .map((row) => row.id);
  };

  it('orders by recalls, then newest, then id, and one read of 100 holds the rows two reads of 50 would', async () => {
    const page = await dash.read('limit=100');
    const fifty = await dash.read('limit=50');

    expect(page.rows.map((row) => row.id)).toEqual(expectedOrder().slice(0, 100));
    expect(fifty.rows.map((row) => row.id)).toEqual(page.rows.slice(0, 50).map((row) => row.id));
    expect(page).toMatchObject({ total: ROWS, limit: 100 });
    expect(fifty.limit).toBe(50);
  });
});

describe('another tenant', () => {
  const dash = lessonsDashboard();

  it('lists none of the first tenant lessons, counts none of its failures and sees a tenant with no rows as empty', async () => {
    const root = dash.root();
    expect(await captureToolFailure(failureTarget(root), failed('A', 'Cannot find module vue'))).toBe('stored');
    seed(root, 'a default tenant note', { id: 'mem_t_default', created: ago(1) });
    for (const session of ['X', 'Y', 'Z']) {
      await captureToolFailure(failureTarget(root, 'other'), failed(session, 'Cannot find module vue'));
    }
    seed(root, 'an other tenant note', { id: 'mem_t_other', tenantId: 'other', created: ago(1) });

    const { reads, clock } = dashboardOf(root, () => Date.now());
    const query: LessonQuery = { days: 7, origins: ALL, limit: 50 };
    try {
      const mine = await buildLessons(reads, await clock.at('default'), query);
      const theirs = await buildLessons(reads, await clock.at('other'), query);

      expect(idsOf(mine)).toContain('mem_t_default');
      expect(idsOf(mine)).not.toContain('mem_t_other');
      expect(contentOf(mine, 'Cannot find module vue')?.cameBack).toEqual({ times: 0, sessions: 0 });
      expect(idsOf(theirs)).toContain('mem_t_other');
      expect(idsOf(theirs)).not.toContain('mem_t_default');
      expect(contentOf(theirs, 'Cannot find module vue')?.cameBack).toEqual({ times: 2, sessions: 2 });
      expect(mine.counts.written + theirs.counts.written).toBe(2);
      expect(mine.storeEmpty).toBe(false);
      expect((await buildLessons(reads, await clock.at('third'), query)).storeEmpty).toBe(true);
    } finally {
      await reads.close();
    }
  });
});

describe('the query', () => {
  const dash = lessonsDashboard();

  it.each(['days=8', 'days=07', 'origins=foo', 'origins=', 'origins=rule,foo', 'limit=0', 'limit=501', 'limit=x'])(
    'answers 400 to %s',
    async (query) => {
      const reply = await get(dash.port(), `/api/lessons?${query}`);

      expect(reply.status).toBe(400);
      expect(parse<{ error: string }>(reply).error).toMatch(/^(days|origins|limit) must be /);
    },
  );

  it.each(['days=30', 'origins=rule', 'origins=auto,rule', 'limit=1', 'limit=500', 'fresh=1'])(
    'answers 200 to %s',
    async (query) => {
      expect((await get(dash.port(), `/api/lessons?${query}`)).status).toBe(200);
    },
  );

  it('lists the origins asked for in the order the view shows them, once each', async () => {
    expect((await dash.read('origins=auto,rule,auto')).origins).toEqual(['rule', 'auto']);
  });

  it('answers 401 with no session', async () => {
    expect((await fetch(`http://127.0.0.1:${dash.port()}/api/lessons`)).status).toBe(401);
  });
});

describe('a store with nothing in it', () => {
  const dash = lessonsDashboard();
  const COUNTS = { rule: 0, mistake: 0, written: 0, teammate: 0, auto: 0 };
  const MISTAKES = { total: 0, linked: 0, cameBack: 0 };

  it('answers an empty page', async () => {
    expect(await dash.read()).toMatchObject({
      storeEmpty: true,
      days: 7,
      origins: ['rule', 'mistake', 'written', 'teammate'],
      counts: COUNTS,
      mistakes: MISTAKES,
      rows: [],
      total: 0,
      limit: 50,
    });
  });

  it('answers an empty page from a folder with no hippo.db, and creates none', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'hippo-dash-lessons-none-'));
    const { reads, clock } = dashboardOf(bare, () => Date.now());
    try {
      const query: LessonQuery = { days: 7, origins: ['rule'], limit: 50 };
      const page = await buildLessons(reads, await clock.at('default'), query);

      expect(page).toMatchObject({ storeEmpty: true, counts: COUNTS, mistakes: MISTAKES, rows: [], total: 0 });
      expect(existsSync(join(bare, 'hippo.db'))).toBe(false);
    } finally {
      await reads.close();
      rmSync(bare, { recursive: true, force: true });
    }
  });
});
