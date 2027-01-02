// What the reply to a removal says about the rows that went with a memory, for the CLI and MCP.
import type { ChatCopies, HoldingRow } from '../../api/memories/forget-copies.js';
import type { AlsoRemoved, RemovalReport } from '../../api/memories/removal.js';

const KIND = {
  merged: 'merged memory',
  fact: 'fact',
  import: 'old import copy',
  copy: 'shared copy in the global store',
  'chat copy': 'copy that hippo saved from the chat',
} satisfies Record<AlsoRemoved['kind'], string>;

// "As a note" is exact: the hand-over note of the same chat keeps the last typed messages.
const STAYS_OUT = [
  '  Hippo will not save these words again as a note from what was said so far. ' +
    'Did you say a new version in this chat? Save it with `hippo remember`.',
];

const forgetCommand = (id: string, raw = false): string =>
  `hippo forget ${id}${raw ? ' --archive --reason "<why>"' : ''}`;

const holdingLine = ({ id, raw, readOnly }: HoldingRow): string =>
  `  Saved from the chat, holds these words and stays: ${id}. ` +
  (readOnly
    ? 'Your key cannot remove it.'
    : `To remove it too, run \`${forgetCommand(id, raw)}\`.`);

/** What a dry run says about the rows that hippo saved from the chat. */
export function chatCopyLines({ copies, alsoHolds }: ChatCopies): string[] {
  const go = copies.map(
    ({ id, pinned }) =>
      `  Would also remove ${KIND['chat copy']} ${id}${pinned ? ' (pinned)' : ''}`,
  );
  return [...go, ...alsoHolds.map(holdingLine)];
}

/** One line per row that went or stays; `copyFailure` says what could not go. `globalStore` names the
 * folder a command must run in to reach a copy. */
export function removalLines(report: RemovalReport, globalStore: string): string[] {
  const { alsoRemoved = [], keptCopies = [], keptEdits = [], keptSources = 0 } = report;
  const later = (report.fileCleanLater ?? []).map(({ store, reason }) => {
    const sleep = store === 'global' ? 'hippo sleep --global' : 'hippo sleep';
    return `  The ${store} store's file can hold the words until the next \`${sleep}\` (${reason}).`;
  });
  const removed = alsoRemoved.map(({ id, kind, edited, pinned }) => {
    const marks = [...(edited ? ['edited by a person'] : []), ...(pinned ? ['pinned'] : [])];
    const note = marks.length > 0 ? ` (${marks.join(', ')})` : '';
    return `  Also removed ${KIND[kind]} ${id}${note}`;
  });
  const what = keptSources === 1 ? 'source memory stays' : `${keptSources} source memories stay`;
  const again = keptSources === 1 ? 'it' : 'them';
  const sources = keptSources > 0 ? [`  Its ${what}, so sleep can merge ${again} again.`] : [];
  const edits = keptEdits.map(
    (id) =>
      `  A merged memory that a person edited stays: ${id}. ` +
      `To remove it too, run \`hippo forget ${id}\`.`,
  );
  const copies = keptCopies.map(({ id, raw, pinned }) => {
    const copy = pinned ? 'pinned copy' : 'copy that you promoted';
    return (
      `  A ${copy} stays in the global store: ${id}. ` +
      `To remove it too, run \`${forgetCommand(id, raw)}\` in ${globalStore}.`
    );
  });
  return [
    ...removed,
    ...sources,
    ...edits,
    ...copies,
    ...(report.alsoHolds ?? []).map(holdingLine),
    ...(report.chatSearchFailed
      ? ['  Could not check the chat for copies. Some may still be saved.']
      : []),
    ...later,
    ...(report.marked ? STAYS_OUT : []),
  ];
}

/** What to say when a copy in the global store could not go; `fate` is what became of the memory. */
export function copyFailure(
  { sharedCopyError }: RemovalReport,
  globalStore: string,
  fate: 'gone' | 'replaced' | 'out of date' | 'rejected' = 'gone',
): string | undefined {
  if (sharedCopyError === undefined) return undefined;
  const isKept = fate === 'replaced' || fate === 'out of date';
  const copy = isKept ? 'a copy of its old text' : 'a copy';
  return (
    `The memory is ${fate}, but ${copy} may still be in the global store (${sharedCopyError}). ` +
    `Run \`hippo forget <copy-id>\` in ${globalStore}.`
  );
}
