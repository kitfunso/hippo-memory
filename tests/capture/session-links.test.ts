import { describe, expect, it } from 'vitest';
import { createDeliveryRecorder } from '../../src/api/delivery/delivery-recorder.js';
import type { Ledger } from '../../src/base/ports/store.js';
import type { JsonObject, JsonValue } from '../../src/base/util/json.js';
import { blockHash } from '../../src/base/util/token-text.js';
import { createdPullRefs, githubArtifactRef, seenBlockHashes } from '../../src/entry/session-text.js';
import { parseGitHubEnterpriseUrl } from '../../src/surface/connectors/github/site.js';

const NOT_JSON = 'not json\n{"truncated":\n';

const jsonl = (...lines: readonly JsonValue[]): string => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';

const bashCall = (id: string, command: string, name = 'Bash'): JsonValue => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: { command } }] },
});

const toolResult = (id: string, content: JsonValue, isError?: boolean): JsonValue => {
  const block: JsonObject = { type: 'tool_result', tool_use_id: id, content };
  if (isError !== undefined) block.is_error = isError;
  return { type: 'user', message: { role: 'user', content: [block] } };
};

const assistantText = (text: string): JsonValue => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

const prompt = (content: JsonValue, extra: JsonObject = {}): JsonValue => ({
  type: 'user',
  message: { role: 'user', content },
  ...extra,
});

const attachment = (hookEvent: string, content: JsonValue, type = 'hook_additional_context'): JsonValue => ({
  type: 'attachment',
  attachment: { type, hookEvent, content },
});

describe('createdPullRefs', () => {
  it('gives the ref of the pull a successful gh pr create printed', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --title "x" --body "y"'),
        toolResult('t1', 'https://github.com/acme/api/pull/42\n'),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/42']);
    expect(refs).toEqual([githubArtifactRef('acme/api', { kind: 'pull', number: 42 }, undefined)]);
  });

  it('keeps a GHES host in the ref', () => {
    const refs = createdPullRefs(
      jsonl(bashCall('t1', 'gh pr create --fill'), toolResult('t1', 'https://ghe.example.com/acme/api/pull/7')),
    );
    expect(refs).toEqual(['github://ghe.example.com/acme/api/pull/7']);
    expect(refs).toEqual([githubArtifactRef('acme/api', { kind: 'pull', number: 7 }, 'ghe.example.com')]);
  });

  it('names a GHES host the way the connector does, lowercased and without its port', () => {
    const site = parseGitHubEnterpriseUrl('https://ghe.example.com:8443');
    const connectorRef = githubArtifactRef('o/r', { kind: 'pull', number: 7 }, site.host);
    for (const url of [
      'https://ghe.example.com:8443/o/r/pull/7',
      'https://GHE.Example.com/o/r/pull/7',
      'https://ghe.example.com:443/o/r/pull/7',
    ]) {
      const refs = createdPullRefs(jsonl(bashCall('t1', 'gh pr create'), toolResult('t1', url)));
      expect(refs).toEqual([connectorRef]);
    }
    expect(connectorRef).toBe('github://ghe.example.com/o/r/pull/7');
  });

  it('gives the same ref for github.com with and without a port', () => {
    const refs = createdPullRefs(
      jsonl(bashCall('t1', 'gh pr create'), toolResult('t1', 'https://github.com:443/acme/api/pull/42')),
    );
    expect(refs).toEqual(['github://acme/api/pull/42']);
  });

  it('counts a call when one shell segment starts with gh pr create', () => {
    for (const command of [
      'cd /repo && gh pr create --fill',
      'git push || true; gh pr create --fill',
      'git push\n  gh pr create --fill',
      'gh pr create --fill | tee out.txt',
      '  gh   pr   create',
    ]) {
      const refs = createdPullRefs(
        jsonl(bashCall('t1', command), toolResult('t1', 'https://github.com/acme/api/pull/42')),
      );
      expect(refs, command).toEqual(['github://acme/api/pull/42']);
    }
  });

  it('gives nothing for a call that only names gh pr create', () => {
    for (const command of [
      'echo "run gh pr create"',
      'echo gh pr create',
      'git commit -m "docs: say gh pr create"',
      'gh pr view 42 # gh pr create',
      'gh pr created',
    ]) {
      const refs = createdPullRefs(
        jsonl(bashCall('t1', command), toolResult('t1', 'https://github.com/acme/api/pull/42')),
      );
      expect(refs, command).toEqual([]);
    }
  });

  it('counts a PowerShell call the same way', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill', 'PowerShell'),
        toolResult('t1', 'https://github.com/acme/api/pull/42'),
        bashCall('t2', 'echo "run gh pr create"', 'PowerShell'),
        toolResult('t2', 'https://github.com/acme/api/pull/43'),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/42']);
  });

  it('gives nothing when gh says the pull request already exists', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill'),
        toolResult(
          't1',
          'a pull request for branch "x" into branch "main" already exists:\nhttps://github.com/acme/api/pull/42',
          false,
        ),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing when the result holds two pull URLs', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill && gh pr view 12'),
        toolResult('t1', 'https://github.com/acme/api/pull/42\nhttps://github.com/acme/api/pull/12'),
        bashCall('t2', 'gh pr create --fill'),
        toolResult('t2', 'https://github.com/acme/api/pull/42\nhttps://github.com/acme/web/pull/42'),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing for a pull URL that only appears in text', () => {
    const refs = createdPullRefs(
      jsonl(
        prompt('see https://github.com/acme/api/pull/42 and run gh pr create'),
        assistantText('I will run gh pr create; the result is https://github.com/acme/api/pull/43'),
        bashCall('t1', 'echo done'),
        toolResult('t1', 'done'),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing for a failed gh pr create', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill'),
        toolResult(
          't1',
          'a pull request for branch "x" into branch "main" already exists:\nhttps://github.com/acme/api/pull/42',
          true,
        ),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing for a pull URL printed by another command', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr view 42 --json url'),
        toolResult('t1', 'https://github.com/acme/api/pull/42'),
        bashCall('t2', 'gh pr list'),
        toolResult('t2', 'https://github.com/acme/api/pull/41'),
      ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing when the command is not a Bash call', () => {
    const refs = createdPullRefs(
      jsonl(bashCall('t1', 'gh pr create --fill', 'Task'), toolResult('t1', 'https://github.com/acme/api/pull/42')),
    );
    expect(refs).toEqual([]);
  });

  it('pairs a result with its call by tool_use_id', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill'),
        bashCall('t2', 'ls'),
        toolResult('t2', 'https://github.com/acme/api/pull/99'),
        toolResult('t1', 'https://github.com/acme/api/pull/42'),
        toolResult('t3', 'https://github.com/acme/api/pull/100'),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/42']);
  });

  it('reads a result held as text blocks', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'cd /repo && gh pr create --fill'),
        toolResult('t1', [
          { type: 'text', text: 'Creating pull request' },
          { type: 'text', text: 'https://github.com/acme/api/pull/5' },
        ]),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/5']);
  });

  it('collapses duplicates to one ref and keeps first-seen order', () => {
    const refs = createdPullRefs(
      jsonl(
        bashCall('t1', 'gh pr create --fill'),
        toolResult('t1', 'https://github.com/acme/api/pull/42\nhttps://github.com/acme/api/pull/42'),
        bashCall('t2', 'gh pr create --fill'),
        toolResult('t2', 'https://github.com/acme/web/pull/9'),
        bashCall('t3', 'gh pr create --fill'),
        toolResult('t3', 'https://github.com/acme/api/pull/42'),
      ),
    );
    expect(refs).toEqual(['github://acme/api/pull/42', 'github://acme/web/pull/9']);
  });

  it('skips lines that are not JSON objects and results with no pull URL', () => {
    const refs = createdPullRefs(
      NOT_JSON +
        jsonl(
          [1, 2],
          null,
          bashCall('t1', 'gh pr create --fill'),
          toolResult('t1', 'error: no commits between main and x'),
          bashCall('t2', 'gh pr create --fill'),
          toolResult('t2', 'https://github.com/acme/api/issues/3'),
        ),
    );
    expect(refs).toEqual([]);
  });

  it('gives nothing for an empty transcript', () => {
    expect(createdPullRefs('')).toEqual([]);
  });
});

