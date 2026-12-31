// The four tools a chat app gets in place of the full list.

import { rememberUntrusted } from '../../api/memories/remember.js';
import { RejectedValueError } from '../../base/errors/api-errors.js';
import * as chat from '../../api/recall/chat-recall.js';
import { CHAT_SOURCE_PREFIX } from '../../base/memory/entry.js';
import { hasGroups } from '../../base/ports/store.js';
import { MAX_CONTENT_LEN } from '../../base/util/limits.js';
import { ToolRefusal } from './memory-tools.js';
import { mcpApiContext, type McpCaller, type ToolRun } from './protocol.js';
import { stringArg, type ToolArgs, type ToolPropertySchema } from './tool-args.js';
import { formatMemories, memoryCostAt } from './tool-text.js';
import { ADDS_EACH_CALL, READS_ONLY, type McpToolDefinition } from './tools.js';

/** The chat tool list. No `project` field is offered: picked projects are not served yet. */
export function chatToolDefinitions(): McpToolDefinition[] {
  const text: ToolPropertySchema = { type: 'string', maxLength: MAX_CONTENT_LEN };
  const tool = (
    name: string,
    description: string,
    properties: Record<string, ToolPropertySchema> = {},
    annotations = ADDS_EACH_CALL,
  ) => {
    const inputSchema = { type: 'object' as const, properties, required: Object.keys(properties) };
    return { name, description, annotations, inputSchema };
  };
  return [
    tool('hippo_recall', 'Search the notes that chat apps saved.', { query: text }),
    tool('hippo_context', 'Show the pinned and newest notes that chat apps saved.'),
    tool('hippo_remember', 'Save one fact as one sentence.', { text }),
    tool('hippo_status', 'Show which notes this app can see.', {}, READS_ONLY),
  ];
}

/** The argument check lets an undeclared field through, so a named project is refused here. */
function refuseProject(args: ToolArgs): void {
  if (args.project === undefined || args.project === null) return;
  throw new ToolRefusal('This hippo does not serve picked projects yet; leave "project" out.');
}

async function read(ctx: McpCaller, query?: string): Promise<string> {
  const api = mcpApiContext(ctx);
  const now = api.infra.clock();
  const notes = await chat.readChatNotes(api);
  return formatMemories(await chat.showChatNotes(api, notes, query, memoryCostAt(now)), now);
}

async function remember(ctx: McpCaller, app: chat.ChatApp, args: ToolArgs): Promise<string> {
  const content = stringArg(args, 'text', MAX_CONTENT_LEN);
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
      local: { source: `${CHAT_SOURCE_PREFIX}${app.slug}` },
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

async function status(ctx: McpCaller, app: chat.ChatApp): Promise<string> {
  const { length } = await chat.readChatNotes(mcpApiContext(ctx));
  return [
    `App: ${app.slug}`,
    'Notes this app can see:',
    `- notes from chat apps: ${length < chat.CHAT_PLACE_CAP ? length : '5,000 or more'}`,
    ...app.projects.map((p) => `- ${p.name}: not served yet`),
  ].join('\n');
}

/** The run of a tool on the chat list, for a caller that is a chat app. */
export function chatToolRun(name: string, ctx: McpCaller): ToolRun | undefined {
  const app = ctx.chatApp;
  if (!app) return undefined;
  return (args) => {
    refuseProject(args);
    if (name === 'hippo_status') return status(ctx, app);
    if (name === 'hippo_remember') return remember(ctx, app, args);
    return read(
      ctx,
      name === 'hippo_recall' ? stringArg(args, 'query', MAX_CONTENT_LEN) : undefined,
    );
  };
}
