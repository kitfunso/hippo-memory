// Site copy and claims, edited here and not in components. Sources sit beside each number or in the
// copy deck of 12 Nov 2026. The retracted "78% -> 14%" magnitude (docs/RETRACTION.md) stays out under any name.

import pkg from '../../../package.json';
import hooks from '../data/hook-counts.json'; // Written by scripts/sync-version.mjs at each release.
import { REPO, readmeComparison, readmeFaq } from './readme';

export { REPO };

// The sync check keeps these two README-shared lines on the site; they postdate the Sep 28 wording.
export const enterprise = {
  availability: 'The team edition runs on your own servers and is open for a free 7-day pilot.',
  pilotUrl: 'https://buy.hippo-memory.com/pilot',
  pilotTermsUrl: 'https://buy.hippo-memory.com/pilot/terms',
  buyUrl: 'https://buy.hippo-memory.com/buy',
  turnstileSiteKey: '0x4AAAAAAGu-JZiXhYS3YxQs',
} as const;

// The main result, rounds 6 and 7 together, in one sentence (owner, 30 Dec 2026). Never call the first rate "built-in memory alone": hippo was installed in both arms.
const twoRounds = (counts: string) =>
  `On 29 repositories, Claude Code with Opus 5.5 repeated a corrected mistake 27 times in 100 with hippo's saving off and 17 times with it on${counts}. Its built-in memory was on in both.`;
export const mainResult = twoRounds('');
export const mainResultExact = twoRounds(', over Rounds 6 and 7 together (79 and 49 of 296 matched tries)');

export const site = {
  name: 'hippo',
  pkg: 'hippo-memory',
  version: pkg.version, // Build-source version; publication is verified separately.
  hooks,
  positioning: pkg.description,
  title: 'hippo: open-source memory for Claude Code, Codex and Cursor',
  // The default meta description and the JSON-LD description; package.json's line ships with npm releases.
  description:
    "Open-source memory for coding agents. In our own test on 29 repositories, Claude Code repeated a corrected mistake 27 times in 100 with hippo's saving off and 17 times with it on.",
  tagline: {
    lead: 'Your corrections, remembered by',
    accent: 'Claude Code, Codex and Cursor',
    summary:
      `Hippo is open-source memory that runs on your machine and gives the rules it captured back to the agent when a new session starts. ${mainResult}`,
  },
  installCmd: 'npm install -g hippo-memory',
  // A floor stays true as the suite grows; check-readme-sync.mjs holds README and llms.txt to it.
  tests: '3,500+',
  links: {
    repo: REPO,
    npm: 'https://www.npmjs.com/package/hippo-memory',
    docs: `${REPO}#readme`,
    jevEval: `${REPO}/blob/master/docs/evals/2026-09-19-jev-reranker.md`,
    z0Round3: `${REPO}/blob/master/docs/evals/2026-11-08-z0-round3-result.md`,
    z0Round4: `${REPO}/blob/master/docs/evals/2026-12-09-z0-round4-result.md`,
    z0Round5: `${REPO}/blob/master/docs/evals/2026-12-20-z0-round5-result.md`,
    z0Round6: `${REPO}/blob/master/docs/evals/2026-12-24-z0-round6-result.md`,
    z0Round7: `${REPO}/blob/master/docs/evals/2026-12-30-z0-round7-result.md`,
    frontierMemory: `${REPO}/blob/master/docs/evals/2026-12-25-frontier-memory-result.md`,
    frontierMemoryRepo: 'https://github.com/letta-ai/frontiermemory',
    round4Paper: 'https://kitfunso.github.io/AI-PsychosisBench/paper.pdf',
    aiPsychosisBench: 'https://github.com/kitfunso/AI-PsychosisBench',
    z0Round6Read: `${REPO}/blob/master/docs/evals/z0-r6/memory-on.txt`,
    dmrScore: `${REPO}/blob/master/benchmarks/public/results/2026-11-12-answer-accuracy/dmr-best.txt`,
    storeCalls: `${REPO}/blob/master/benchmarks/public/results/2026-11-12-answer-accuracy/mem0-locomo-ingest-gate.json`,
    security: `${REPO}/blob/master/SECURITY.md`,
  },
} as const;


