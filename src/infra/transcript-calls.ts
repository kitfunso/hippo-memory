// Reads the model calls out of a Claude Code transcript, line by line, so a 100 MB file never sits
// in memory.
import { jsonlLines } from '../host/jsonl-lines.js';
import {
  isSyntheticMessage,
  type ApiCall,
  type TranscriptCalls,
} from '../base/session/transcript-calls.js';
import { isJsonString, isJsonObjectLiteral, tryParseJson } from '../base/util/json.js';

export async function readApiCalls(transcriptPath: string): Promise<TranscriptCalls> {
  const calls: ApiCall[] = [];
  const seen = new Set<string>();
  let compactions = 0;
  let malformed = 0;
  for await (const line of jsonlLines(transcriptPath)) {
    if (!line.includes('"usage"') && !line.includes('"compact_boundary"')) continue;
    const entry = tryParseJson(line);
    if (entry === undefined) {
      malformed += 1;
      continue;
    }
    if (!isJsonObjectLiteral(entry) || entry.isSidechain === true) continue;
    if (entry.subtype === 'compact_boundary') {
      compactions += 1;
      continue;
    }
    const message = entry.message;
    if (entry.type !== 'assistant' || !isJsonObjectLiteral(message)) continue;
    if (
      !isJsonObjectLiteral(message.usage) ||
      isSyntheticMessage(message) ||
      !isJsonString(message.id)
    ) {
      continue;
    }
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    const at = isJsonString(entry.timestamp) ? Date.parse(entry.timestamp) : Number.NaN;
    if (!Number.isNaN(at)) calls.push({ at, compactions });
  }
  return { calls, malformed };
}
