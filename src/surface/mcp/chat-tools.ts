// The two tools a chat app gets in place of the full list.

import { rememberUntrusted } from '../../api/memories/remember.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import * as chat from '../../api/recall/chat-recall.js';
import { CHAT_SOURCE_PREFIX } from '../../base/memory/entry.js';
import { hasGroups } from '../../base/ports/store.js';
import { MAX_CONTENT_LEN } from '../../base/util/limits.js';
import { ToolRefusal } from './memory-tools.js';
import { mcpApiContext, type McpCaller, type ToolRun } from './protocol.js';
import { optionalStringArg, type ToolArgs, type ToolPropertySchema } from './tool-args.js';
import { formatMemories, memoryCostAt } from './tool-text.js';
import { ADDS_EACH_CALL, type McpToolDefinition } from './tools.js';

const RECALL_WORDS =
  "The person's own memory, shared by all the apps they use: people, family, home, work, dates, limits, " +
  'preferences and decisions. Look here before you do a task for them, and before you say that you do not know ' +
  'something about them. Give the names and plain words of the question.';
const REMEMBER_WORDS =
  "Save one note in the person's own memory, so that their other apps know it too. Use it when the person " +
  'mentions a decision, a limit, a preference, a date or a change that will still count later: one sentence with ' +
  'names, full dates and what it replaces. Do not save one-time requests or anger.';

/** The chat tool list: no `project` field, since a picked project is read with every recall. */
export function chatToolDefinitions(): McpToolDefinition[] {
  const text: ToolPropertySchema = { type: 'string', maxLength: MAX_CONTENT_LEN };
  const tool = (name: string, description: string, field: string, required: string[]) => {
    const inputSchema = { type: 'object' as const, properties: { [field]: text }, required };
    return { name, description, annotations: ADDS_EACH_CALL, inputSchema };
  };
  return [
    tool('hippo_recall', RECALL_WORDS, 'query', []),
    tool('hippo_remember', REMEMBER_WORDS, 'text', ['text']),
  ];
}

/** The argument check lets an undeclared field through; a note saved elsewhere than asked is a silent loss. */
function refuseProject(args: ToolArgs): void {
  if (args.project === undefined || args.project === null) return;
  throw new ToolRefusal('A note is always saved in the person\'s own memory; leave "project" out.');
}

/** The chat apps' notes, then a block for each picked project, then the projects that could not be read. */
async function read(ctx: McpCaller, app: chat.ChatApp, args: ToolArgs): Promise<string> {
  const query = optionalStringArg(args, 'query', MAX_CONTENT_LEN)?.trim() || undefined;
  const api = mcpApiContext(ctx);
  const now = api.infra.clock();
  const places = await chat.readChatPlaces(api, app);
  const { shown, lost } = await chat.showChatNotes(api, places, query, memoryCostAt(now));
  const blocks = places.flatMap((place) => {
    const rows = shown.filter((result) => result.place === place);
    const head = place.name ? `Project ${place.name}:\n` : '';
    return rows.length ? [head + formatMemories(rows, now)] : [];
  });
  const notes = blocks.length ? blocks : [formatMemories([], now)];
  return [...notes, ...lost.map((name) => `Project ${name} is not reachable.`)].join('\n\n');
}

async function remember(ctx: McpCaller, app: chat.ChatApp, args: ToolArgs): Promise<string> {
  const content = optionalStringArg(args, 'text', MAX_CONTENT_LEN);
  if (!content) return 'No text provided.';
  const api = mcpApiContext(ctx);
  const { store } = api;
  if (!hasGroups(store, ['connectorWrites'])) {
    throw new ToolRefusal('This store cannot take a note from a chat app; nothing was saved.');
  }
  const result = await rememberUntrusted(
    { ...api, store },
    {
      content,
      // Not the default, verified: nobody on this PC vouched for it.
      local: { source: `${CHAT_SOURCE_PREFIX}${app.slug}`, confidence: 'observed' },
      // A chat app's note belongs to no project.
      write: (w) =>
        store.connectorWrites.writeConnectorEntry({
          ...w,
          entry: { ...w.entry, originProject: '' },
        }),
    },
  ).catch((err) => {
    // That error quotes the person's own reason for rejecting the text.
    if (!(err instanceof RejectedValueError)) throw err;
    throw new ToolRefusal('This note was rejected on this PC; nothing was saved.');
  });
  const held = result.quarantined ? ", but nobody reads it until the person's review" : '';
  const warnings = (result.warnings ?? []).map((w) => `\nWarning: ${w}`).join('');
  return `Saved to the notes from chat apps [${result.id}]${held}.${warnings}`;
}

/** The run of a tool on the chat list, for a caller that is a chat app. */
export function chatToolRun(name: string, ctx: McpCaller): ToolRun | undefined {
  const app = ctx.chatApp;
  if (!app) return undefined;
  return (args) => {
    if (name !== 'hippo_remember') return read(ctx, app, args);
    refuseProject(args);
    return remember(ctx, app, args);
  };
}