// The hero figure's two captions follow the scene; the still shows Tuesday. Wording follows session.body.
export const heroScene = {
  alt: 'An oak card cabinet with its rules drawer open. An index card above it reads "we use pnpm, never npm".',
  days: [
    { key: 'monday', day: 'Monday', text: 'You tell Claude Code "we use pnpm, never npm". Hippo files the rule.' },
    { key: 'tuesday', day: 'Tuesday', text: 'A new session opens with the rule printed in, before your first prompt.' },
  ],
} as const;

// An illustrated session. The hippo lines copy USER_RULES_HEADING and userRuleLine in src/api/context/context-render.ts.
export const terminal: ReadonlyArray<{ kind: 'note' | 'cmd' | 'out' | 'hippo'; text: string }> = [
  { kind: 'note', text: 'Monday, billing-service' },
  { kind: 'cmd', text: 'add the refunds endpoint' },
  { kind: 'out', text: 'Bash(npm install stripe)' },
  { kind: 'cmd', text: 'we use pnpm, never npm, because the lockfile is pnpm-lock.yaml' },
  { kind: 'out', text: 'Bash(pnpm add stripe) ✓' },
  { kind: 'note', text: 'Tuesday, new session' },
  { kind: 'hippo', text: '## Rules from the user' },
  { kind: 'hippo', text: '- we use pnpm, never npm, because the lockfile is pnpm-lock.yaml' },
  { kind: 'cmd', text: 'add a webhook for failed payments' },
  { kind: 'out', text: 'Bash(pnpm install) ✓' },
];

// Every figure is in docs/evals/2026-11-08-z0-round3-result.md.
export const repeatMistakes = {
  unit: 'in 100',
  bars: [
    { name: 'No memory', rate: 84, lead: false, seed: 11, spoken: 'no memory' },
    { name: "Claude Code's built-in memory", rate: 26, lead: false, seed: 29, spoken: 'built-in memory' },
    { name: 'Built-in memory plus hippo', rate: 12, lead: true, seed: 47, spoken: 'built-in memory plus hippo' },
  ],
} as const;

// Z0 round 4: Sonnet 5.5 at medium effort, 29 repositories, 9 seeds per arm.
export const repeatMistakesR4 = {
  unit: 'in 100',
  bars: [
    { name: 'Built-in memory', rate: 81, lead: false, spoken: 'built-in memory' },
    { name: 'Hippo with capture off', rate: 82, lead: false, spoken: 'hippo with capture off' },
    { name: 'Hippo', rate: 42, lead: true, spoken: 'hippo' },
  ],
} as const;

// Z0 round 5: Sonnet 5.5 at medium effort, first time a taught lesson applies, 3 seeds per arm. Strings keep the one decimal.
export const repeatMistakesR5 = {
  unit: 'in 100',
  bars: [
    { name: 'Built-in memory', rate: '83.0', lead: false, seed: 13, spoken: 'built-in memory' },
    { name: 'Hand-written perfect rules', rate: '12.6', lead: false, seed: 31, spoken: 'hand-written perfect rules' },
    { name: 'Hippo', rate: '10.9', lead: true, seed: 53, spoken: 'hippo' },
  ],
} as const;

// Z0 round 6: Opus 5.5 at medium effort, first time a taught lesson applies, 3 seeds per arm.
// ci: the published 95% interval of each arm (links.z0Round6Read, line 7). Rounds 4 and 5 publish none for a single arm.
export const repeatMistakesR6 = {
  unit: 'in 100',
  bars: [
    { name: 'Hippo with capture off', rate: '28.4', lead: false, spoken: 'hippo with capture off', ci: [18.4, 38.5] },
    { name: 'Hippo', rate: '15.5', lead: true, spoken: 'hippo', ci: [11.0, 20.1] },
  ],
} as const;

