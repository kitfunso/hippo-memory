import { raiseMinBinary } from '../meta.js';
import {
  closeChannel,
  readSlackLog,
  readSlackRows,
  saveSlackClosures,
  scopeBehind,
  SLACK_SCOPE_MIN_BINARY,
  slackTenants,
  type SlackLog,
  type SlackRows,
} from '../scope-move.js';
import type { SlackClosure } from '../../base/ports/store/diagnostics.js';
import type { DatabaseSyncLike } from '../sqlite.js';
import { tableExists } from '../tables.js';
import type { Migration } from './types.js';

/** Whether the event key shows that hippo knew the channel's type: a live event names it, and an import that
 * kept the time of the message had asked Slack. An edit's key has a revision and shows neither. */
function keyProves(eventId: string, channel: string, created: string | null): boolean {
  if (!eventId.startsWith('backfill:')) return true;
  const [, , of, ts = '', ...revision] = eventId.split(':');
  if (of !== channel || revision.length > 0 || !/^\d+\.\d+$/.test(ts)) return false;
  return Date.parse(created ?? '') === new Date(Number(ts) * 1000).getTime();
}

function isProvedPublic({ byId, byChannel }: SlackRows, channel: string, log: SlackLog): boolean {
  // Slack starts the id of a direct message with D and of an old private group with G.
  if (/^[DG]/.test(channel)) return false;
  let proved = false;
  for (const id of byChannel.get(channel) ?? []) {
    for (const row of byId.get(id) ?? []) {
      const scope = scopeBehind(row.scope);
      if (scope === `slack:private:${channel}`) return false;
      proved ||=
        scope === `slack:public:${channel}` &&
        (log.get(id) ?? []).some((eventId) => keyProves(eventId, channel, row.created));
    }
  }
  return proved;
}

function closeUnproved(db: DatabaseSyncLike, tenantId: string, log: SlackLog): SlackClosure[] {
  const rows = readSlackRows(db, tenantId, log);
  // Judged before the first one closes: a closed channel's private rows would speak against it.
  const unproved = [...rows.byChannel.keys()].filter((c) => !isProvedPublic(rows, c, log)).sort();
  return unproved.flatMap((channel) => {
    const moved = closeChannel(db, { tenantId, channel }, rows);
    return moved > 0 ? [{ tenantId, channel, rows: moved }] : [];
  });
}

// An older hippo saved each imported Slack channel as public, private ones too, and kept no mark of it.
export const v72: Migration = {
  version: 72,
  up: (db) => {
    const tenants = slackTenants(db);
    if (tenants.length > 0) {
      const log = readSlackLog(db);
      const closed = tenants.flatMap((tenantId) => closeUnproved(db, tenantId, log));
      if (closed.length > 0) saveSlackClosures(db, closed);
      raiseMinBinary(db, SLACK_SCOPE_MIN_BINARY);
    }
    // A chat summary can quote a closed message, and its record names no source.
    if (tableExists(db, 'compactions')) {
      db.exec(
        `UPDATE compactions SET summary = NULL, items_json = NULL
         WHERE status = 'done' AND (summary IS NOT NULL OR items_json IS NOT NULL)`,
      );
    }
  },
};
