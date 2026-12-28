// What Claude Code's session files say of where a session ran: the folder name it gives a path, and the
// working folders in a transcript.
import * as path from 'node:path';
import { isJsonString, tryParseJson } from './json.js';

const NAME_SLUG_MAX_CHARS = 200;

/**
 * Claude Code's folder name for a path: non-alphanumerics made '-', and a name over 200 characters
 * cut to 200 plus a base-36 hash of the whole path.
 */
export function claudeFolderName(root: string): string {
  const full = path.resolve(root);
  const name = full.replace(/[^a-zA-Z0-9]/g, '-');
  if (name.length <= NAME_SLUG_MAX_CHARS) return name;
  let hash = 0;
  for (let i = 0; i < full.length; i++) hash = ((hash << 5) - hash + full.charCodeAt(i)) | 0;
  return `${name.slice(0, NAME_SLUG_MAX_CHARS)}-${Math.abs(hash).toString(36)}`;
}

/** Each working folder a part of a transcript names, in order. */
export function cwdsIn(transcript: string): string[] {
  return [...transcript.matchAll(/"cwd":\s*"((?:[^"\\\n]|\\.)*)"/g)].flatMap(([, cwd]) => {
    // The match is the body of one JSON string, so parsing it in quotes yields a string; a bad
    // escape is skipped.
    const decoded = tryParseJson(`"${cwd}"`);
    return isJsonString(decoded) ? [decoded] : [];
  });
}
