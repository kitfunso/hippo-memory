// Who worded a note: what the agent says by itself stays with its person, in no file for the team.
import { isImport } from './agent-memory-tools.js';
import { RULE_TAG, type MemoryEntry } from './entry.js';

/** The artifactRef of a note that hippo makes of what the agent said in a chat. An edit by the person
 * drops it, which makes the note theirs. */
export const AGENT_WORDS = 'agent-words';
const COPY_SOURCE = /^(?:shared|promoted):/;

/** Whether the agent said this by itself: a note of its own memory, or one with AGENT_WORDS. A copy
 * that somebody shared is a wish of that person. */
export function isAgentWorded({
  source,
  artifactRef,
}: Pick<MemoryEntry, 'source'> & Partial<Pick<MemoryEntry, 'artifactRef'>>): boolean {
  if (isImport(source)) return true;
  return artifactRef === AGENT_WORDS && !COPY_SOURCE.test(source);
}

/** A standing rule that the agent noted by itself, such as one from a compaction. */
export function isAgentRule(e: Pick<MemoryEntry, 'pinned' | 'tags' | 'artifactRef'>): boolean {
  return e.pinned && e.tags.includes(RULE_TAG) && e.artifactRef === AGENT_WORDS;
}
