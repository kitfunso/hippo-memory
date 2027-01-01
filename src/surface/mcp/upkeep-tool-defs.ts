// The definitions of the four upkeep tools. Types alone are imported, since tools.ts spreads these.
import type { ToolInputSchema } from './tool-args.js';

const ID = {
  type: 'string',
  description: 'Exact id, as hippo_recall prints it. Required.',
} as const;

const input = (
  properties: ToolInputSchema['properties'],
  required: readonly string[],
): ToolInputSchema => ({ type: 'object', properties, required });

const READS_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const REMOVES_ONCE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};
const REMOVES_EACH_CALL = { ...REMOVES_ONCE, idempotentHint: false };

export const UPKEEP_TOOLS = [
  {
    name: 'hippo_forget',
    description:
      'Delete one memory for good, by its exact id, with the merged memories, facts and shared copies made ' +
      'from it. Takes no search words and no person. For new words use hippo_supersede. No undo. Returns ' +
      'what went, and where the words still are.',
    annotations: REMOVES_ONCE,
    inputSchema: input({ id: ID }, ['id']),
  },
  {
    name: 'hippo_supersede',
    description:
      'Replace one memory by a new version, when a fact changed. The old one stays on record; recall shows ' +
      'only the new one. Returns both ids.',
    annotations: REMOVES_ONCE,
    inputSchema: input(
      {
        id: ID,
        text: { type: 'string', description: 'The whole new text. Required.' },
        scope: { type: 'string', enum: ['open'], description: 'Only when a refusal asks for it.' },
      },
      ['id', 'text'],
    ),
  },
  {
    name: 'hippo_inspect',
    description:
      'Open one memory by its exact id, a replaced one too: full text, source, age, strength, half-life, ' +
      'uses, outcomes and why it is kept. Counts as no use.',
    annotations: READS_ONLY,
    inputSchema: input({ id: ID }, ['id']),
  },
  {
    name: 'hippo_sleep',
    description:
      'Clean up this store: take out faded memories, merge near copies, remove junk. Pinned and raw ' +
      'memories stay. In a clean-up call it first, as a search makes faded memories fresh; the answer ' +
      'says when it counts no use. One at a time, and only for the user who runs the store. Returns counts.',
    annotations: REMOVES_EACH_CALL,
    inputSchema: input(
      {
        dry_run: {
          type: 'boolean',
          description: 'true only says what it would do. Default false.',
        },
      },
      [],
    ),
  },
];
