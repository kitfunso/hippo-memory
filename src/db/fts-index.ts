import type { WriteBudget } from '../base/util/write-budget.js';
import { withWriteScope } from './busy.js';
import { isFtsAvailable } from './meta.js';
import { DatabaseSync, type DatabaseSyncLike } from './sqlite.js';
import { tableExists } from './tables.js';

export const MEMORIES_FTS_DDL =
  'CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(id UNINDEXED, content, tags)';

// The part-word index reads its text from memories itself, so it keeps no second copy; triggers,
// not hippo's writers, keep it level, so an older binary's writes and a raw SQL edit land in it
// too.
const MEMORIES_TRIGRAM_DDL =
  `CREATE VIRTUAL TABLE IF NOT EXISTS memories_trigram USING fts5(content, tags_json, content='memories', ` +
  `tokenize='trigram')`;
const TRIGRAM_DELETE =
  `INSERT INTO memories_trigram(memories_trigram, rowid, content, tags_json) ` +
  `VALUES ('delete', old.rowid, old.content, old.tags_json);`;
const TRIGRAM_INSERT = `INSERT INTO memories_trigram(rowid, content, tags_json) \
VALUES (new.rowid, new.content, new.tags_json);`;
const MEMORIES_TRIGRAM_TRIGGER_DDL = [
  `CREATE TRIGGER IF NOT EXISTS memories_trigram_insert AFTER INSERT ON memories BEGIN ${TRIGRAM_INSERT} END`,
  `CREATE TRIGGER IF NOT EXISTS memories_trigram_delete AFTER DELETE ON memories BEGIN ${TRIGRAM_DELETE} END`,
  // Most updates rewrite every column with its own value; the WHEN keeps those from re-indexing the
  // text.
  `CREATE TRIGGER IF NOT EXISTS memories_trigram_update AFTER UPDATE OF content, tags_json ON memories ` +
    `WHEN old.content IS NOT new.content OR old.tags_json IS NOT new.tags_json BEGIN ${TRIGRAM_DELETE} ` +
    `${TRIGRAM_INSERT} END`,
] as const;

/** The tokens that memories_fts makes of each text. Its own tokenizer answers, in a table in memory,
 * as its rules for accents differ from one alphabet to the next. */
export function wordIndexTokens(texts: readonly string[]): string[][] {
  const tokens: string[][] = texts.map(() => []);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE VIRTUAL TABLE asked USING fts5(text)');
    db.exec(`CREATE VIRTUAL TABLE asked_tokens USING fts5vocab(asked, 'instance')`);
    db.prepare('INSERT INTO asked(rowid, text) SELECT key, value FROM json_each(?)').run(
      JSON.stringify(texts),
    );
    // SAFETY: the SELECT names both columns; `doc` is the rowid, the text's place in the list.
    const rows = db
      .prepare('SELECT doc, term FROM asked_tokens ORDER BY doc, offset')
      .all() as Array<{
      doc: number;
      term: string;
    }>;
    for (const { doc, term } of rows) tokens[doc].push(term);
  } finally {
    db.close();
  }
  return tokens;
}

/** Every full-text table and trigger an open re-asserts, for the required-object list. */
export const FTS_INDEX_DDL = [
  MEMORIES_FTS_DDL,
  MEMORIES_TRIGRAM_DDL,
  ...MEMORIES_TRIGRAM_TRIGGER_DDL,
] as const;

/** The substring index over memories' content and tags, its triggers, and its rows when this
 * call made the table. */
export function ensureTrigramIndex(db: DatabaseSyncLike): void {
  const made = !tableExists(db, 'memories_trigram');
  db.exec(MEMORIES_TRIGRAM_DDL);
  for (const ddl of MEMORIES_TRIGRAM_TRIGGER_DDL) db.exec(ddl);
  // After the triggers, so a write that lands between the two is in the rebuild or in a trigger.
  if (made) rebuildTrigramIndex(db);
}

function rebuildIndex(db: DatabaseSyncLike, index: SearchIndex): void {
  db.exec(`INSERT INTO ${index}(${index}) VALUES ('rebuild')`);
}

/** Re-reads every memory into the substring index. */
export function rebuildTrigramIndex(db: DatabaseSyncLike): void {
  rebuildIndex(db, 'memories_trigram');
}

/** Whether an error's `message` says this SQLite lacks FTS5 or the trigram tokenizer: the one
 * failure that turns full-text search off. */
export function isFtsMissing(message: string): boolean {
  return (
    (/no such module/i.test(message) && /fts5/i.test(message)) || /no such tokenizer/i.test(message)
  );
}

const MERGE_PAGES = 64;
const SEARCH_INDEXES = ['memories_fts', 'memories_trigram'] as const;
type SearchIndex = (typeof SEARCH_INDEXES)[number];

function segmentCount(db: DatabaseSyncLike, index: SearchIndex): number {
  // SAFETY: count() answers one row.
  const row = db.prepare(`SELECT count(DISTINCT segid) AS n FROM ${index}_idx`).get() as {
    n: number;
  };
  return row.n;
}

/** Whether no merge can drop a deleted row's words from an index. A merge drops them only when it
 * writes to the deepest level, and a small index can end up in one segment above an empty one. */
function isPastMerging(db: DatabaseSyncLike, index: SearchIndex): boolean {
  if (segmentCount(db, index) !== 1) return false;
  // Row 10 lists the levels, and an empty last level ends it with two zero bytes.
  const levels = `SELECT 1 FROM ${index}_data WHERE id = 10 AND substr(block, -2) = x'0000'`;
  return db.prepare(levels).get() !== undefined;
}

function totalChanges(db: DatabaseSyncLike): number {
  // SAFETY: total_changes() answers one row.
  const row = db.prepare('SELECT total_changes() AS n').get() as { n: number };
  return row.n;
}

function mergeStep(db: DatabaseSyncLike, index: SearchIndex, pages: number): boolean {
  const before = totalChanges(db);
  db.prepare(`INSERT INTO ${index}(${index}, rank) VALUES ('merge', ?)`).run(pages);
  return totalChanges(db) - before >= 2;
}

/** Merges each search index into one b-tree. FTS5 keeps a deleted row's words in the pages of an
 * index until a merge writes them again, so this also ends a forgotten text there. */
export async function mergeFtsIndex(db: DatabaseSyncLike, budget: WriteBudget): Promise<number> {
  if (!isFtsAvailable(db)) return 0;
  const due = SEARCH_INDEXES.filter(
    (index) => segmentCount(db, index) > 1 || isPastMerging(db, index),
  );
  let pages = -MERGE_PAGES;
  let writes = 0;
  let committedAt = 0;
  while (due.length > 0) {
    if (writes > 0) await budget.pause(committedAt);
    withWriteScope(db, 'merge_fts_chunk', () => {
      const begunAt = budget.clock();
      do {
        const index = due[0]!;
        const worked = mergeStep(db, index, pages);
        if (!worked) {
          if (isPastMerging(db, index)) rebuildIndex(db, index);
          due.shift();
        }
        pages = worked ? MERGE_PAGES : -MERGE_PAGES;
      } while (due.length > 0 && budget.clock() - begunAt < budget.holdMs);
    });
    committedAt = budget.clock();
    writes += 1;
  }
  return writes;
}