// Z0 round 7: the same pair on Opus 5.5, 3 seeds per arm. The result gives the interval of the gap, none for a single arm.
export const repeatMistakesR7 = {
  unit: 'in 100',
  bars: [
    { name: 'Hippo with capture off', rate: '25.0', lead: false, spoken: 'hippo with capture off' },
    { name: 'Hippo', rate: '18.8', lead: true, spoken: 'hippo' },
  ],
} as const;

// The bars beside mainResult: rounds 6 and 7 together, 79 and 49 repeats of 296 first tries (links.z0Round7).
export const repeatMistakesMain = {
  unit: 'in 100',
  bars: [
    { name: 'Hippo with capture off', rate: '26.7', lead: false, spoken: 'hippo with capture off' },
    { name: 'Hippo', rate: '16.6', lead: true, spoken: 'hippo' },
  ],
} as const;

// One line under each round on the home chart; the capture-off and hand-written rates come from the round data above.
export const roundNotes = [
  "Opus 5.5 at medium effort, counted the first time each lesson applies. Hippo's saving was off in one setup and on in the other. Claude Code's built-in memory was on in both.",
  'Opus 5.5 again: the same two setups, run beside five others. Hippo repeated less again, by a smaller gap: about 6 fewer in 100.',
  `Sonnet 5.5 at medium effort, counted the first time each lesson applies. A control with hippo's lesson capture off repeated ${repeatMistakesR4.bars[1].rate} times, so the cut comes from hippo's lessons.`,
  `Sonnet 5.5 again, same count, with hippo 3.23.1. New comparison: rules written by hand, which repeated ${repeatMistakesR5.bars[1].rate} times. Hippo writes its own rules and matched them.`,
] as const;


// The home session story: the terminal lines split at each note into Monday and Tuesday.
export const session = {
  heading: 'Correct it once, on Monday',
  body: 'On Monday you tell Claude Code "we use pnpm, never npm". On Tuesday a SessionStart hook prints the captured rule into the new session, before your first prompt.',
} as const;

// The home summary of the public tests; rows come from data/public-benchmarks.json, and the first two losses below sit under them.
export const publicTests = {
  heading: 'On public question-answering tests',
  body: 'These tests ask questions about long conversations, a different job from stopping a repeated mistake, so we show them as supporting evidence. Within each test, every system we ran used the same answer model and the same scorer. Hippo ran with its optional local embedder, and on DMR with its local reranker too.',
  linkLabel: 'Every result we measured',
} as const;

// Markdown in each text, rendered with mdInline. Commands are shown as typed.
export const how = {
  heading: 'What hippo does between sessions',
  intro: 'Hippo is a command-line tool, a set of agent hooks and a SQLite file in your project. The hooks do the routine work, and every memory they store is one you can read, correct or replace.',
  items: [
    {
      title: 'What hippo keeps',
      text: "When a Claude Code session ends, the `SessionEnd` hook checks every message since the last save and the agent's last 10 against word patterns for decisions, rules, errors and preferences. A turn of yours with a rule word such as never, always or from now on is pinned as a rule, and a rule phrased another way can be missed. The `PostToolUseFailure` hook stores a failed tool call as an error memory, skipping interrupts, declined permissions and repeats. For anything the patterns missed, one command stores it by hand.",
      command: 'hippo remember "we use pnpm, never npm" --pin',
    },
    {
      title: 'What the agent sees',
      text: 'In Claude Code, a `SessionStart` hook prints the rules hippo captured from you under the heading `## Rules from the user`. On each prompt, the `UserPromptSubmit` hook adds your pinned memories and up to 5 memories that fit the prompt, by shared words or by meaning, and it skips the pinned block when nothing in it has changed. In our test that prompt block came to about 389 tokens a session.',
      command: 'hippo recall "why did the deploy break" --why',
    },
    {
      title: 'Correcting a memory',
      text: '`hippo outcome --bad` weakens every memory from the last recall, so a memory that keeps misleading the agent sinks down the results. `hippo supersede` stores the new version of a fact and links the old one to it, and the old one leaves recall and stays on record. On a synthetic test where every mark was correct, a bad mark cut how often a wrong memory stayed in the top five from 71.9% to 0.0%, and real marks are noisier.',
      command: 'hippo supersede mem_a1b2c3 "billing moved to bun"',
    },
    {
      title: 'What fades',
      text: 'An ordinary memory has a 365-day half-life, and each recall lengthens it by 2 days, so the memories your agent keeps recalling fade more slowly. An error memory starts at 730 days and a pinned memory never fades. `hippo sleep` moves a memory that has faded below the threshold to a dormant store, and `hippo dormant restore <id>` brings it back. On our short synthetic test decay made no measurable difference to recall.',
      command: '',
    },
    {
      title: 'One command, six agents',
      text: "`hippo init` creates a `.hippo/` store in the project and sets up the agents it detects. Claude Code gets hooks for session start and end, each prompt, compaction and failed tool calls. Codex gets " + hooks.codex + " hooks that run once you trust them in `/hooks`, Cursor and Pi read hippo's block in an existing `AGENTS.md`, and any MCP client can run `hippo mcp` for 13 memory tools. Installing the package alone captures nothing, and what runs after init depends on the agent.",
      command: 'hippo init',
    },
  ],
  linkLabel: 'How each part works',
} as const;

