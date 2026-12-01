import { readdir } from 'node:fs/promises';
import * as path from 'node:path';
import { jsonlLines } from '../../host/jsonl-lines.js';
import type { SessionEvidence } from '../../api/session-links.js';
import { PATH_UNREADABLE } from '../../base/util/expected-errors.js';
import { errorCode, errorFields, errorMessage, log } from '../../base/util/log.js';
import { SESSION_ID_RE } from '../../base/util/session-id.js';
import { SessionLinkCollector } from './session-links.js';

async function collectFile(file: string, collector: SessionLinkCollector): Promise<void> {
  try {
    for await (const line of jsonlLines(file)) collector.add(line);
  } catch (err) {
    log.debug(`session evidence: ${file} not read: ${errorMessage(err)}`, errorFields(err));
  }
}

async function subagentFiles(transcriptPath: string, sessionId: string): Promise<string[]> {
  if (!SESSION_ID_RE.test(sessionId)) return [];
  const folder = path.join(path.dirname(transcriptPath), sessionId, 'subagents');
  try {
    const entries = await readdir(folder, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => path.join(folder, entry.name))
      .sort();
  } catch (err) {
    if (!PATH_UNREADABLE.some((code) => code === errorCode(err))) {
      log.debug(`session evidence: ${folder} not listed: ${errorMessage(err)}`, errorFields(err));
    }
    return [];
  }
}

export async function readTranscriptEvidence(
  transcriptPath: string,
  sessionId: string,
): Promise<SessionEvidence> {
  const main = new SessionLinkCollector();
  await collectFile(transcriptPath, main);
  const links = new Set(main.pullRefs());
  for (const file of await subagentFiles(transcriptPath, sessionId)) {
    const subagent = new SessionLinkCollector();
    await collectFile(file, subagent);
    for (const ref of subagent.pullRefs()) links.add(ref);
  }
  return { links: [...links], seen: main.seenBlocks().map((block) => block.blockHash) };
}
