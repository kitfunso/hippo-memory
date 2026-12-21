// Which MCP tools run on a shared store, and which need the caller's project first.
import { sharedStoreOf } from '../../api/types.js';
import type { McpCaller } from './protocol.js';

// A shared store holds many repos' rows, so a memory tool needs the caller's project and four tools
// never run.
const OFF_ON_SHARED: ReadonlyMap<string, string> = new Map([
  ['hippo_learn', "reads the server's git history"],
  ['hippo_share', "copies into the server's global store"],
  ['hippo_resolve', 'tombstones across every project; the admin resolves with the CLI'],
  ['hippo_peers', "lists the server's own global store, not the repos that share this one"],
  ['hippo_card_list', "reads the card board in the server's global store"],
  ['hippo_card_show', "reads the card board in the server's global store"],
  ['hippo_card_comment', "writes to the card board in the server's global store"],
]);
const OPEN_WITHOUT_PROJECT: ReadonlySet<string> = new Set(['hippo_predict_baserate']);

const BOARD_TOOLS: ReadonlySet<string> = new Set([
  'hippo_card_list',
  'hippo_card_show',
  'hippo_card_comment',
]);

const OFF_ON_SHARED_STDIO: ReadonlySet<string> = new Set([
  'hippo_share',
  'hippo_peers',
  ...BOARD_TOOLS,
]);

/** Whether the card board is on a store that serves many people: the caller's, or the operator's
 * global store that holds the board. */
export function sharedBoardOf(ctx: McpCaller): boolean {
  return sharedStoreOf(ctx) || ctx.reach?.globalTarget?.config.sharedStore === true;
}

export function sharedStoreRefusal(name: string, ctx: McpCaller): string | undefined {
  if (!(BOARD_TOOLS.has(name) ? sharedBoardOf(ctx) : sharedStoreOf(ctx))) return undefined;
  if (ctx.stdio === true && !OFF_ON_SHARED_STDIO.has(name)) return undefined;
  const off = OFF_ON_SHARED.get(name);
  if (off !== undefined) return `${name} is off on a shared store: it ${off}`;
  if (OPEN_WITHOUT_PROJECT.has(name) || ctx.project !== undefined) return undefined;
  return `${name} needs the caller's project on a shared store; the client sends it in the X-Hippo-Project header`;
}