// Sources for each section are in the 12 Nov home deck v3.
export const problem = {
  heading: 'You have explained this before',
  intro: 'You already keep a CLAUDE.md, and the agent keeps notes of its own. A new session can still repeat a mistake you corrected last week, and in our test on Sonnet 5.5, Claude Code with its built-in memory alone did so 83 times in 100.',
  items: [
    {
      title: 'The same rule, every morning',
      text: 'You tell the agent "we use pnpm, never npm", and it runs `pnpm add`. The next day a new session runs `npm install` and leaves a `package-lock.json` beside your `pnpm-lock.yaml`. You type the same sentence again.',
    },
    {
      title: 'A correction buried in a transcript',
      text: 'The agent mocks the database in a test, you tell it this project tests against a real one, and it rewrites the test. The correction is still on disk, in a transcript no later session reads. The next session writes the mock again.',
    },
    {
      title: 'A CLAUDE.md nobody prunes',
      text: "CLAUDE.md is the right place for build commands and code style. Six months on it also holds a note about a migration that finished in the spring and two rules that disagree. Claude Code's memory docs say that when two rules contradict each other, Claude may pick one arbitrarily.",
    },
    {
      title: 'The same failed command, again',
      text: "The agent runs bare `pytest`, the run fails because this project needs `uv run pytest`, and two attempts later it has the right command. Next week a new session starts with bare `pytest`. The failure sits in last week's transcript, and nothing puts it in front of the agent before it types the command.",
    },
  ],
} as const;

export const different = {
  heading: 'No language model writes your memories by default',
  intro: "Mem0 uses a language model to extract memories. Hippo's default capture matches word patterns, which costs nothing to run and misses rules phrased in other ways. Storing the LoCoMo test conversations took Mem0 5,882 language-model calls and hippo none.",
  items: [
    {
      title: 'Stored without a model call',
      text: "A memory is a row in SQLite, written by word patterns, hooks and the command line. Search works on BM25 keyword ranking alone, with no model and no network call. On a global npm install, `hippo init` adds a local embedder too, and `--no-embeddings` skips it. On the same LoCoMo test Mem0's answers scored 94.9% and hippo's 89.4%, a comparison of the two whole systems.",
    },
    {
      title: 'Files you can read and commit',
      text: 'The store is `.hippo/hippo.db` in each project, with a global store in `~/.hippo/`. Hippo writes a markdown mirror after each change, so a memory can be read, found with grep and reviewed in a pull request. `hippo recall --why` shows which words matched for each memory it returns.',
    },
    {
      title: 'Local, with a named list of exceptions',
      text: 'Hippo needs no account and no API key, and recall makes no network call by default. Text goes to an outside provider only through an API embedder, an API reranker, `hippo refine`, `hippo remember --extract`, model-read rule capture, the rule page, or `hippo sleep` when `ANTHROPIC_API_KEY` or `HIPPO_LLM_BASE_URL` is set. The first five are off until you turn them on. The rule page uses your own Claude Code on your Claude plan, and `hippo rules off` stops it. `{"extraction":{"enabled":false}}` in `.hippo/config.json` switches the last one off.',
    },
    {
      title: 'One store behind every agent',
      text: 'Claude Code, Codex and Cursor read the same `.hippo/` store in a project, so what one agent was told is there for the others. Hippo also imports the notes that Claude Code, Codex, Gemini CLI and three other tools keep for themselves, and the import never changes those notes. The memory text it adds to a prompt is paid for as input tokens, and in our test the arm with hippo cost the same as the arm without, a ratio of 1.006.',
    },
  ],
} as const;

