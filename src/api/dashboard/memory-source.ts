// What made a memory, in plain words, read from its stored fields and never guessed from its text or tags.
import {
  COMPACTION_SOURCE_PREFIX,
  DAG_LEVEL,
  Layer,
  type MemoryEntry,
} from '../../base/memory/entry.js';
import { isImport } from '../../base/memory/agent-memory-tools.js';
import { isLiveMemory } from '../../base/scope/live-memory.js';
import { canReadScope } from '../../base/scope/recall-scope.js';
import type { RequiredStore } from '../../base/ports/store.js';
import { LEGACY_SOURCE_PREFIX } from '../../domain/agent-memories/legacy.js';
import { memoryFileOf } from '../../domain/agent-memories/source.js';
import type { Actor } from '../types.js';
import type { MemorySource } from './types.js';

/** Whether a chat's file is still on the computer that runs the hub; null where that is not known. */
export type ChatFileHere = (id: string) => boolean | null;

const SOURCE_WORDS = new Map([
  ['consolidation', 'merge of related memories'],
  ['session-digest', 'session digest'],
  ['capture', 'captured from a session'],
  ['autolearn', 'a command that failed under hippo watch'],
  ['git-learn', 'learned from git history'],
  ['auto-promote', 'promoted automatically'],
]);

/** The words of a source in the Lessons view; a source they lack is shown as it is. */
export function lessonSourceWords(source: string): string {
  if (source.startsWith(COMPACTION_SOURCE_PREFIX)) return 'session summary';
  return SOURCE_WORDS.get(source) ?? source;
}

/** `alone` is for a row that names no chat, `inChat` for the short kind in "A chat (...)". */
interface PageWords {
  readonly alone: string;
  readonly inChat: string;
}

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

const words = (alone: string, inChat: string = alone): PageWords => ({
  alone: sentence(alone),
  inChat,
});

const SAVED = words('saved on purpose, by a person or an agent', 'a note saved on purpose');

// Only the page of one memory reads these; they win over the Lessons words.
const PAGE_WORDS = new Map<string, PageWords>([
  ['', words('Hippo did not note where this came from', 'a note')],
  // Also the word of a save through MCP or HTTP, so it does not say "command".
  ['cli', SAVED],
  ['cli-global', SAVED],
  ['user-message', words('a message that a person typed', 'a typed message')],
  [
    'tool-failure',
    words('a saved tool error. Hippo did not note which chat.', 'a saved tool error'),
  ],
  [
    'capture',
    words('a note captured from a chat. Hippo did not note which chat.', 'a captured note'),
  ],
  [
    'consolidation',
    words(
      'a merge of related memories. Hippo did not note which memories.',
      'merge of related memories',
    ),
  ],
  ['git', words('learned from git history')],
  ['decision', words('a saved decision', 'a decision')],
  ['incident', words('a saved incident', 'an incident')],
  ['process', words('a saved process', 'a process')],
  ['policy', words('a saved policy', 'a policy')],
  ['skill', words('a saved skill', 'a skill')],
  ['project_brief', words('a saved project summary', 'a project summary')],
  ['customer_note', words('a saved note about a customer', 'a note about a customer')],
  ['prediction', words('a saved prediction', 'a prediction')],
]);

const SHARED = 'shared:';
const IMPORTED = 'import:';
// The time a share writes after the project's name, which may hold a colon itself.
const SHARED_TIME = /:\d{4}-\d\d-\d\dT[\d:.]+Z$/;

/** The words of a source that names something after its first colon, else null. */
function prefixWords(source: string): PageWords | null {
  if (source.startsWith(SHARED)) {
    const project = source.slice(SHARED.length).replace(SHARED_TIME, '');
    const from = project === '' ? 'another store' : `the project ${project}`;
    return words(`shared from ${from}`, 'a copy from another store');
  }
  // The folder after the colon is a path on someone's disk, so it is never printed.
  if (source.startsWith('promoted:')) {
    return words("copied from a project's own store", "a copy from a project's own store");
  }
  if (source.startsWith(IMPORTED)) {
    return words(`imported from ${source.slice(IMPORTED.length)}`, 'an imported note');
  }
  if (source.startsWith(LEGACY_SOURCE_PREFIX)) {
    const file = source.slice(LEGACY_SOURCE_PREFIX.length);
    return words(`Claude Code's memory file ${file}`.trimEnd(), 'a memory file');
  }
  return isImport(source) ? words("an agent's memory file") : null;
}

