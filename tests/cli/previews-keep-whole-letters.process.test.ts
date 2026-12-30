// A shortened text ends after a whole letter. An emoji is two UTF-16 units, so a cut by units can leave one half,
// which a terminal prints as a question mark and a store keeps as a broken letter.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JsonValue } from '../../src/base/util/json.js';
import type { Llm } from '../../src/base/ports/llm.js';
import { agentAuthor } from '../../src/base/records/card.js';
import type { MemoryEntry } from '../../src/base/memory/entry.js';
import { clusterFacts } from '../../src/domain/consolidate/dag.js';
import { deriveGraph } from '../../src/domain/graph/extract.js';
import { captureError } from '../../src/domain/learn/autolearn.js';
import { previewHeadline } from '../../src/domain/learn/invalidation.js';
import { renderGraphHtml } from '../../src/surface/cli/graph-page.js';
import { parseParkedPayload } from '../../src/surface/cli/github.js';
import { createMemory } from '../_helpers/default-half-life-memory.js';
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
  [
    'a parked GitHub payload',
    (text) =>
      /starts with .*/
        .exec(thrown(() => parseParkedPayload(text)))![0]
        .replaceAll(/\\u(d[89a-f][0-9a-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))),
  ],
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
