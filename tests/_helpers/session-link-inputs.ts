import {
  createdPullRefs as createdPullRefsOf,
  seenBlockHashes as seenBlockHashesOf,
  type SeenBlock,
} from '../../src/entry/session-text.js';

export const sessionLinkInputs: string[] = [];

export function createdPullRefs(jsonl: string): string[] {
  sessionLinkInputs.push(jsonl);
  return createdPullRefsOf(jsonl);
}

export function seenBlockHashes(jsonl: string): SeenBlock[] {
  sessionLinkInputs.push(jsonl);
  return seenBlockHashesOf(jsonl);
}
