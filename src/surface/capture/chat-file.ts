// It asks only whether a name exists, with no file read or file time: the hub has one reader thread.
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  claudeConfigDir,
  claudeHomeIsSet,
  codexHomeDir,
  userHome,
  type Homes,
} from '../../base/util/agent-homes.js';
import { isFileSystemError } from '../../base/util/expected-errors.js';
import { SESSION_ID_RE } from '../../base/util/session-id.js';
import { processHomes } from '../../host/agent-homes.js';
import { copilotTranscriptFor } from './copilot-transcript.js';

/** A folder's entries; one that cannot be read holds nothing. */
function entriesOf(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (isFileSystemError(err)) return [];
    throw err;
  }
}

function inClaude(id: string, { home, env }: Homes): boolean {
  const projects = path.join(claudeConfigDir(home, env), 'projects');
  return entriesOf(projects).some((folder) =>
    fs.existsSync(path.join(projects, folder.name, `${id}.jsonl`)),
  );
}

/** Codex files its chats by date, as `rollout-<time>-<id>.jsonl`; a stored id can be that name. */
function inCodex(id: string, homes: Homes): boolean {
  const stack = [path.join(codexHomeDir(userHome(homes), homes.env), 'sessions')];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    for (const entry of entriesOf(dir)) {
      if (entry.isDirectory()) stack.push(path.join(dir, entry.name));
      else if (entry.name === `${id}.jsonl` || entry.name.endsWith(`-${id}.jsonl`)) return true;
    }
  }
  return false;
}

/** Whether Claude Code, Copilot CLI or Codex hold the file of chat `id`; null when that is not known. */
export function chatFileHere(id: string): boolean | null {
  const homes = processHomes();
  const { env } = homes;
  // Without a set home, the folders would be those of whoever owns this process.
  if (!SESSION_ID_RE.test(id) || !claudeHomeIsSet(env)) return null;
  const homeSet = Boolean(env.HOME || env.USERPROFILE);
  // Codex's tree is the only slow one, so it comes last.
  return (
    inClaude(id, homes) ||
    ((homeSet || Boolean(env.COPILOT_HOME)) && copilotTranscriptFor(id) !== null) ||
    ((homeSet || Boolean(env.CODEX_HOME)) && inCodex(id, homes))
  );
}
