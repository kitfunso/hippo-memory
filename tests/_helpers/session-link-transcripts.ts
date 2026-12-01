import * as fs from 'node:fs';
import * as path from 'node:path';
import { isJsonString, tryParseJson } from '../../src/base/util/json.js';

const FILE = path.resolve(__dirname, '..', 'fixtures', 'capture', 'session-link-transcripts.json');

export const SHARED_TRANSCRIPT_MAX_CHARS = 4000;

function readTranscripts(): readonly string[] {
  const parsed = tryParseJson(fs.readFileSync(FILE, 'utf8'));
  if (!Array.isArray(parsed) || !parsed.every(isJsonString)) {
    throw new Error(`${FILE}: expected a JSON array of transcript strings`);
  }
  return parsed;
}

export const SESSION_LINK_TRANSCRIPTS: readonly string[] = readTranscripts();
