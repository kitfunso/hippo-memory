// Start the detached import before asking for a guard so a failed request never costs an import.
import { isClaudeMemoryNote } from '../../../api/agent-memories.js';
import { isJsonObjectLiteral, isJsonString, tryParseJson } from '../../../base/util/json.js';
import { errorFields, errorMessage, log } from '../../../base/util/log.js';
import { processHomes } from '../../../host/agent-homes.js';
import { defaultNoteWrittenLogPath } from '../../hooks-install/rules/shared.js';
import { readHookStdin } from '../stdin.js';
import { type CommandContext, stringFlag } from '../flag-values.js';
import { startNoteImport } from './note-import-worker.js';
import { cliMachine } from '../api-context.js';

/** What a Write or Edit payload names: the file written and the session it came from. */
interface WrittenFile {
  readonly file: string;
  readonly transcriptPath: string;
  readonly cwd: string | null;
}

function writtenFile(text: string | undefined): WrittenFile | null {
  const payload = tryParseJson((text ?? '').trim());
  if (!isJsonObjectLiteral(payload)) return null;
  const input = payload.tool_input;
  const file = isJsonObjectLiteral(input) ? input.file_path : undefined;
  const { transcript_path: transcriptPath, cwd } = payload;
  if (!isJsonString(file) || !isJsonString(transcriptPath)) return null;
  return { file: file.replaceAll('\\', '/'), transcriptPath, cwd: isJsonString(cwd) ? cwd : null };
}

/** Every path exits 0, so a failure never blocks the session. */
export async function handleNoteWritten(context: CommandContext): Promise<void> {
  try {
    const { text } = await readHookStdin();
    const written = writtenFile(text);
    if (written === null || !isClaudeMemoryNote(written.file, cliMachine())) return;
    startNoteImport({
      from: 'note-written',
      transcriptPath: written.transcriptPath,
      cwd: written.cwd,
      logFile: stringFlag(context.flags, 'log-file') ?? defaultNoteWrittenLogPath(processHomes()),
    });
    const { requestFor } = await import('./guard-request.js');
    await requestFor(written.file, written.transcriptPath, text, context);
  } catch (err) {
    log.warn(`note-written skipped: ${errorMessage(err)}`, errorFields(err));
  }
}
