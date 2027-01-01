// What hippo knows of a clean-up in one chat: whether a look counts a use now, and what the last dry run found.
import type { CallerState, SleepTaken } from '../../api/callers.js';
import type { SleepResult } from '../../api/index.js';
import { isSuperseded } from '../../base/memory/liveness.js';
import type { InfraPorts } from '../../base/ports/infra.js';
import type { RequiredStore } from '../../base/ports/store.js';

const LOOK_MS = 10 * 60_000;
// After this time a dry run is old news, not the one just before.
const DRY_RUN_MS = 60 * 60_000;
const MAX_IDS = 10;

/** The caller fields that tell one chat from another. */
export interface Chat {
  readonly hippoRoot: string;
  readonly tenantId: string;
  readonly clientKey?: string;
  readonly window?: string;
  readonly callers?: CallerState;
  readonly store: Pick<RequiredStore, 'entriesByIds'>;
  readonly infra: Pick<InfraPorts, 'clock'>;
}

export const chatKey = ({ hippoRoot, tenantId, clientKey = '', window = '' }: Chat): string =>
  [hippoRoot, tenantId, clientKey, window].join('\u0000');

/** Two HTTP chats can share a key, so without a window hippo cannot tell them apart and keeps nothing for either. */
const isOneChat = ({ clientKey, window }: Chat): boolean =>
  clientKey === undefined || window !== undefined;

const cleanUpOf = (chat: Chat) => chat.callers?.cleanUps.get(chatKey(chat));
const nowOf = ({ infra }: Chat): number => infra.clock().getTime();

/** Starts the time in which this chat's recalls count no use, since around a clean-up it only looks. */
export function openLook(chat: Chat): void {
  if (!isOneChat(chat)) return;
  const lookUntil = nowOf(chat) + LOOK_MS;
  chat.callers?.cleanUps.set(chatKey(chat), { ...cleanUpOf(chat), lookUntil });
}

export const onlyLooks = (chat: Chat): boolean => nowOf(chat) < (cleanUpOf(chat)?.lookUntil ?? 0);

// Every event of a memory that leaves by its id; copies and junk come as counts.
const TAKEN: ReadonlySet<string> = new Set(['dormant', 'removed', 'retiredText']);

function takenBy({ events = [], deduped, audit }: SleepResult, at: number): SleepTaken {
  const stayed = new Set(events.flatMap((e) => (e.kind === 'notRemoved' ? [e.id] : [])));
  const ids = events.flatMap((e) => (TAKEN.has(e.kind) && 'id' in e ? [e.id] : []));
  return {
    at,
    ids: ids.filter((id) => !stayed.has(id)),
    copies: deduped?.removed ?? 0,
    junk: audit?.errorsRemoved ?? 0,
  };
}

const list = (ids: readonly string[]): string =>
  ids.length <= MAX_IDS
    ? ids.join(', ')
    : `${ids.slice(0, MAX_IDS).join(', ')} and ${ids.length - MAX_IDS} more`;

/** The ids that recall can still show: one deleted, replaced or set aside since is not left. */
async function active({ store, tenantId }: Chat, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await store.entriesByIds(ids, tenantId);
  return rows.filter((row) => !isSuperseded(row)).map(({ id }) => id);
}

async function differences(chat: Chat, real: SleepTaken, dry: SleepTaken): Promise<string[]> {
  const more = real.ids.filter((id) => !dry.ids.includes(id));
  const left = await active(
    chat,
    dry.ids.filter((id) => !real.ids.includes(id)),
  );
  return [
    ...(more.length > 0 ? [`it also took ${list(more)}`] : []),
    ...(left.length > 0 ? [`it left ${list(left)}`] : []),
    ...(real.copies !== dry.copies ? [`near copies ${real.copies}, not ${dry.copies}`] : []),
    ...(real.junk !== dry.junk ? [`junk ${real.junk}, not ${dry.junk}`] : []),
  ];
}

/** Keeps what a dry run found for this chat's next sleep, or says how a real one, ended at `at`, differs from it. */
export async function comparedWithDryRun(
  chat: Chat,
  result: SleepResult,
  at: number = nowOf(chat),
): Promise<string | undefined> {
  if (!isOneChat(chat)) return undefined;
  const { lookUntil = 0, dryRun: dry } = cleanUpOf(chat) ?? {};
  // A late result can come after a newer dry run, which stays for the next sleep.
  if (!result.dryRun && dry !== undefined && dry.at > at) return undefined;
  const taken = takenBy(result, at);
  chat.callers?.cleanUps.set(chatKey(chat), {
    lookUntil,
    ...(result.dryRun && { dryRun: taken }),
  });
  if (result.dryRun || dry === undefined || at - dry.at > DRY_RUN_MS) return undefined;
  const parts = await differences(chat, taken, dry);
  if (parts.length === 0) return undefined;
  return `Not as the dry run at ${new Date(dry.at).toISOString()} found: ${parts.join('; ')}.`;
}
