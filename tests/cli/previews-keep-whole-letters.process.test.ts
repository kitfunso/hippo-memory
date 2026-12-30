// A shortened text ends after a whole letter. An emoji is two UTF-16 units, so a cut by units can leave one half,
// which a terminal prints as a question mark and a store keeps as a broken letter.
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import type { Llm, LlmReply } from '../../src/base/ports/llm.js';
import { errorFields, formatFields } from '../../src/base/util/log.js';
import { agentAuthor } from '../../src/base/records/card.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { clusterFacts } from '../../src/domain/consolidate/dag.js';
import { deriveGraph } from '../../src/domain/graph/extract.js';
import { captureError } from '../../src/domain/learn/autolearn.js';
import { previewHeadline } from '../../src/domain/learn/invalidation.js';
import { anthropicLlm } from '../../src/infra/anthropic-llm.js';
import { claudeCodeLlm } from '../../src/infra/claude-code-llm.js';
import { resolveEmbeddingProvider } from '../../src/infra/embedding-provider.js';
import { httpOver } from '../../src/infra/http.js';
import { judgeOver } from '../../src/infra/judgment.js';
import { realGitHubFetcher } from '../../src/surface/connectors/github/octokit-client.js';
import { askLoopback } from '../../src/surface/http/loopback-http.js';
import { renderGraphHtml } from '../../src/surface/cli/graph-page.js';
import { parseParkedPayload } from '../../src/surface/cli/github.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
import { fakeClaudeAnswers, fakeClaudeOnPath } from '../_helpers/fake-claude.js';
import { makeStore } from '../_helpers/make-root.js';
import { refineOne } from '../_helpers/refine-one.js';
import { runCliAs } from '../_helpers/run-cli-as.js';
import { sessionPerTest } from '../_helpers/session-per-test.js';

const { writeEntry } = sessionPerTest();
const EMOJI = '\u{1F99B}';

let base = '';
let root = '';

beforeEach(() => {
  ({ base, root } = makeStore('whole-letters', { config: { embeddings: { enabled: false } } }));
  vi.stubEnv('HIPPO_HOME', join(base, 'global'));
  vi.stubEnv('HIPPO_SKIP_AUTO_INTEGRATIONS', '1');
  vi.stubEnv('HIPPO_SKIP_SCHEDULE', '1');
});

async function hippo(args: readonly string[]): Promise<string> {
  const { stdout, stderr } = await runCliAs(args, { cwd: base, env: { ...process.env } });
  return stdout + stderr;
}

const put = (content: string, fields: Partial<MemoryEntry> = {}): void =>
  writeEntry(root, { ...createMemory(content), ...fields });
