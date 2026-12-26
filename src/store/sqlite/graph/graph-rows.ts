// The graph's entity, relation and queue rows as hippo.db holds them, and the types every reader
// and writer of them shares.
import type {
  Entity,
  EntityType,
  Relation,
  RelationType,
  SourceKind,
  SourceObjectType,
  SourceObjectRef,
} from '../../../base/ports/store/graph.js';
import type { MemoryId } from '../../../base/memory/memory-id.js';
import { storedMemoryId } from '../../rules/stored-memory-id.js';

export const GRAPH_ENTITY_TYPES: ReadonlySet<EntityType> = new Set<EntityType>([
  'person',
  'project',
  'customer',
  'system',
  'policy',
  'decision',
]);

export const GRAPH_RELATION_TYPES: ReadonlySet<RelationType> = new Set<RelationType>([
  'owns',
  'supersedes',
  'depends-on',
  'blocked-by',
  'references',
]);

export type GraphQueueStatus = 'pending' | 'processed' | 'skipped';

// SAFETY: every read cast to this row selects ENTITY_COLS; scripts/checks/check-row-casts.mjs proves it.
export interface EntityRow {
  id: number;
  tenant_id: string;
  entity_type: string;
  name: string;
  memory_id: string | null;
  source_kind: string;
  source_object_type: string | null;
  source_object_id: number | null;
  created_at: string;
}
// SAFETY: every read cast to this row selects RELATION_COLS; scripts/checks/check-row-casts.mjs proves it.
export interface RelationRow {
  id: number;
  tenant_id: string;
  from_entity_id: number;
  to_entity_id: number;
  rel_type: string;
  memory_id: string | null;
  source_kind: string;
  source_object_type: string | null;
  source_object_id: number | null;
  created_at: string;
}

export function rowToEntity(row: EntityRow): Entity {
  // SAFETY: entity_type/source_kind/source_object_type are DB CHECK-constrained to exactly the
  // EntityType/SourceKind/SourceObjectType enum values, so the row's column values match those
  // types.
  return {
    id: row.id,
    tenantId: row.tenant_id,
    entityType: row.entity_type as EntityType,
    name: row.name,
    memoryId: row.memory_id,
    sourceKind: row.source_kind as SourceKind,
    sourceObjectType:
      row.source_object_type === null ? undefined : (row.source_object_type as SourceObjectType),
    sourceObjectId: row.source_object_id === null ? undefined : row.source_object_id,
    createdAt: row.created_at,
  };
}
export function rowToRelation(row: RelationRow): Relation {
  // SAFETY: rel_type/source_kind/source_object_type are DB CHECK-constrained to exactly the
  // RelationType/SourceKind/SourceObjectType enum values, so the row's column values match those
  // types.
  return {
    id: row.id,
    tenantId: row.tenant_id,
    fromEntityId: row.from_entity_id,
    toEntityId: row.to_entity_id,
    relType: row.rel_type as RelationType,
    memoryId: row.memory_id,
    sourceKind: row.source_kind as SourceKind,
    sourceObjectType:
      row.source_object_type === null ? undefined : (row.source_object_type as SourceObjectType),
    sourceObjectId: row.source_object_id === null ? undefined : row.source_object_id,
    createdAt: row.created_at,
  };
}

export const ENTITY_COLS =
  'id, tenant_id, entity_type, name, memory_id, source_kind, source_object_type, source_object_id, created_at';
export const RELATION_COLS =
  'id, tenant_id, from_entity_id, to_entity_id, rel_type, memory_id, source_kind, source_object_type, ' +
  'source_object_id, created_at';

export interface GraphQueueItem {
  id: number;
  tenantId: string;
  memoryId: MemoryId;
  kind: SourceKind;
  status: GraphQueueStatus;
  enqueuedAt: string;
  processedAt: string | null;
}

// SAFETY: every read cast to this row selects QUEUE_COLS; scripts/checks/check-row-casts.mjs proves it.
export interface QueueRow {
  id: number;
  tenant_id: string;
  memory_id: string;
  kind: string;
  status: string;
  enqueued_at: string;
  processed_at: string | null;
}

export function rowToQueueItem(row: QueueRow): GraphQueueItem {
  // SAFETY: kind/status are DB CHECK-constrained to exactly the SourceKind/GraphQueueStatus enum
  // values, so the row's column values match those types.
  return {
    id: row.id,
    tenantId: row.tenant_id,
    memoryId: storedMemoryId(
      { table: 'graph_extraction_queue', id: row.id, column: 'memory_id' },
      row.memory_id,
    ),
    kind: row.kind as SourceKind,
    status: row.status as GraphQueueStatus,
    enqueuedAt: row.enqueued_at,
    processedAt: row.processed_at,
  };
}

export const QUEUE_COLS = `id, tenant_id, memory_id, kind, status, enqueued_at, processed_at`;

export interface InsertEntityOptions {
  entityType: EntityType;
  name: string;
  /** A consolidated (distilled/superseded) memory; raw is rejected. NULL/omitted when the entity is anchored only to
   *  its source object (mirror forgotten/pruned). */
  memoryId?: MemoryId | null;
  /** The authoritative object this entity descends from. Required when memoryId is null; optional alongside a live
   *  memory (both paths may be set). */
  sourceObject?: SourceObjectRef;
}

/** What an in-place entity update may change; type and source object are the row's identity and
 * stay. */
export interface UpdateEntityOptions {
  name: string;
  memoryId?: MemoryId | null;
}

export interface InsertRelationOptions {
  fromEntityId: number;
  toEntityId: number;
  relType: RelationType;
  /** A consolidated (distilled/superseded) memory; raw is rejected. NULL/omitted when the relation is anchored only to
   *  its source object. */
  memoryId?: MemoryId | null;
  /** The authoritative object this relation descends from. */
  sourceObject?: SourceObjectRef;
}