describe('seenBlockHashes', () => {
  it('pairs each UserPromptSubmit attachment with the prompt it fired under', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('first prompt'),
        attachment('UserPromptSubmit', ['block one']),
        prompt('second prompt'),
        attachment('UserPromptSubmit', ['block two']),
      ),
    );
    expect(pairs).toEqual([
      { promptHash: blockHash('first prompt'), blockHash: blockHash('block one') },
      { promptHash: blockHash('second prompt'), blockHash: blockHash('block two') },
    ]);
  });

  it('hashes a content array the way the transcript reader joins it', () => {
    const pairs = seenBlockHashes(jsonl(prompt('p'), attachment('UserPromptSubmit', ['line a', 'line b'])));
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('line a\nline b') }]);
  });

  it('hashes a string content as is', () => {
    const pairs = seenBlockHashes(jsonl(prompt('p'), attachment('UserPromptSubmit', 'plain block')));
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('plain block') }]);
  });

  it('ignores attachments from any other hook event', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('p'),
        attachment('SessionStart', ['start block']),
        attachment('PostToolUse', ['tool block']),
        attachment('PreCompact', ['compact block']),
        attachment('UserPromptSubmit', ['kept block']),
        attachment('UserPromptSubmit', ['not a hook attachment'], 'queued_command'),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('kept block') }]);
  });

  it('gives two identical blocks in two turns as two pairs, in order', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('turn one'),
        attachment('UserPromptSubmit', ['same block']),
        prompt('turn two'),
        attachment('UserPromptSubmit', ['same block']),
      ),
    );
    expect(pairs).toEqual([
      { promptHash: blockHash('turn one'), blockHash: blockHash('same block') },
      { promptHash: blockHash('turn two'), blockHash: blockHash('same block') },
    ]);
  });

  it('gives two attachments under one prompt as two pairs with that prompt', () => {
    const pairs = seenBlockHashes(
      jsonl(prompt('p'), attachment('UserPromptSubmit', ['a']), attachment('UserPromptSubmit', ['b'])),
    );
    expect(pairs.map((p) => p.promptHash)).toEqual([blockHash('p'), blockHash('p')]);
    expect(pairs.map((p) => p.blockHash)).toEqual([blockHash('a'), blockHash('b')]);
  });

  it('drops an attachment that has no prompt before it', () => {
    const pairs = seenBlockHashes(
      jsonl(attachment('UserPromptSubmit', ['orphan']), prompt('p'), attachment('UserPromptSubmit', ['x'])),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('x') }]);
  });

  it('does not take a meta line, a compact summary or a tool result as the prompt', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('real prompt'),
        prompt('meta text', { isMeta: true }),
        prompt('summary text', { isCompactSummary: true }),
        toolResult('t1', 'output'),
        attachment('UserPromptSubmit', ['b']),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('real prompt'), blockHash: blockHash('b') }]);
  });

  it('joins the text blocks of a block prompt with a newline', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt([
          { type: 'text', text: 'part one' },
          { type: 'image', source: {} },
          { type: 'text', text: 'part two' },
        ]),
        attachment('UserPromptSubmit', ['b']),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('part one\npart two'), blockHash: blockHash('b') }]);
  });

  it('pairs an attachment with a queued prompt', () => {
    const pairs = seenBlockHashes(
      jsonl(
        prompt('first'),
        { type: 'attachment', attachment: { type: 'queued_command', prompt: 'queued prompt' } },
        attachment('UserPromptSubmit', ['b']),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('queued prompt'), blockHash: blockHash('b') }]);
  });

  it('skips lines that are not JSON objects', () => {
    const pairs = seenBlockHashes(NOT_JSON + jsonl([], prompt('p'), attachment('UserPromptSubmit', ['b'])));
    expect(pairs).toEqual([{ promptHash: blockHash('p'), blockHash: blockHash('b') }]);
  });

  it('gives nothing for an empty transcript', () => {
    expect(seenBlockHashes('')).toEqual([]);
  });

  it('matches the ledger block hash for an image prompt whose saved text differs from the hook prompt', () => {
    const BLOCK = '## Memory\n- a rule the agent was sent\n';
    const rec = createDeliveryRecorder({
      now: new Date('2026-11-30T00:00:00Z'),
      // SAFETY: takeEvent builds the row from the payload and never calls the ledger.
      ledger: {} as Ledger,
      storeHash: 'aaaaaaaaaaaaaaaa',
      writeStore: 'local',
      tenantId: 'default',
      stdinText: JSON.stringify({
        session_id: 's1',
        prompt: '[Image #1] what is in this screenshot',
        hook_event_name: 'UserPromptSubmit',
      }),
    });
    rec.delivered({ state: 'sent', emittedText: BLOCK });
    const event = rec.takeEvent();
    expect(event).not.toBeNull();

    const pairs = seenBlockHashes(
      jsonl(
        prompt([
          { type: 'text', text: 'what is in this screenshot' },
          { type: 'image', source: {} },
        ]),
        attachment('UserPromptSubmit', [BLOCK]),
      ),
    );
    expect(pairs).toEqual([{ promptHash: blockHash('what is in this screenshot'), blockHash: event!.emittedHash }]);
    expect(pairs[0].promptHash).not.toBe(event!.promptHash);
    expect(event!.emittedHash).not.toBeNull();
  });

  it('matches the hashes the delivery ledger stores for the same prompt and block text', () => {
    const PROMPT = '  how should the rollback plan work?\nthen answer  ';
    const BLOCK = '## Memory\n- a rule the agent was sent\n';
    const rec = createDeliveryRecorder({
      now: new Date('2026-11-30T00:00:00Z'),
      // SAFETY: takeEvent builds the row from the payload and never calls the ledger.
      ledger: {} as Ledger,
      storeHash: 'aaaaaaaaaaaaaaaa',
      writeStore: 'local',
      tenantId: 'default',
      stdinText: JSON.stringify({
        session_id: 's1',
        prompt: PROMPT,
        hook_event_name: 'UserPromptSubmit',
      }),
    });
    rec.delivered({ state: 'sent', emittedText: BLOCK });
    const event = rec.takeEvent();
    expect(event).not.toBeNull();

    const pairs = seenBlockHashes(jsonl(prompt(PROMPT), attachment('UserPromptSubmit', [BLOCK])));
    expect(pairs).toEqual([{ promptHash: event!.promptHash, blockHash: event!.emittedHash }]);
    expect(event!.promptHash).not.toBeNull();
    expect(event!.emittedHash).not.toBeNull();
  });
});