const file = (name: string, text: string): string => {
  writeFileSync(join(base, name), text);
  return join(base, name);
};
// JSON shows half a letter as an escape.
const unescaped = (said: string): string =>
  said.replaceAll(/\\u(d[89a-f][0-9a-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
const ASKED = { prompt: 'cedar', maxTokens: 10 };
const failed = (reply: LlmReply): string => unescaped(JSON.stringify(reply));
const refusing = (text: string): typeof fetch => vi.fn(async () => new Response(text, { status: 400 }));
const rejected = (call: Promise<unknown>): Promise<string> => call.then(() => 'no error', String);
const thrown = (run: () => JsonValue): string => {
  try {
    return String(run());
  } catch (error) {
    return String(error);
  }
};

// The command's own output passes through whole, so only hippo's line counts.
const learned = (output: string): string => /learned from failure: .*/.exec(output)![0];
const failure = (stderr: string): string =>
  captureError({ command: 'alder', exitCode: 1, stderr }, undefined, new Date()).content;

/** Each place that shows or keeps the start of a text, and how a user gets there with that text. */
const PLACES: ReadonlyArray<[string, (text: string) => string | Promise<string>]> = [
  ['hippo explain', (text) => (put(text), hippo(['explain', 'kettle']))],
  ['hippo share --auto --dry-run', (text) => (put(text), hippo(['share', '--auto', '--dry-run', '--min-score', '0']))],
  [
    'hippo watch',
    async (text) =>
      learned(
        await hippo([
          'watch',
          '--',
          process.execPath,
          '-e',
          `console.error(${JSON.stringify(`error ${text}`)}); process.exitCode = 2`,
        ]),
      ),
  ],
  ['hippo dag, a summary', (text) => (put(text, { id: 'm_top', dagLevel: 2 }), hippo(['dag']))],
  [
    'hippo dag, a fact',
    (text) => {
      put('kettle', { id: 'm_top', dagLevel: 2 });
      put(text, { id: 'm_low', dagLevel: 1, dagParentId: 'm_top' });
      return hippo(['dag']);
    },
  ],
  [
    'hippo assemble',
    (text) => (put(text, { kind: 'raw', sourceSessionId: 's1' }), hippo(['assemble', '--session', 's1'])),
  ],
  ['hippo import --dry-run', (text) => hippo(['import', '--markdown', file('notes.md', `- ${text}\n`), '--dry-run'])],
  ['hippo dedup --dry-run', (text) => (put(text), put(`${text}\n`), hippo(['dedup', '--dry-run']))],
  [
    'hippo eval',
    (text) => {
      put('birch');
      return hippo([
        'eval',
        file('corpus.json', JSON.stringify({ cases: [{ id: 'c1', query: text, expectedIds: ['m_none'] }] })),
      ]);
    },
  ],
  [
    'hippo capture --dry-run, a kept item',
    async (text) => {
      const said = `We decided to ${[...text].slice(0, 100).join('')}`;
      await hippo(['capture', '--file', file('talk.txt', said)]);
      return await hippo(['capture', '--file', join(base, 'talk.txt'), '--dry-run']);
    },
  ],
  [
    'hippo capture --dry-run, a refused item',
    async (text) => {
      const said = `We decided to ${[...text].slice(0, 100).join('')}`;
      await hippo(['capture', '--file', file('talk.txt', said)]);
      const id = /mem_\w+/.exec(await hippo(['explain', 'kettle']))![0];
      await hippo(['reject', id, '--reason', 'wrong']);
      return await hippo(['capture', '--file', join(base, 'talk.txt'), '--dry-run']);
    },
  ],
  [
    'hippo sleep, a merge',
    async (text) => {
      // The heading of a merge takes all but four letters of its preview.
      const start = [...text.replace(/^kettle(,?) /, '$1')].slice(0, 20).join('');
      for (const end of ['one', 'two']) put(`${start} the cedar gate opens at nine and closes at ten ${end}`);
      return await hippo(['sleep', '--dry-run']);
    },
  ],
  [
    'the graph page',
    (text) =>
      renderGraphHtml({
        // SAFETY: the page reads only these fields of a node.
        nodes: [{ id: 1, type: 'decision', name: text }] as never,
        edges: [],
        truncated: false,
      }).match(/<text[^>]*>([^<]*)<\/text>/)![1]!,
  ],
  ['a parked GitHub payload', (text) => unescaped(/starts with .*/.exec(thrown(() => parseParkedPayload(text)))![0])],
  [
    'the refine prompt',
    async (text) => {
      let sent = '';
      const llm: Llm = { send: async ({ prompt }) => ((sent = prompt), { ok: true, text: 'Cedar.' }) };
      await refineOne('kettle', [createMemory(text)], { llm });
      return sent;
    },
  ],
  ['the headline of a row to weaken', (text) => previewHeadline(createMemory(text))],
  ['the label of a group of facts', (text) => clusterFacts([1, 2, 3].map(() => createMemory(text)))[0]!.label],
  [
    'a name in the graph',
    (text) =>
      deriveGraph([
        {
          entityType: 'decision',
          rows: [{ entityType: 'decision', e2Id: 1, name: text, searchText: text, memoryId: null, supersededBy: null }],
          hitCap: false,
        },
      ]).entities[0]!.name,
  ],
  ['the end of a failed command', (text) => failure(`cedar ${text}${text[6]}`)],
  ['the first error of a failed command', (text) => failure(`Error:${text[6]} ${text}${'birch '.repeat(900)}`)],
  ['the name that signs a comment', (text) => agentAuthor(text)],
  ['a thrown text in the log', (text) => unescaped(formatFields(errorFields(text)))],
  [
    'a refusal of the model API',
    async (text) => {
      const llm = anthropicLlm({ apiKey: 'made-up', fetcher: refusing(text) });
      return failed(await llm.send(ASKED));
    },
  ],
  [
    'an error of the claude command',
    async (text) => {
      fakeClaudeOnPath(base);
      fakeClaudeAnswers(base, { stderr: text, exit: 1 });
      return failed(await claudeCodeLlm({ system: 'cedar', cwd: base }).send(ASKED));
    },
  ],
  [
    'a refusal of the judge',
    async (text) => {
      const seen = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      await judgeOver([text], { apiKey: 'made-up', http: httpOver(refusing(text)) });
      const said = seen.mock.calls.flat().join(' ');
      seen.mockRestore();
      return unescaped(said);
    },
  ],
  [
    'a refusal of the embedding API',
    (text) => {
      vi.stubEnv('OPENAI_API_KEY', 'made-up');
      vi.stubGlobal('fetch', refusing(text));
      return rejected(
        resolveEmbeddingProvider({ enabled: true, hybridWeight: 1, provider: 'openai', model: 'm' }).embed(['cedar']),
      );
    },
  ],
  [
    'a refusal of GitHub',
    (text) => {
      vi.stubGlobal('fetch', refusing(text));
      return rejected(realGitHubFetcher({ url: 'https://api.github.com/repos/alder/birch/issues', token: 'made-up' }));
    },
  ],
  [
    'a refusal of the hippo server',
    async (text) => {
      const server = createServer((_, res) => res.writeHead(500).end(text)).listen(0, '127.0.0.1');
      await once(server, 'listening');
      // SAFETY: a server on a TCP port has an AddressInfo.
      const { port } = server.address() as AddressInfo;
      const limits = { key: undefined, body: {}, timeoutMs: 5000 };
      return await rejected(askLoopback(`http://127.0.0.1:${port}`, '/v1/cedar', limits)).finally(() => server.close());
    },
  ],
  [
    'a log line in the support bundle',
    async (text) => {
      mkdirSync(join(base, '.hippo', 'logs'), { recursive: true });
      file('.hippo/logs/cedar.log', `${'a'.repeat(1000)}${text}\n`);
      vi.stubEnv('HOME', base);
      vi.stubEnv('USERPROFILE', base);
      const out = join(base, `bundle-${text.length}.json`);
      await hippo(['support-bundle', '--include-logs', '--out', out]);
      return JSON.parse(readFileSync(out, 'utf8')).logs.tails['cedar.log'].join('\n');
    },
  ],
];

describe('a shortened text holds whole letters', () => {
  it.each(PLACES)('%s', async (_place, show) => {
    for (const pad of ['', ',']) {
      const text = `kettle${pad} ${EMOJI.repeat(700)}`;
      const shown = await show(text);
      expect(shown, shown.slice(0, 900)).toContain(EMOJI);
      expect(shown).not.toContain(EMOJI.repeat(700));
      expect(shown, JSON.stringify(shown).slice(0, 600)).not.toMatch(/\p{Surrogate}/u);
      ({ base, root } = makeStore('whole-letters', { config: { embeddings: { enabled: false } } }));
      vi.stubEnv('HIPPO_HOME', join(base, 'global'));
    }
  });
});
