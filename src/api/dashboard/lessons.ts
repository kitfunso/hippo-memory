import type { DashboardReads, LessonListed } from '../../base/ports/store/dashboard-reads.js';
import { projectIdentity } from './live.js';
import { toRow } from './queries.js';
import type { Stamp } from './snapshot-clock.js';
import type { LessonOrigin, LessonRow, LessonsPage } from './types.js';

export interface LessonsQuery {
  days: 7 | 30;
  origins: LessonOrigin[];
  limit: number;
}

const COMPACTION_SOURCE = 'compaction:';

const SOURCE_WORDS = new Map([
  ['consolidation', 'merge of related memories'],
  ['session-digest', 'session digest'],
  ['capture', 'captured from a session'],
  ['autolearn', 'learned from git history'],
  ['git-learn', 'learned from git history'],
  ['auto-promote', 'promoted automatically'],
]);

function sourceWords(row: LessonListed): string | null {
  if (row.origin !== 'auto' || row.source === null) return null;
  if (row.source.startsWith(COMPACTION_SOURCE)) return 'session summary';
  return SOURCE_WORDS.get(row.source) ?? row.source;
}

function lessonRow(row: LessonListed): LessonRow {
  const { key, name } = projectIdentity(row.originProject);
  const cameBack =
    row.origin === 'mistake' && row.linked ? { times: row.times, sessions: row.sessions } : null;
  return {
    ...toRow(row),
    origin: row.origin,
    sourceWords: sourceWords(row),
    projectKey: key,
    projectName: name,
    created: row.created,
    cameBack,
  };
}

/** One page of the window's lessons under the query's origins, with the tally of every origin
 * and the failed-command summary. */
export async function buildLessons(
  reads: Pick<DashboardReads, 'lessons'>,
  stamp: Stamp,
  query: LessonsQuery,
): Promise<LessonsPage> {
  const read = await reads.lessons(stamp.tenantId, query, stamp.nowMs);
  const counts = { rule: 0, mistake: 0, written: 0, teammate: 0, auto: 0 } satisfies Record<
    LessonOrigin,
    number
  >;
  for (const { origin, total } of read.tally) counts[origin] = total;
  const mistakes = read.tally.find((t) => t.origin === 'mistake');
  return {
    snapshotId: stamp.id,
    days: query.days,
    origins: query.origins,
    counts,
    mistakes: {
      total: mistakes?.total ?? 0,
      linked: mistakes?.linked ?? 0,
      cameBack: mistakes?.cameBack ?? 0,
    },
    rows: read.rows.map(lessonRow),
    total: query.origins.reduce((sum, origin) => sum + counts[origin], 0),
    limit: query.limit,
  };
}
