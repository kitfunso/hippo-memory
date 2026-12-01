import { tableExists } from '../tables.js';
import type { Migration } from './types.js';

const VERSIONED = [
  ['customer_notes', 'customer_note'],
  ['decisions', 'decision'],
  ['policies', 'policy'],
  ['processes', 'process'],
  ['project_briefs', 'project_brief'],
  ['skills', 'skill'],
] as const;

function supersedeTenantTriggers(table: string, singular: string): string[] {
  const elsewhere = (link: string): string =>
    `EXISTS (SELECT 1 FROM ${table} r WHERE ${link} AND r.tenant_id IS NOT NEW.tenant_id)`;
  const successorElsewhere = elsewhere('r.id = NEW.superseded_by');
  const supersededElsewhere = elsewhere('r.superseded_by = NEW.id');
  const successorMessage = `${table}.superseded_by must reference a ${singular} in the same tenant`;
  const supersededMessage = `${table}.tenant_id must match the tenant of each ${singular} it supersedes`;
  return [
    `DROP TRIGGER IF EXISTS trg_${table}_supersede_tenant_match_update`,
    `CREATE TRIGGER IF NOT EXISTS trg_${table}_supersede_tenant_match_insert
          AFTER INSERT ON ${table}
          WHEN NEW.superseded_by IS NOT NULL
          BEGIN
            SELECT CASE WHEN ${successorElsewhere} THEN RAISE(ABORT, '${successorMessage}') END;
          END`,
    `CREATE TRIGGER IF NOT EXISTS trg_${table}_supersede_tenant_match_update
          AFTER UPDATE ON ${table}
          WHEN NEW.superseded_by IS NOT OLD.superseded_by OR NEW.tenant_id IS NOT OLD.tenant_id
          BEGIN
            SELECT CASE
              WHEN ${successorElsewhere} THEN RAISE(ABORT, '${successorMessage}')
              WHEN ${supersededElsewhere} THEN RAISE(ABORT, '${supersededMessage}')
            END;
          END`,
  ];
}

export const v67: Migration = {
  version: 67,
  up: (db) => {
    for (const [table, singular] of VERSIONED) {
      if (!tableExists(db, table)) continue;
      for (const sql of supersedeTenantTriggers(table, singular)) db.exec(sql);
    }
  },
};
