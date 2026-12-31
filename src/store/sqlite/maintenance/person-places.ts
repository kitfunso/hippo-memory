// What happens to each text column of hippo.db when a person is forgotten, as data.
import type { PlaceAction } from '../../../base/ports/store/person.js';
import { isJsonObject, isJsonString, tryParseJson } from '../../../base/util/json.js';

/** `idRow` is a row that goes for a given id; the other actions are what a hit reports. */
export type Place = PlaceAction | 'idRow';

// `table:` opens a table and `@action` says what happens to the columns after it.
const PLACES = `
agent_asks: @name session_name question context pick yes_line answer @json options @id answered_by @stays
  session_id card_id kind status created_at answered_at picked_at reminded_at waiter_at
api_key_scope_grants: @stays key_id scope granted_at
api_keys: @name label @id owner_subject @stays key_id key_hash created_at revoked_at role expires_at
audit_log: @stays ts actor op target_id metadata_json
card_comments: @name body @id author @stays card_id created_at
card_deps: @stays parent child created_at
card_runs: @id runtime @stays card session_id started ended outcome created_at updated_at
cards: @name title @json contract @id assignee_runtime @stays id status repo lease_until heartbeat_at created_at
  updated_at scope
compactions: @name summary @json items_json @stays id session_id origin_project compact_trigger cwd
  transcript_path started_at summarised_at status request_id
consolidation_runs: @stays timestamp
customer_notes: @name customer note change_summary @stays memory_id status superseded_at closed_at created_at
decisions: @name decision_text context @stays memory_id status superseded_at closed_at created_at
delivery_candidates: @name reason @stays memory_id source_store pool stage outcome
delivery_events: @name artifact_ref @stays ts runtime event_type surface store_hash write_store project_hash
  session_id session_state host_turn_id prompt_hash query_hash block_state static_hash recall_hash emitted_hash
  tool_use_id
dormant_memories: @name content reason @json entry_json @stays id dormant_at
entities: @name name @stays entity_type memory_id source_kind source_object_type created_at
failure_log: @id owner_subject @stays ts session_id tool outcome skip_rule sig_hash detail_hash origin_project
  request_id
forgotten_values: @stays mark root forgotten_at
github_cursors: @stays repo_full_name issues_hwm issue_comments_hwm pr_review_comments_hwm updated_at
github_dlq: @name error @json raw_payload @stays event_name delivery_id signature installation_id repo_full_name
  received_at retried_at bucket
github_event_log: @stays idempotency_key delivery_id event_name ingested_at memory_id
github_installations: @stays installation_id added_at
github_repositories: @stays repo_full_name added_at
goal_recall_log: @stays goal_id memory_id session_id recalled_at
goal_stack: @name goal_name success_condition @stays id session_id parent_goal_id status retrieval_policy_id
  created_at completed_at
graph_extraction_queue: @stays memory_id kind status enqueued_at processed_at
incidents: @name incident_text context resolution_text @json linked_memory_ids @stays memory_id status
  resolved_at closed_at created_at
memories: @name content lead_in artifact_ref @json tags_json conflicts_with_json @id source owner @stays id
  created last_retrieved layer emotional_valence confidence updated_at parents_json trace_outcome
  source_session_id valid_from superseded_by extracted_from dag_parent_id kind scope origin_project earliest_at
  latest_at last_rebuilt_at dag_level_3_built_at
memory_conflicts: @name reason @stays memory_a_id memory_b_id status detected_at updated_at
memory_physics: @stays memory_id last_simulation updated_at
memory_quarantine: @name reason @id decided_by @stays memory_id original_scope status quarantined_at decided_at
memory_vectors: @stays memory_id model
meta: @stays key value
policies: @name policy_name policy_text change_summary @stays memory_id status superseded_at closed_at
  created_at valid_from valid_to
predictions: @name class_tag claim_text estimate_unit closure_note @stays memory_id target_date closure_state
  closed_at created_at
private_reads: @idRow owner @stays scope last_read_at
processes: @name process_name description change_summary @json steps @stays memory_id status superseded_at
  closed_at created_at
project_briefs: @name summary change_summary @stays memory_id status superseded_at closed_at created_at repo
raw_archive: @name reason @id archived_by @row payload_json @stays memory_id archived_at mirror_cleaned_at
recall_trace_outcomes: @stays ts outcome memory_ids_json
recall_trace_results: @json rerank_json @stays memory_id
recall_traces: @id actor @stays ts session_id pipeline query_hash
rejected_values: @name reason @id rejected_by @stays digest rejected_at source_memory_id
relations: @stays rel_type memory_id source_kind source_object_type created_at
retrieval_policy: @stays id goal_id policy_type
session_events: @name task content @json metadata_json @id source @stays session_id event_type created_at scope
session_handoffs: @name task_id summary next_action @json artifacts_json constraints_json evidence_json @id
  owner_subject target_runtime @stays session_id repo_root created_at scope outcome card_id origin_project
session_owners: @id owner_subject @stays session_id created_at
skills: @name skill_name instructions trigger_text change_summary @stays memory_id status superseded_at
  closed_at created_at
slack_cursors: @stays channel_id latest_ts updated_at
slack_dlq: @name error @json raw_payload @stays received_at retried_at team_id bucket signature slack_timestamp
slack_event_log: @stays event_id ingested_at memory_id
slack_workspaces: @stays team_id added_at
task_snapshots: @name task summary next_step @id source owner_subject @stays status created_at updated_at
  session_id scope origin_project
token_ledger: @stays ts session_id surface event block_hash
working_memory: @name task_id content @json metadata_json @stays scope session_id created_at updated_at
`;

function byColumn(): ReadonlyMap<string, Place> {
  const places = new Map<string, Place>();
  let table = '';
  let place: Place = 'stays';
  for (const word of PLACES.trim().split(/\s+/)) {
    if (word.endsWith(':')) table = word.slice(0, -1);
    else if (word.startsWith('@')) {
      // SAFETY: the words that open with `@` in PLACES are Place values.
      place = word.slice(1) as Place;
    } else places.set(`${table}.${word}`, place);
  }
  return places;
}

const BY_COLUMN = byColumn();

/** What happens to `table.column`; undefined for a column the list does not name. */
export function placeOf(table: string, column: string): Place | undefined {
  return BY_COLUMN.get(`${table}.${column}`);
}

/** What a faded or archived copy keeps as its live row does: a scope never changes, and a folder
 * name finds the project. */
export const COPY_STAYS: ReadonlySet<string> = new Set(['scope', 'origin_project']);

/** True for a tag that hippo made from a folder name: it finds the project, so it stays too. */
export const isFolderTag = (tag: string): boolean => tag.startsWith('path:');

/** The two tables that hold the notes themselves, live and faded. */
export const isNoteTable = (table: string): boolean =>
  table === 'memories' || table === 'dormant_memories';

/** The reason typed when a note was retired, in the metadata of a log row; '' when it has none. */
export function typedReason(json: string): string {
  const metadata = tryParseJson(json);
  const retired = isJsonObject(metadata) ? metadata.retired : undefined;
  return isJsonObject(retired) && isJsonString(retired.reason) ? retired.reason : '';
}
