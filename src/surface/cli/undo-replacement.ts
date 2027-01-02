// `hippo supersede --undo <id>`.
import * as api from '../../api/index.js';
import { ConflictError, NotFoundError, RejectedValueError } from '../../base/errors/api-errors.js';
import { printAlsoRemoved } from './also-removed.js';
import { cliApiContext } from './api-context.js';
import type { CommandContext } from './flag-values.js';
import { fail } from './exit.js';
import { isInitialized, isGlobalStoreRoot } from '../../host/project-identity.js';
import { cliGlobalRoot } from './cli-global.js';
import { notFoundText, requireInit } from './shared.js';

export async function undoReplacement(command: CommandContext): Promise<void> {
  const { hippoRoot, tenantId, args, flags } = command;
  const [id] = args;
  if (!id || Object.keys(flags).some((flag) => flag !== 'undo')) {
    fail('Usage: hippo supersede --undo <id>, with no other flag. Nothing was changed.');
  }
  requireInit(hippoRoot);
  let done: api.UndoReplacementResult;
  try {
    done = await api.undoReplacement(cliApiContext(hippoRoot, tenantId), id);
  } catch (err) {
    if (err instanceof NotFoundError) fail(await notFoundText(tenantId, id));
    if (err instanceof ConflictError || err instanceof RejectedValueError) {
      fail(`${err.message.replace(/[\r\n]+/g, ' ')} Nothing was changed.`);
    }
    throw err;
  }
  const { oldId, newId } = done;
  console.log(`Took back the replacement of ${oldId} by ${newId}.`);
  if (!isGlobalStoreRoot(hippoRoot) && isInitialized(cliGlobalRoot())) {
    console.log(
      `If ${oldId} was shared with your other projects, share it again: hippo share ${oldId} --force`,
    );
  }
  printAlsoRemoved({ ...done, keptSources: 0 });
}