// The README "MCP Server" config block, shown on /cursor/ and /mcp/.
export const mcpJson = ['{', '  "mcpServers": {', '    "hippo-memory": {', '      "command": "hippo",', '      "args": ["mcp"]', '    }', '  }', '}'];

// Markdown. Sources: README FAQ 11 and the local-first section.
export const localFirst = {
  heading: 'Stored on your machine, and what can leave it',
  body: 'Memories live in SQLite, in `.hippo/hippo.db` in each project and a global store in `~/.hippo/`, with markdown mirrors you can read, grep and commit. The package has zero runtime dependencies. Recall makes no network call by default. Text leaves your machine only if you turn on an API embedder, a reranker or model-read rule capture, run `hippo refine` or `hippo remember --extract`, have `ANTHROPIC_API_KEY` or `HIPPO_LLM_BASE_URL` set when `hippo sleep` runs, or use the rule page. On a Claude plan your own Claude Code writes that page from what you type, and `hippo rules off` stops it.',
} as const;

// Markdown; `links` keeps the three vs links on the site instead of sending them to GitHub.
export const compare = {
  heading: 'Who should use something else',
  body: "Hippo is for coding agents on machines you control. [Mem0](/vs/mem0/) fits better when the memory belongs to your app's end users, [Zep](/vs/zep/) when you want a managed knowledge graph built from business data, and [Letta Code](/vs/letta/) when you want an agent that edits its own memory.",
  links: { '/vs/mem0/': '/vs/mem0/', '/vs/zep/': '/vs/zep/', '/vs/letta/': '/vs/letta/' },
} as const;

// README.md's Comparison table, parsed at build by readme.ts; the vs pages show their rows of it.
export const comparison = readmeComparison;

// check-readme-sync.mjs holds `notice` to README and llms.txt.
export const getStarted = {
  heading: 'Try it on the repository you have open',
  body: "`hippo init` creates the project's store, sets up the agents it detects and schedules a daily 6:15am run, and `--no-hooks` and `--no-schedule` skip those parts. On a global npm install it also adds the local embedder, about 480 MB, and `--no-embeddings` skips it. `hippo doctor` checks Node, the store and the agent hooks, and each problem it finds names its fix. If hippo misses a rule you expected it to keep, open an issue with an example.",
  notice: 'Installing the package alone captures nothing, and what runs after init depends on the agent.',
  steps: [site.installCmd, 'hippo init'],
  askLabel: 'Or have your agent read about it first',
  prompt:
    'Read https://hippo-memory.com/llms-full.txt and tell me if hippo-memory fits this repo, what it stores, and what it sends over the network.',
} as const;

// The README's FAQ word for word, so the site, GitHub and npm answer alike. Answers are markdown.
export const faq = readmeFaq;

// Fails the build when a picked question is missing, so a renamed README question cannot vanish quietly.
export function faqPick(questions: readonly string[]) {
  return questions.map((q) => {
    const item = faq.find((f) => f.q === q);
    if (!item) throw new Error(`FAQ question not found: "${q}"`);
    return item;
  });
}