function pageWords(source: string): PageWords {
  const own = prefixWords(source) ?? PAGE_WORDS.get(source);
  if (own !== undefined) return own;
  const lessons = lessonSourceWords(source);
  return lessons === source ? { alone: source, inChat: source } : words(lessons);
}

function importedFile(source: string): string | null {
  const from = memoryFileOf(source);
  if (from === null) return null;
  return `${from.tool}'s memory file ${from.file ?? ''}`.trimEnd();
}

/** What the words take beyond the memory itself. */
export interface SourceReader {
  readonly store: Pick<RequiredStore, 'entriesByIds'>;
  readonly actor: Actor;
  readonly tenantId: string;
  /** A store that serves many people, whose readers get no chat id. */
  readonly shared: boolean;
  readonly chatFileHere: ChatFileHere;
}

const only = (text: string): MemorySource => ({ words: text, chat: null, madeFrom: [] });

/** The ids of `ids` that the hub would open for this reader. */
async function openable(
  ids: string[],
  { store, actor, tenantId }: SourceReader,
): Promise<string[]> {
  const rows = await store.entriesByIds(ids, tenantId);
  const open = new Set(
    rows.filter((r) => isLiveMemory(r) && canReadScope(actor, r.scope)).map((r) => r.id),
  );
  return ids.filter((id) => open.has(id));
}

// A copy keeps `parents`, and so does a note a reviewer edited, which names the held row there.
function isMerged({ source, parents, layer }: MemoryEntry): boolean {
  if (parents.length === 0) return false;
  if (source === 'consolidation') return true;
  return (source.startsWith(SHARED) || source.startsWith('promoted:')) && layer === Layer.Semantic;
}

async function merged(parents: string[], reader: SourceReader): Promise<MemorySource> {
  const ids = [...new Set(parents)];
  const madeFrom = await openable(ids, reader);
  const count = `${ids.length} other ${ids.length === 1 ? 'memory' : 'memories'}`;
  // A count would tell how many this reader may not open.
  const which = madeFrom.length === ids.length ? count : 'Other memories';
  return { words: `${which} (merge of related memories)`, chat: null, madeFrom };
}

function fromChat(entry: MemoryEntry, id: string, reader: SourceReader): MemorySource {
  const kind = pageWords(entry.source).inChat;
  if (reader.shared) return only(`A chat (${kind})`);
  const chat = { id, day: entry.created, fileHere: reader.chatFileHere(id) };
  return { words: kind, chat, madeFrom: [] };
}

/** Where `entry` came from, as the page of one memory says it; the first rule that fits wins. */
export async function memorySourceOf(
  entry: MemoryEntry,
  reader: SourceReader,
): Promise<MemorySource> {
  // Before the chat: a merge is stamped with the time of the sleep, not of its chat.
  if (isMerged(entry)) return merged(entry.parents, reader);
  if (entry.dagLevel >= DAG_LEVEL.topic && entry.parents.length === 0) {
    return only('A summary that hippo wrote from other memories');
  }
  if (entry.sourceSessionId) return fromChat(entry, entry.sourceSessionId, reader);
  const file = importedFile(entry.source);
  if (file !== null) return only(file);
  // A session address holds a chat id, which is neither shown nor sent from here.
  if (entry.artifactRef && !entry.artifactRef.startsWith('session:')) {
    return only(entry.artifactRef);
  }
  if (entry.extractedFrom) {
    const madeFrom = await openable([entry.extractedFrom], reader);
    return { words: 'Another memory (a fact taken from it)', chat: null, madeFrom };
  }
  return only(pageWords(entry.source).alone);
}
