import type { Migration } from './types.js';

const INDEXES = [
  'idx_audit_log_tenant_actor_ts ON audit_log(tenant_id, actor, ts DESC, id DESC)',
  'idx_audit_log_tenant_actor_op_ts ON audit_log(tenant_id, actor, op, ts DESC, id DESC)',
];

export const v65: Migration = {
  version: 65,
  up: (db) => {
    for (const index of INDEXES) db.exec(`CREATE INDEX IF NOT EXISTS ${index}`);
  },
};
