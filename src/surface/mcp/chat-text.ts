// The instructions a chat app gets with the MCP handshake; nobody else gets any.

import type { McpCaller } from './protocol.js';

const CHAT_INSTRUCTIONS =
  'The person uses this memory in several apps, and each app knows only what is saved here. When the person ' +
  'mentions a decision, a limit, a preference, a date or a change that will still count later, also in passing ' +
  'and also about their family or their work, save it at once with hippo_remember: one sentence with names, full ' +
  'dates and what it replaces. Do not save one-time requests or anger. Look with hippo_recall before you do a ' +
  'task for them.';

/** The server's instructions for this caller, or undefined for everybody who is not a chat app. */
export function instructionsFor(ctx: McpCaller | undefined): string | undefined {
  return ctx?.chatApp ? CHAT_INSTRUCTIONS : undefined;
}
