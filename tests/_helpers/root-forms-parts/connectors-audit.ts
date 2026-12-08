import type { GitHubEventLogEntry } from '../../../src/store/sqlite/connectors/github.js';
import * as githubSql from '../../../src/store/sqlite/connectors/github.js';
import * as slackSql from '../../../src/store/sqlite/connectors/slack.js';
import { onHandle } from '../test-session.js';
import { parseOptionalMemoryId } from '../../../src/base/memory/memory-id.js';

/** The highest audit id hippo.db ever assigned, pruned rows included. */
export function auditHighId(hippoRoot: string): number {
  return onHandle(hippoRoot, (db) => {
    // SAFETY: sqlite_sequence holds one integer seq per AUTOINCREMENT table.
    const row = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'audit_log'").get() as
      | { seq: number }
      | undefined;
    return row?.seq ?? 0;
  });
}

export function markGitHubEventSeen(hippoRoot: string, entry: GitHubEventLogEntry): void {
  onHandle(hippoRoot, (db) => {
    githubSql.markGitHubEventSeen(db, entry);
  });
}

export function markSlackEventSeen(hippoRoot: string, eventId: string, memoryId: string | null): void {
  onHandle(hippoRoot, (db) => {
    slackSql.markSlackEventSeen(db, eventId, parseOptionalMemoryId(memoryId));
  });
}
