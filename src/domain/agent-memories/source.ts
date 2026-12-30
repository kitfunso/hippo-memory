// An imported row's source, `agent-memory:<tool>:<container>/<item>#<hash>`, and the stored text.
import type { Machine } from '../../base/util/agent-homes.js';
import { truncateCodePointSafe } from '../../base/util/code-point-cut.js';
import { maskEmails } from '../../base/util/secret-detect.js';
import { itemHash, sha256Hex } from './keys.js';
import {
  AGENT_MEMORY_TOOLS,
  toolSourcePrefix,
  type Scope,
  type ToolId,
} from '../../base/memory/agent-memory-tools.js';
import { ID_SUFFIX_CHARS } from '../../base/util/token-text.js';

export const CONTENT_CAP = 1500;
export const MIN_ITEM_CHARS = 10;

/** What a container's id reads of the machine: its platform folds case, its disk follows links. */
export type ContainerMachine = Pick<Machine, 'platform' | 'files'>;

/**
 * `p-`/`u-` and 12 hex of the real path, so no user path reaches a row; `origin` parts projects
 * sharing a folder in the global store.
 */
export function containerId(
  dir: string,
  scope: Scope,
  { platform, files }: ContainerMachine,
  origin = '',
): string {
  const real = files.realPath(dir).replace(/\\/g, '/');
  const folder = platform === 'win32' ? real.toLowerCase() : real;
  const prefix = scope === 'project' ? 'p' : 'u';
  const hash = sha256Hex(origin === '' ? folder : `${folder}\n${origin}`);
  return `${prefix}-${hash.slice(0, ID_SUFFIX_CHARS)}`;
}

export function containerPrefix(tool: ToolId, container: string): string {
  return `${toolSourcePrefix(tool)}${container}/`;
}

export function itemSource(
  prefix: string,
  { key, text }: { readonly key: string; readonly text: string },
): string {
  return `${prefix}${key}#${itemHash(text)}`;
}

/** Joins a long note's key to a part's `<heading slug>/<12 hex>`. */
export const PART_MARK = '::';

// A file name may hold "::", so only the exact tail the splitter writes, at the key's end, is a part.
const PART_TAIL = new RegExp(`${PART_MARK}[a-z0-9-]+/[0-9a-f]{${ID_SUFFIX_CHARS}}(?:~\\d+)?$`);

/** The note a key belongs to: the key before its part tail, else the whole key. */
export function fileOfKey(key: string): string {
  const tail = PART_TAIL.exec(key);
  return tail === null ? key : key.slice(0, tail.index);
}

export function isPartKey(key: string): boolean {
  return PART_TAIL.test(key);
}

/** The key and hash of a source under `prefix`; the hash follows the last `#`, since a file name
 * may hold one too. */
export function splitSource(
  source: string,
  prefix: string,
): { readonly key: string; readonly hash: string } {
  const rest = source.slice(prefix.length);
  const cut = rest.lastIndexOf('#');
  return cut < 0 ? { key: rest, hash: '' } : { key: rest.slice(0, cut), hash: rest.slice(cut + 1) };
}

// What textItemKeys writes for an item of a tool that keeps all its notes in one file.
const TEXT_KEY = new RegExp(`(?:^|/)[0-9a-f]{${ID_SUFFIX_CHARS}}(?:~\\d+)?$`);

/** The agent and the memory file an imported row came from, or null for a tool hippo does not know. The
 * file is null for a tool with one file, whose keys do not name it. */
export function memoryFileOf(
  source: string,
): { readonly tool: string; readonly file: string | null } | null {
  const tool = AGENT_MEMORY_TOOLS.find(({ id }) => source.startsWith(toolSourcePrefix(id)));
  if (tool === undefined) return null;
  const { key } = splitSource(source, toolSourcePrefix(tool.id));
  const file = fileOfKey(key.slice(key.indexOf('/') + 1));
  return { tool: tool.label, file: TEXT_KEY.test(file) ? null : file };
}

/**
 * The text as stored: emails masked as on every capture path, then the old Claude import's cap; the
 * hash still sees the raw note.
 */
export function storedText(text: string): string {
  const masked = maskEmails(text);
  return masked.length > CONTENT_CAP
    ? `${truncateCodePointSafe(masked, CONTENT_CAP)} [truncated]`
    : masked;
}
