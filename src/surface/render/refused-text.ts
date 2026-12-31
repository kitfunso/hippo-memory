// What the CLI and the dashboard say about the text of a memory that a reviewer rejected.
import type { RejectedTextMark } from '../../base/ports/store/quarantine.js';
import { DIGEST_DISPLAY_CHARS } from '../../base/util/token-text.js';
import { DEFAULT_TENANT_ID } from '../../base/util/tenant.js';

const NOT_REFUSED = {
  merge: 'sleep made it from notes that stay, and does not ask again',
  promotion: 'the memory it came from still holds it',
  personal: 'it belongs to one person, and a refusal counts for the whole company',
  gone: 'the memory is gone, so its text is not known',
  scoped: 'a refusal counts for the whole company, so only an admin can make one',
} satisfies Record<Extract<RejectedTextMark, { unmarked: string }>['unmarked'], string>;

/** Where a printed command finds the store; `remote` when its reader can sit at another shell than hippo does. */
export interface CommandStore {
  readonly remote: boolean;
  readonly global: boolean;
}

function placeOf(tenantId: string, { remote, global }: CommandStore): string {
  if (!remote) return '';
  const folder = global ? '' : ', in its folder';
  const company = tenantId === DEFAULT_TENANT_ID ? '' : `, with HIPPO_TENANT set to ${tenantId}`;
  return `, on the machine of this store${folder}${company}`;
}

/** Whether hippo refuses the text from now on, and the command that lifts it. */
export function refusedTextLine(mark: RejectedTextMark, store: CommandStore): string {
  if ('unmarked' in mark) return `hippo does not refuse this text: ${NOT_REFUSED[mark.unmarked]}.`;
  const under = mark.leadInOnly ? ' under this lead-in only' : '';
  const command = `hippo unreject ${mark.digest.slice(0, DIGEST_DISPLAY_CHARS)}${store.global ? ' --global' : ''}`;
  return (
    `hippo refuses this text from now on${under}. ` +
    `To allow it again${placeOf(mark.tenantId, store)}: ${command}`
  );
}

/** What a reject leaves alone; undefined when sleep takes the text out of no joined note. */
export function otherHoldersLine(mark: RejectedTextMark, store: CommandStore): string | undefined {
  if ('unmarked' in mark || mark.leadInOnly) return undefined;
  return (
    'Sleep takes a refused text out of joined notes. Other memories that hold it stay; ' +
    `to remove them too${placeOf(mark.tenantId, store)}: ` +
    `hippo reject <id> --reason "<why>"${store.global ? ' --global' : ''}`
  );
}
