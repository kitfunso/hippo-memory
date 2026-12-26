// The audit rows of the typed-object writes; every store appends the same op, target and keys.

import type { AuditOp } from '../../base/records/audit-ops.js';
import type {
  IncidentFields,
  ObjectFields,
  ObjectKind,
  SavableKind,
} from '../../base/records/object-types.js';
import type { JsonObject } from '../../base/util/json.js';
import { KINDS, SAVE_RULES, hasText } from './object-rows.js';

/** One audit row's op, target and metadata; the adapter adds the tenant and actor. */
export interface ObjectAudit {
  readonly op: AuditOp;
  readonly targetId: string;
  readonly metadata: JsonObject;
}

export function objectCreateAudit<K extends SavableKind>(
  kind: K,
  id: number,
  fields: ObjectFields[K],
  version: number,
): ObjectAudit {
  const metadata = { [KINDS[kind].idKey]: id, ...SAVE_RULES[kind].createKeys(fields, version) };
  return { op: `${kind}_create`, targetId: String(id), metadata };
}

/** The object id `replaced`, the id that replaces it and that row's version. */
interface SupersedeAuditOptions {
  readonly replaced: number;
  readonly id: number;
  readonly version: number;
}

/** The row for `replaced` giving way to `id`, which holds `version`. */
export function objectSupersedeAudit<K extends SavableKind>(
  kind: K,
  { replaced, id, version }: SupersedeAuditOptions,
  fields: ObjectFields[K],
): ObjectAudit {
  const rule = SAVE_RULES[kind];
  const own: JsonObject = { [KINDS[kind].idKey]: replaced, superseded_by: id };
  if (rule.versioned) own.new_version = version;
  return {
    op: `${kind}_supersede`,
    targetId: String(replaced),
    metadata: { ...own, ...rule.supersedeKeys?.(fields) },
  };
}

export function objectCloseAudit(kind: ObjectKind, id: number): ObjectAudit {
  return { op: `${kind}_close`, targetId: String(id), metadata: { [KINDS[kind].idKey]: id } };
}

export function incidentOpenAudit(id: number, fields: IncidentFields): ObjectAudit {
  const metadata = {
    incident_id: id,
    has_context: hasText(fields.context),
    linked_memory_count: fields.linkedMemoryIds.length,
  };
  return { op: 'incident_open', targetId: String(id), metadata };
}

export function incidentResolveAudit(id: number): ObjectAudit {
  return { op: 'incident_resolve', targetId: String(id), metadata: { incident_id: id } };
}
