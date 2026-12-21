// The `hippo ask` verb: an agent puts a question to Keith on the board; main() loads it lazily from
// the command table. No subcommand answers an ask: only the board's answer route does.

import { cliStore } from './api-context.js';
import { isAskKind, type Ask } from '../../base/records/ask.js';
import { MAX_LIST_LIMIT } from '../../base/util/limits.js';
import { errorMessage } from '../../base/util/log.js';
import { printJsonList } from './json-list.js';
import { type CommandContext, boolFlag, repeatedFlag, stringFlagOrExit } from './flag-values.js';
import { requireInit } from './shared.js';
import { cliGlobalRoot } from './cli-global.js';
import { fail } from './exit.js';

const ASK_USAGE =
  'hippo ask create --kind <choice|text|gpu> --question "..." --session <id> --session-name <name> ' +
  '[--context "..."] [--option <label>... --pick <label>] [--yes-line "..."] [--card <id>] [--json]';
const LIST_USAGE = 'hippo ask list [--session <id>] [--json]';

async function askCreate(hippoRoot: string, tenantId: string, { flags }: CommandContext) {
  const kind = stringFlagOrExit(flags, 'kind') ?? '';
  const question = stringFlagOrExit(flags, 'question') ?? '';
  const sessionId = stringFlagOrExit(flags, 'session') ?? '';
  const sessionName = stringFlagOrExit(flags, 'session-name') ?? '';
  if (!isAskKind(kind) || !question || !sessionId || !sessionName) fail(`Usage: ${ASK_USAGE}`);
  let ask: Ask;
  try {
    ask = await cliStore(hippoRoot).asks.create(tenantId, {
      kind,
      question,
      sessionId,
      sessionName,
      context: stringFlagOrExit(flags, 'context'),
      options: repeatedFlag(flags, 'option'),
      pick: stringFlagOrExit(flags, 'pick'),
      yesLine: stringFlagOrExit(flags, 'yes-line'),
      cardId: stringFlagOrExit(flags, 'card'),
    });
  } catch (error) {
    fail(errorMessage(error));
  }
  console.log(boolFlag(flags, 'json') ? JSON.stringify(ask, null, 2) : `Created ask ${ask.id}`);
}

async function* onePage<T>(items: readonly T[]): AsyncGenerator<readonly T[]> {
  yield items;
}

async function askList(hippoRoot: string, tenantId: string, { flags }: CommandContext) {
  const sessionId = stringFlagOrExit(flags, 'session');
  const asks = await cliStore(hippoRoot).asks.listOpen(tenantId, {
    sessionId,
    limit: MAX_LIST_LIMIT,
  });
  if (boolFlag(flags, 'json')) {
    await printJsonList('asks', onePage(asks));
    return;
  }
  for (const ask of asks) {
    console.log(`${ask.id}\t${ask.status}\t${ask.kind}\t${ask.sessionName}\t${ask.question}`);
  }
  if (asks.length === 0) console.log('No open asks.');
}

/** Runs `hippo ask <create|list>`, on the global store under --global. */
export function handleAsk(ctx: CommandContext): Promise<void> {
  const root = boolFlag(ctx.flags, 'global') ? cliGlobalRoot() : ctx.hippoRoot;
  requireInit(root);
  const sub = ctx.args[0];
  if (sub === 'create') return askCreate(root, ctx.tenantId, ctx);
  if (sub === 'list') return askList(root, ctx.tenantId, ctx);
  return fail(`Usage: ${ASK_USAGE}\n       ${LIST_USAGE}`);
}
