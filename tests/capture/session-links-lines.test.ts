import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { jsonlLines } from '../../src/host/jsonl-lines.js';
import { readTranscriptEvidence } from '../../src/surface/capture/transcript-evidence.js';
import { SessionLinkCollector } from '../../src/surface/capture/session-links.js';
import { createdPullRefs, seenBlockHashes } from '../../src/entry/session-text.js';
import { blockHash } from '../../src/base/util/token-text.js';
import { makeRoot } from '../_helpers/make-root.js';
import { SESSION_LINK_TRANSCRIPTS } from '../_helpers/session-link-transcripts.js';

async function fedFromFile(file: string): Promise<SessionLinkCollector> {
  const collector = new SessionLinkCollector();
  for await (const line of jsonlLines(file)) collector.add(line);
  return collector;
}

describe('the line feeder', () => {
  it('gives the same refs and hashes as the string functions on every shared session-links transcript', async () => {
    const given = SESSION_LINK_TRANSCRIPTS;
    expect(given.length).toBeGreaterThan(80);
    const folder = makeRoot('session-links-lines', { init: false });
    fs.mkdirSync(folder, { recursive: true });
    for (const [i, jsonl] of given.entries()) {
      const file = path.join(folder, `fixture-${i}.jsonl`);
      fs.writeFileSync(file, jsonl);
      const refs = createdPullRefs(jsonl);
      const pairs = seenBlockHashes(jsonl);
      const fed = await fedFromFile(file);
      expect([fed.pullRefs(), fed.seenBlocks()], `fixture ${i}`).toEqual([refs, pairs]);
      expect(await readTranscriptEvidence({ sessionId: `fixture-${i}`, transcriptPath: file }), `fixture ${i}`).toEqual(
        {
          links: refs,
          seen: pairs.map((p) => p.blockHash),
        },
      );
    }
  });
});

describe('seenBlockHashes on hostile hook content', () => {
  const attachment = (content: string): string =>
    `{"type":"user","message":{"role":"user","content":"p"}}\n` +
    `{"type":"attachment","attachment":{"type":"hook_additional_context","hookEvent":"UserPromptSubmit","content":${content}}}\n`;

  it('reads an object whose toString is not a function, and arrays nested 20000 deep, without throwing', () => {
    const deep = `${'['.repeat(20_000)}${']'.repeat(20_000)}`;
    for (const content of ['{"toString":1}', deep, '["a",{"toString":1},7,"b"]']) {
      expect(() => seenBlockHashes(attachment(content))).not.toThrow();
    }
    expect(seenBlockHashes(attachment('{"toString":1}'))).toEqual([
      { promptHash: blockHash('p'), blockHash: blockHash('') },
    ]);
    expect(seenBlockHashes(attachment(deep))).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('') }]);
    expect(seenBlockHashes(attachment('["a",{"toString":1},7,"b"]'))).toEqual([
      { promptHash: blockHash('p'), blockHash: blockHash('a\nb') },
    ]);
  });
});

describe('pull refs from a tool result', () => {
  const created = (url: string): string =>
    `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"gh pr create"}}]}}
` +
    `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":${JSON.stringify(url)}}]}}
`;

  it('keep a host only when it is a plain host name, as the GitHub connector names one', () => {
    expect(createdPullRefs(created('https://GHE.Example.com:8443/acme/api/pull/3'))).toEqual([
      'github://ghe.example.com/acme/api/pull/3',
    ]);
    for (const url of [
      'https://ghe_x.example.com/acme/api/pull/3',
      'https://a,b;c=d.example.com/acme/api/pull/3',
      'https://ex*ample.com/acme/api/pull/3',
      'https://[::1]/acme/api/pull/3',
    ]) {
      expect(createdPullRefs(created(url)), url).toEqual([]);
    }
  });
});
