// The line a removal prints when the words of the memory live on in another place.
import type { MemoryEntry } from '../../base/memory/entry.js';
import { isImport } from '../../base/memory/agent-memory-tools.js';

const OBJECT_VERBS: ReadonlyMap<string, string> = new Map([
  ['decision', 'decide'],
  ['prediction', 'predict'],
  ['incident', 'incident'],
  ['process', 'process'],
  ['policy', 'policy'],
  ['skill', 'skill'],
  ['project_brief', 'brief'],
  ['customer_note', 'note'],
]);

async function memoryFileKeepsText(source: string): Promise<string | null> {
  const { memoryFileOf } = await import('../../domain/agent-memories/source.js');
  const from = memoryFileOf(source);
  if (from === null) return null;
  const file = from.file === null ? '' : ` ${from.file}`;
  return (
    `  This note comes from ${from.tool}'s memory file${file}. ` +
    'Delete it there too, or hippo imports it again at the next sleep.'
  );
}

/** Names the record that keeps the text when its memory goes, as a typed object, a session's log and an
 * agent's memory file outlive their memory; null for any other memory. */
export async function keepsTextLine(
  row: Pick<MemoryEntry, 'source' | 'sourceSessionId'> | null,
): Promise<string | null> {
  const source = row?.source ?? '';
  if (source === 'auto-promote') {
    return `  The log of its session still holds this text. See: hippo session show --id ${row?.sourceSessionId}`;
  }
  if (isImport(source)) return memoryFileKeepsText(source);
  const verb = OBJECT_VERBS.get(source);
  if (verb === undefined) return null;
  return `  The ${source.replace('_', ' ')} it belongs to still holds this text. See: hippo ${verb} list`;
}
