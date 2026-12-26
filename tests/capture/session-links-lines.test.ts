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

// gh's words, cli/cli pkg/cmd/pr/create/create.go at v2.87.2: "pull request create failed: %w",
// "a pull request for branch %q into branch %q already exists:\n%s", "aborted: you must first push
// the current branch to a remote, or use the --head flag"; a made PR is printed as pr.URL alone.
describe('a create whose call failed later', () => {
  const url = 'https://github.com/o/r/pull/7';
  const refs = (output: string, command = 'gh pr create --fill; npm test', name = 'Bash'): string[] =>
    createdPullRefs(
      [
        { type: 'tool_use', id: 't', name, input: { command } },
        { type: 'tool_result', tool_use_id: 't', is_error: true, content: output },
      ]
        .map((block) => JSON.stringify({ message: { content: [block] } }))
        .join('\n'),
    );

  it('links the pull request printed alone on its line', () => {
    expect(refs(`Exit code 1\n${url}\r\nnpm test: 2 tests red`)).toHaveLength(1);
  });

  it('links nothing when a second gh run may have printed the address', () => {
    const output = `Exit code 1\n${url}\ncould not add label: 'nope' not found`;
    expect(refs(output, 'gh pr edit 7 --add-label x; gh pr create --fill --label nope')).toEqual([]);
  });

  it('counts a gh run that PowerShell puts straight into a variable', () => {
    const run = (command: string) => refs(`Exit code 1\n${url}`, command, 'PowerShell');
    expect(run('$pr=gh pr create --fill; npm test')).toHaveLength(1);
    expect(run('gh pr create --fill; $old=gh pr view 7')).toEqual([]);
  });

  it('links nothing when a person refused the call and wrote the address', () => {
    const refusal = "The user doesn't want to proceed with this tool use. The user said:";
    expect(refs(`${refusal}\n${url}`)).toEqual([]);
  });

  it.each([
    ['a failed create', `pull request create failed: HTTP 401\n${url}`],
    ['an existing PR', `a pull request for branch "a" into branch "main" already exists:\n${url}`],
    ['an address inside other text', `see ${url} for details`],
    ['a comment address', `${url}#issuecomment-1`],
    ['more addresses than creates', `${url}\nhttps://github.com/o/r/pull/8`],
  ])('links nothing for %s', (_name, output) => {
    expect(refs(`Exit code 1\n${output}`)).toEqual([]);
  });
});
