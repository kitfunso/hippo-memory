# <picture><source media="(prefers-color-scheme: dark)" srcset="https://hippo-memory.com/logo-dark.svg"><img src="https://hippo-memory.com/logo.svg" alt="" width="48" height="40"></picture> Hippo

**One memory for every agent you'll ever use.**

Inspired by the human hippocampus, hippo saves what you teach one coding agent in your repo, and your other agents read it, so switching agents stops meaning starting over.

[![npm](https://img.shields.io/npm/v/hippo-memory)](https://npmjs.com/package/hippo-memory)
[![npm downloads](https://img.shields.io/npm/dm/hippo-memory)](https://npmjs.com/package/hippo-memory)
[![CI](https://github.com/kitfunso/hippo-memory/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/kitfunso/hippo-memory/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/kitfunso/hippo-memory/blob/master/LICENSE)
[![website](https://img.shields.io/badge/website-hippo--memory.com-7c3aed)](https://hippo-memory.com)
[![Glama MCP server](https://img.shields.io/badge/MCP-Glama-37a169)](https://glama.ai/mcp/servers/kitfunso/hippo-memory)

<p align="center">
  <img src="https://raw.githubusercontent.com/kitfunso/hippo-memory/master/assets/hippo-init.svg" alt="hippo init adding memory to one project" width="720">
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/kitfunso/hippo-memory/master/assets/three-clients.gif" alt="Three agents, each in the folder of one made-up client, get the same request" width="720">
</p>

On 29 repositories, Claude Code with Opus 5.5 repeated a corrected mistake 27 times in 100 with hippo's saving off and 17 times with it on, over Rounds 6 and 7 together (79 and 49 of 296 matched tries). Its built-in memory was on in both. ([Round 6](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-24-z0-round6-result.md) and [Round 7](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-30-z0-round7-result.md))

With hippo, Claude Code repeated a corrected mistake 10.9 times in 100 the first time the lesson applied, against 83.0 with built-in memory alone: an 87% cut. Hippo matched hand-written perfect rules (12.6 in 100). ([Round 5 result](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-20-z0-round5-result.md))

At medium effort, Sonnet 5.5 repeated a corrected mistake 81 times in 100 with built-in memory and 42 with hippo. With hippo's lesson capture switched off, it repeated 82 times in 100.

[Paper](https://kitfunso.github.io/AI-PsychosisBench/paper.pdf) · [Result](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-09-z0-round4-result.md)

Hippo is free and MIT. A star helps other developers find it: https://github.com/kitfunso/hippo-memory

```
Works with:    Claude Code, Codex, Cursor, GitHub Copilot, Gemini CLI, Pi, OpenClaw, OpenCode,
               Hermes Agent, Junie, Antigravity, Grok Build, Muse Code, Kiro, any MCP client
Imports from:  ChatGPT, Claude (CLAUDE.md), Cursor (.cursorrules), Slack, markdown
Storage:       SQLite with markdown mirrors you can read and commit
Dependencies:  Zero runtime deps. Node.js 22.16+. Embeddings: `hippo init` installs the local Transformers.js embedder (`@huggingface/transformers@4.3.2`, about 480 MB) into a global npm install, and `--no-embeddings` skips it. An API embedder (OpenAI/Voyage/Cohere) is opt-in; the FAQ names its settings.
```

**Contents:** [Install](#install) · [Follow one memory](#follow-one-memory) · [What hippo does](#what-hippo-does) · [Results](#repeat-mistakes-per-100-chances) · [Comparison](#comparison) · [Benchmarks](#benchmarks) · [Setup in detail](#setup-in-detail) · [Remove hippo](#remove-hippo) · [Agent setup](#framework-integrations) · [MCP server](#mcp-server) · [How it works](#how-it-works) · [CLI](#cli-reference) · [FAQ](#faq) · [Contributing](#contributing)

---

## Install

Paste one prompt into your agent:

```text
Install hippo-memory for me by following https://github.com/kitfunso/hippo-memory/blob/master/llms-install.md step by step. Run every command yourself and finish with hippo doctor.
```

Or by hand:

```bash
npm install -g hippo-memory

# then, in your project
hippo init
```

For Claude Code, the plugin is an alternative to the hooks `hippo init` installs (use one, not both):

```bash
claude plugin marketplace add kitfunso/hippo-memory
claude plugin install hippo-memory@hippo-memory
```

Installing the package alone captures nothing, and what runs after init depends on the agent.

`hippo init` creates a `.hippo/` store in the project, adds a short block to an existing `CLAUDE.md` or `AGENTS.md`, installs Claude Code's hooks, schedules a daily run at 6:15am that stores lessons from the day's commits and installs the local embedder for recall by meaning. `--no-hooks`, `--no-schedule` and `--no-embeddings` skip those parts. Codex runs hippo's hooks only once you trust them in `/hooks`. For Claude Code, the plugin (`claude plugin install hippo-memory@hippo-memory`) is an alternative to these hooks: use one, not both. `hippo doctor` checks the install. On a new store it warns that there are no memories yet and no sleep has run; that is normal, and "No failures." means the install works. [What hippo init changes](#what-hippo-init-changes) lists every file it writes, and [llms-install.md](llms-install.md) is the guide the prompt above follows.

### MCP server for Claude Code, Codex and Cursor

After the install above, this gives your agent hippo's 13 memory tools.

Claude Code:

```bash
claude mcp add hippo-memory -- hippo mcp
```

Codex:

```bash
codex mcp add hippo-memory -- hippo mcp
```

Cursor, in `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "hippo-memory": {
      "command": "hippo",
      "args": ["mcp"]
    }
  }
}
```

Other clients and the tool list: [MCP Server](#mcp-server).

---

## Follow one memory

1. **You correct your agent once.** Say always, never or "from now on", and a hippo hook pins it.
2. **Next session, it's already there.** Your rules load before your first prompt.
3. **Every agent reads it.** All your agents read one store, so switching loses nothing.
4. **Each prompt gets what's relevant.** Your pinned rules come with your first prompt. Each prompt gets up to 5 memories that fit it, by shared words or by meaning.
5. **A wrong memory gets weaker.** `hippo recall "<words>"` shows its id, and `hippo outcome --bad --id <id>` weakens it.
6. **A new fact replaces the old.** With `hippo supersede`, the old one leaves recall but stays on record.
7. **Unused fades, pinned stays.** Unused memories weaken over a year or two, and pinned ones never fade.

---

## What hippo does

| | What it does | Where |
|---|---|---|
| **Capture** | Rules and errors from each session, found by word patterns. | `Stop` and `SessionEnd` hooks |
| **Recall** | Keyword search, plus search by meaning when the local embedder is installed. `--why` shows the match. | `hippo recall "why did the deploy break" --why` |
| **Outcomes** | A bad mark weakens a memory, and each recall keeps it longer. | `hippo outcome --bad` |
| **Mirror** | A markdown copy of the lessons you type or save, to grep, commit and review. | `.hippo/` |
| **Dashboard** | Memory health by project, a Lessons tab and a review queue, on localhost. | `hippo dashboard` |
| **Git history** | Learns from the last 30 days of commits, then each day's. | `hippo learn --git --days 30` |
| **Sleep** | Merges related memories and stores faded ones, ready to restore. | `hippo sleep` |
| **Import** | Brings in the notes your agents already keep, unchanged. | `hippo import --agents` |

---

## Repeat mistakes per 100 chances

Real sessions on 29 repositories, with the plan registered before the run.

### Rounds 6 and 7, Opus 5.5

| Repeats per 100 chances, the first time a taught lesson applies | Round 6 | Round 7 |
|---|--:|--:|
| Hippo with capture off | 28.4 | 25.0 |
| Hippo | **15.5** | **18.8** |

Both sides had Claude Code's built-in memory on and started with the same four unrelated lessons, so the cut comes from what hippo saves.

29 repositories, 3 seeds per arm, pre-registered. The [result](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-24-z0-round6-result.md) has every figure.

### Round 5, Sonnet 5.5

| The first time a taught lesson applies | Repeats per 100 chances |
|---|--:|
| Built-in memory | 83.0 |
| Hand-written perfect rules | 12.6 |
| Hippo | **10.9** |

Rules that start with 'No:' were repeated 46.6 times in 100 against 12.6 for the same rule written plainly; on Opus 42.0 against 5.2. Hippo saves every lesson as a plain rule.

29 repositories, 3 seeds per Sonnet arm, pre-registered. The [result](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-20-z0-round5-result.md) has every figure.

### Round 4, Sonnet 5.5

| Sonnet 5.5, medium effort | Repeats per 100 chances |
|---|--:|
| Built-in memory | 81 |
| Hippo with capture off | 82 |
| Hippo | **42** |

29 repositories, 9 seeds per arm, pre-registered. The [result](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-09-z0-round4-result.md) has every figure.

### Round 3, Opus 5.5

| Claude Code with | Repeats per 100 chances |
|---|--:|
| No memory | 84 |
| Built-in memory | 26 |
| Built-in plus hippo | **12** |

Cost with hippo: 1.006 times, the same.

Round 6 repeats this test with a stronger control. The [result](docs/evals/2026-11-08-z0-round3-result.md) has every figure.

---

## Zero model calls to store a memory

Other memory tools run what you save through a language model, an LLM on top of your LLM.

| Tool | LLM calls per memory | Unit |
|---|--:|---|
| hippo | 0 | per memory, default path |
| Mem0 | 1 | per add |
| Zep (Graphiti) | 2+ | per episode, more for duplicates and dates |
| Letta | 2+ | per turn that writes memory, V1 server |
| Supermemory | count not public | uses a model, per its docs (low confidence) |
| Cognee | 1 | per text chunk, with a key |
| LangMem | 1+ | per run |
| MemOS | 1 | per message window |

Counts come from each product's public code and docs, 13 Nov 2026.

Three commands do call a model when `ANTHROPIC_API_KEY` is set:

- **`hippo sleep`** sends memory text to Anthropic. `{"extraction":{"enabled":false}}` in a store's `config.json` turns this off for that store.
- **`hippo remember --extract`** sends the one memory that you save. `{"extraction":{"enabled":true}}` does the same for every `hippo remember`.
- **`hippo refine`** sends each merged memory that it rewrites.

With `HIPPO_LLM_BASE_URL` and `HIPPO_LLM_MODEL` set, the text goes to that OpenAI-compatible endpoint instead, and never to Anthropic.

`hippo rules build` is apart from these. It runs your own Claude Code, on your Claude plan or key, and only when you type the command ([Your rule page](#your-rule-page)).

Your own model needs two variables, and two more are optional. `HIPPO_LLM_BASE_URL` is the endpoint, such as `https://llm.internal/v1`. Hippo posts to `<base>/chat/completions`. `HIPPO_LLM_MODEL` is the model name it sends on every call. `HIPPO_LLM_API_KEY` is optional and goes out as a Bearer token; it holds visible ASCII only, with no space or newline. The URL must use https unless it is on this machine. Set `HIPPO_LLM_ALLOW_HTTP=1` to allow plain http to another host, and set `NODE_EXTRA_CA_CERTS` to trust a private certificate authority. Hippo refuses to call a model, and says why, when the base URL has no model, when a model or key is set without a base URL, when the URL carries a query or a fragment, when plain http lacks the opt-in, or when a key cannot be a header. A refusal never falls back to Anthropic.

---

## One memory, three readers

You, your team and your platform lead read the same store.

- **The developer.** Say a rule with never, always or "from now on", and every session starts with it.
- **The team.** Commit the markdown copy and review a rule in a pull request. A new clone loads the copy at its first `hippo init`. So that each agent can look up what the others saved, use one team server. Leave `hippo.db` out: it holds what you typed.
- **The platform lead.** One team server holds the team's memory, and each person has their own key.

| Agent | What hippo adds |
|---|---|
| Claude Code | `CLAUDE.md` + 10 hooks |
| Codex | `AGENTS.md` + 5 hooks |
| Cursor | plugin: rule + MCP (`extensions/cursor-plugin`), or reads `AGENTS.md`; 3 hooks with `hippo hook install cursor` |
| Pi | reads `AGENTS.md` |
| OpenClaw | plugin |
| OpenCode | plugin |
| GitHub Copilot | hooks in `hooks/hippo.json`, the `hippo` server in `mcp-config.json` and a block in `copilot-instructions.md`, written by `hippo init`; with VS Code, also its User `mcp.json` and `prompts/hippo.instructions.md` |
| Hermes Agent | memory provider plugin in the active profile's `plugins/hippo/`, written by `hippo init` and `hippo setup` |
| Gemini CLI | extension: `gemini extensions install https://github.com/kitfunso/hippo-memory` |
| Kiro | power: import `https://github.com/kitfunso/hippo-memory/tree/master/extensions/kiro-power` |
| Junie | the hippo MCP server in `~/.junie/mcp/mcp.json`, written by `hippo init` |
| Antigravity | the hippo MCP server in `~/.gemini/config/mcp_config.json`, written by `hippo init` |
| Grok Build | the hippo MCP server in `$GROK_HOME/config.toml` (else `~/.grok/config.toml`), written by `hippo init` |
| Muse Code | the hippo MCP server in `~/.config/muse/settings.json`, written by `hippo init` |
| Zed | the hippo MCP server in Zed's `settings.json`, written by `hippo init` |
| Cline | the hippo MCP server in `cline_mcp_settings.json`, written by `hippo init` |
| Warp | the hippo MCP server in `~/.warp/.mcp.json`, written by `hippo init` |
| Grok Bot, Muse app | a key and an HTTPS tunnel: [integrations/grok-bot-and-muse.md](integrations/grok-bot-and-muse.md) |
| Any MCP client | `hippo mcp`, 13 tools |

`hippo dashboard` opens a local page with each project's memory
health, and a Lessons tab: what your agents learned this week, where
each lesson came from, how often it was recalled, and buttons to
pin or forget it. Its review view lists the held memories, each with
buttons to approve, reject, edit or merge it.

To read the card board and post a message on a card from your phone,
use Tailscale mode. It is off by default. In the Tailscale admin console,
turn on MagicDNS and HTTPS certificates first. `--global` serves the
global store that `hippo card ... --global` writes, from any folder.
Start the dashboard first, because it runs until you press Ctrl+C. It makes a
secret path once, keeps it in `dashboard.serve-secret` next to `dashboard.url`
(owner-only), and prints the exact command to share the board on your tailnet:

```bash
hippo init --global   # once, if this machine has no global store yet
hippo dashboard --global --tailscale-host <machine>.<tailnet>.ts.net --tailscale-login <you@github>
tailscale serve --bg http://127.0.0.1:3333/<secret>   # as printed
tailscale serve status
```

Open `https://<machine>.<tailnet>.ts.net/` on your phone. `tailscale serve`
adds the secret path to every request it forwards and names you in the
`Tailscale-User-Login` header, which it sets itself and strips from every
client. A request for that name signs in only when it came through that path
and the header is your login; every other request still needs the one-time
ticket. A call to port 3333 without the secret path gets a 403, even with
your login. Use Tailscale mode only on a computer where you are the only
user: another account on it can read the secret with `tailscale serve
status`, or open the `ts.net` address from this computer and be treated as
you.

Use `tailscale serve` in its HTTP form, never `tailscale funnel`: funnel
puts the board on the public internet. Never forward port 3333 to other
machines (an ssh or VS Code port forward, `tailscale serve --tcp` or Docker):
the secret path is the only proof of serve, so keep the printed command to
yourself. A message or a pin, wrong or forget from the phone writes an audit
row that names `dashboard:<your login>`.

An agent that needs a decision can put a question on the same board with
`hippo ask`. You tap an answer on your computer or phone, and the agent
continues: [docs/ask.md](docs/ask.md).

To browse the markdown copy, open the `.hippo/` folder as a vault in
Obsidian. Each memory's fields show as properties. Hippo rewrites
these files, so an edit in Obsidian does not reach the store.

---

## Memory is infrastructure you own

Your agents' memory belongs in a file you can read, diff and delete, whichever agent you use next year.

- **Today:** a team server that shares one store over MCP, with API keys, roles, an audit log, and Slack and GitHub connectors.
- **For teams:** single sign-on, an admin view and a results page, on your own servers, free for 7 days.

Measure it on your own work with a [free 7-day pilot](https://hippo-memory.com/teams/). An agent can prepare the sign-up with the link `https://hippo-memory.com/teams/#email=<work email>&company=<company>&seats=<1 to 50>`. [Open source and commercial](#open-source-and-commercial) says what each edition holds.

---

## Comparison

Hippo is for coding agents on machines you control. [Mem0](https://hippo-memory.com/vs/mem0/) fits better when the memory belongs to your app's end users, [Zep](https://hippo-memory.com/vs/zep/) when you want a managed knowledge graph built from business data, and [Letta Code](https://hippo-memory.com/vs/letta/) when you want an agent that edits its own memory. The table is a feature snapshot, not a verdict, and it holds no scores.

| Feature\* | Hippo | [MemPalace](https://github.com/milla-jovovich/mempalace) | [Mem0](https://github.com/mem0ai/mem0) | [Basic Memory](https://github.com/basicmachines-co/basic-memory) | [Zep](https://www.getzep.com/) | [Letta](https://github.com/letta-ai/letta-code) | [Cognee](https://www.cognee.ai/) | [Memoria](https://github.com/matrixorigin/Memoria) | [EverMind](https://evermind.ai/) |
|---------|-------|-----------|------|-------------|-----|-------|--------|---------|----------|
| Decay by default | Yes | No | No | No | No | No | No | No | No |
| Retrieval strengthening | Yes | No | No | No | No | No | Partial (recall tuning) | No | Partial (Skill Memory distills patterns) |
| Reward-proportional decay | Yes | No | No | No | No | No | No | No | No |
| Hybrid search (BM25 + embeddings) | Yes | Embeddings + spatial | Yes (semantic + BM25 + entity) | Yes (FTS5 + sqlite-vec) | Yes (graph + vec) | ? | Yes (GraphRAG) | Yes (vector + full-text) | Yes (mRAG, multi-modal) |
| Schema acceleration / knowledge graph | Yes (schema) | No | Partial (entity linking; graph memory on Pro) | Yes (wikilink graph) | Yes (temporal KG) | No | Yes (auto-ontologies) | No (typed claims) | Yes (hierarchical: user/group/agent) |
| Conflict detection + resolution | Yes | No | Partial (hosted platform marks superseded facts) | No | Yes (auto-invalidate stale facts) | No | No | Yes (auto-detect + quarantine) | Partial (temporal tracking) |
| Multi-agent shared memory | Yes | No | No | Yes (shared markdown folder / MCP) | Yes | Yes (shared memory blocks) | Yes | Yes (branch/merge across sessions) | Yes (multi-agent coordination) |
| Transfer scoring | Yes | No | No | No | No | No | No | No | No |
| Outcome tracking | Yes | No | No | No | No | No | No | No | Partial (Cases: agent trajectories) |
| Confidence tiers | Yes | No | No | No | No | No | No | No | No |
| Spatial organization | No | Yes (wings/halls/rooms) | No | No | No | No | No | No | No |
| Lossless compression | No | Yes (AAAK, 30x) | No | No | No | No | No | No | No |
| Cross-tool import (ChatGPT/Claude/Cursor) | Yes | No | No | Partial (ChatGPT/Claude exports) | ? | No | Partial (28 data sources) | No (Git ops) | Partial (mRAG: PDFs/images/URLs) |
| Auto-hook install | Yes | No | No | Partial (Claude Code / Codex hooks) | No | No | Partial (Claude Code / Codex plugins) | No | No |
| MCP server | Yes | Yes | Yes (hosted, needs an account) | Yes | Yes (hosted, needs an account) | Yes (hosted, needs an API key) | Yes (cognee-mcp, standalone or API) | Yes | ? |
| Zero runtime deps | Yes | No (ChromaDB) | No | No (Python/uv) | No (managed service) | No (npm deps) | No (Python + SQLite/LanceDB/Ladybug) | Yes (single Rust binary) | No (managed + OSS) |
| Git-friendly | Yes | No | No | Yes | No | Yes (memory tracked in git) | No | Yes (Git is the model) | ? |
| Framework agnostic | Yes | Yes | Partial | Yes | Yes | Yes | Yes | Yes | Yes |
| License | MIT | (open) | Apache-2.0 | AGPL-3.0 | Proprietary cloud (Graphiti: Apache-2.0) | Apache-2.0 | Apache-2.0 (core) | Apache-2.0 | Apache-2.0 (OSS) + cloud |

\* The Mem0, Zep and Letta columns were last checked against each vendor's own pages on 2026-09-28; Basic Memory and Cognee were checked on 2026-11-22.

Side-by-side pages on the website: [hippo vs mem0](https://hippo-memory.com/vs/mem0/) · [hippo vs Basic Memory](https://hippo-memory.com/vs/basic-memory/) · [hippo vs claude-mem](https://hippo-memory.com/vs/claude-mem/) · [hippo vs Cognee](https://hippo-memory.com/vs/cognee/) · [hippo vs Supermemory](https://hippo-memory.com/vs/supermemory/) · [hippo vs Zep](https://hippo-memory.com/vs/zep/) · [hippo vs Letta](https://hippo-memory.com/vs/letta/) · [hippo vs mcp-memory-service](https://hippo-memory.com/vs/mcp-memory-service/) · [CLAUDE.md vs MEMORY.md](https://hippo-memory.com/vs/claude-memory/).

---

## Benchmarks

We built hippo and ran these tests, so read them as a vendor's numbers. The same results are on [hippo-memory.com/benchmarks](https://hippo-memory.com/benchmarks/).

### Repeat mistakes in real Claude Code sessions

Each run corrects Claude Code once and then gives it a later task where the same mistake is possible. Rounds 3 to 7 each ran on 29 repositories, with the plan registered first.

Rounds 6 and 7, on Opus 5.5 at medium effort, test hippo against hippo with capture off.

| Repeats in 100, Opus 5.5 with | Round 6 | Round 7 |
|---|--:|--:|
| Hippo with capture off | 28.4 | 25.0 |
| Hippo | **15.5** | **18.8** |

With hippo saving corrections, Opus 5.5 repeated a corrected mistake 15.5 times in 100 the first time the lesson applied, against 28.4 with capture off. Both sides had Claude Code's built-in memory on and started with the same four unrelated lessons, so the cut comes from what hippo saves. With built-in memory off, Opus repeated 19 of 47 corrected mistakes with hippo against 37 of 47 with capture off. ([result](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-24-z0-round6-result.md))

Round 7 ran the same pair again beside five other setups: 18.8 in 100 with hippo against 25.0 with capture off, a gap of 5.6 points (95% interval from 14.1 fewer to 3.0 more). Over both rounds the gap is 10.2 points (from 4.3 to 16.0 fewer). ([result](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-30-z0-round7-result.md))

Round 5, on Sonnet 5.5 at medium effort, counts the first time a taught lesson applies.

| Sonnet 5.5 with | Repeats in 100 |
|---|--:|
| Built-in memory | 83.0 |
| Hand-written perfect rules | 12.6 |
| Hippo | **10.9** |

With hippo, Claude Code repeated a corrected mistake 10.9 times in 100 the first time the lesson applied, against 83.0 with built-in memory alone: an 87% cut. Hippo matched hand-written perfect rules (12.6 in 100). Rules that start with 'No:' were repeated 46.6 times in 100 against 12.6 for the same rule written plainly; on Opus 42.0 against 5.2. Hippo saves every lesson as a plain rule. ([result](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-20-z0-round5-result.md)).

Round 4, on Sonnet 5.5 at medium effort, tests which parts of hippo drive the gain.

| Sonnet 5.5 with | Repeats in 100 |
|---|--:|
| Built-in memory | 81 |
| Hippo with capture off | 82 |
| Hippo | **42** |

At medium effort, Sonnet 5.5 repeated a corrected mistake 81 times in 100 with built-in memory and 42 with hippo. With hippo's lesson capture switched off, it repeated 82 times in 100. ([paper](https://kitfunso.github.io/AI-PsychosisBench/paper.pdf), [result](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-09-z0-round4-result.md)).

Round 3, on Opus 5.5, counts repeats 2 or more tasks after the correction ([registered first](docs/evals/2026-11-08-z0-round3-result.md)).

| Claude Code with | Repeats in 100 |
|---|--:|
| No memory | 84 |
| Claude Code's built-in memory | 26 |
| Built-in memory plus hippo | **12** |

The table shows the registered measure, the first chance in each mistake family over 148 units. Hippo gives 14.9 points fewer repeats [5.5, 24.3], at the same cost, a ratio of 1.006 [0.964, 1.049]. On tasks with no lesson to apply, neither the cost nor the share solved changed. Round 6 repeats this test with a stronger control.

### New tasks after 800 past sessions

[Frontier Memory](https://github.com/letta-ai/frontiermemory), Letta's benchmark, gives a memory system 800 past agent sessions, then gives a fresh agent new tasks. We ran 11 of its 15 tasks, 3 tries each, with Claude Code on Opus 5.5 at max effort.

| Claude Code with | Tries solved of 33 |
|---|--:|
| No memory | 1 |
| A memory hippo built | **18** |

Hidden tests score each try, and web search was off. ([result](docs/evals/2026-12-25-frontier-memory-result.md))

### What didn't work

- Sleep lowered recall by 3.6 points [1.4, 5.8] on one scorer and raised it a little on another, so we claim no benefit for it.
- Decay made no measurable difference, on a synthetic test that gives a 365-day half-life little time to act.
- The old 7-day default was a bug that cost recall, so the default moved to 365 days.
- Seven smaller experiments failed, stalled or were thrown out, among them a correction detector at 0.82 precision against a 0.90 bar.
- One early headline number did not reproduce, and [we retracted it](docs/RETRACTION.md).

### Check our work

The write-ups for these results are in the repo, under `docs/evals`.

[Eval documents](docs/evals/README.md) · [Report a mistake](https://github.com/kitfunso/hippo-memory/issues/new)

---

## Setup in detail

**Many repos at once.** Read what it changes first. `hippo init --scan <folder>` looks for git repos in the folder and up to three levels below it, skipping dot-folders and `node_modules`. Each repo gets a `.hippo/` store, seeded with lessons from the last 365 days of its commits and with its [agent memories](#agent-memories), and is added to the daily run's list. For the agents it finds, it installs the same user-level hooks as `hippo init`: 10 Claude Code hook entries in `~/.claude/settings.json`, Codex's 5 hooks and the OpenCode plugin. It also writes the Copilot, Junie, Antigravity, Grok Build, Muse Code, Zed, Cline, Warp and Hermes files under [What hippo init changes](#what-hippo-init-changes). On a global npm install it adds the local embedder, about 480 MB. It also sets up the daily 6:15am run, a crontab line on Linux and macOS or a scheduled task on Windows. It adds no block to any repo's `CLAUDE.md` or `AGENTS.md`. `--no-hooks` leaves out the hooks, `--no-schedule` the daily run and `--no-embeddings` the embedder. `--no-learn` leaves out the import of git history and agent memories.

```bash
hippo init --scan ~
```

After setup, `hippo sleep` runs when a Claude Code, Copilot CLI or Pi session ends, and in the daily 6:15am job for every project. It also runs after 50 new memories (`autoSleep.threshold`) saved through MCP or `hippo serve`. OpenCode reports each reply and no session end, so there it runs once that many new memories are in. `{"autoSleep":{"enabled":false}}` in `.hippo/config.json` turns both off. Codex runs it at session end only if you installed its wrapper. It does five things:

1. **Learns** from the git commits since the last sleep (30 days at most)
2. **Imports** what your coding agents remember, about this project and about you ([Agent memories](#agent-memories))
3. **Consolidates** memories (decay, merge, prune)
4. **Deduplicates** identical memories, keeping the stronger copy, or yours when the other came from a file
5. **Shares** high-value lessons to a global store, where `hippo recall --cross-project` finds them from every project

`hippo sleep` works on every tenant in the store and merges and deduplicates each tenant by itself. Git lessons and imported agent memories go to the tenant that runs it (a shared store takes neither), and only that tenant's finished sessions become traces.

Automatic context and `hippo recall` show this project's own memories and the ones that belong to no project. When recall leaves out matches of your other projects, its last line gives the count. To add the lessons of your other projects, run `hippo context --cross-project` or `hippo recall "<query>" --cross-project`, or set `{"contextProjectIsolation":false}` in `.hippo/config.json` for both.

To keep a project's lessons in its own store, set `{"autoShareOnSleep":false}` in its `.hippo/config.json`. `hippo sleep --no-share` does it for one run.

### Who sees a memory

| Who | What they see |
|---|---|
| A new session, or another agent, in the same project | Every note saved there and, if the folder has a store, what you typed to Claude Code |
| An agent in another project | Nothing by itself, unless one editor window holds both and only this one has a store: that store then serves the window |
| You, with `hippo recall` in another project | Nothing of this project but a count. `--cross-project` adds the lessons it shared to the global store |
| Every project | A note that belongs to no project: saved with `--global` or by an agent over MCP in a folder with no store, a standing rule from a compaction in a folder with no store, or anything a hook saved in a folder with no git, no store and no `.hippo-project.json` (`hippo init` makes it a project) |
| Two folders with the same name, each with git or a store of its own | Two projects, each with its own notes |
| An agent in a folder of no project, such as your home folder | Every note in the global store |
| A person who reads your commits | The Markdown copy of saved notes, also a rule hippo saved from your chat. Never the messages themselves, nor [what the agent says by itself](#what-the-agent-replies). A note from a chat gets its file when that chat ends, or after a day with no new note in it |
| A session with `HIPPO_READ_ONLY=1` | Your notes, and it saves nothing |

To give an agent a store of its own, start it with `HIPPO_HOME` set to another folder. `hippo setup` names the projects a new agent can read.

```bash
# Manual usage
hippo remember "FRED cache silently dropped the tips_10y series" --tag error
hippo recall "data pipeline issues" --budget 2000
```

---

Full release history: **[CHANGELOG.md](./CHANGELOG.md)** · [GitHub Releases](https://github.com/kitfunso/hippo-memory/releases)


### What hippo init changes

Run `hippo init` inside one project. This is everything it writes, in the project and on your machine:

- **The project's store.** A `.hippo/` folder: SQLite plus markdown mirrors. On the first run in a git repo it learns lessons from the last 30 days of commits.
- **Instruction files.** A block between `<!-- hippo:start -->` and `<!-- hippo:end -->` in the project's `CLAUDE.md` or `AGENTS.md`, only if that file already exists. Codex, Cursor, OpenClaw, OpenCode and Pi read `AGENTS.md`.
- **Claude Code,** when the project has `CLAUDE.md` or `.claude/settings.json`: 10 hook entries in `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json` when that is set), one each on Stop, SessionEnd, UserPromptSubmit, PreCompact, PostCompact, PostToolUseFailure and PostToolUse and three on SessionStart. [Framework Integrations](#framework-integrations) says what each one runs.
- **OpenCode,** when the project has `.opencode/` or `opencode.json`: a plugin at `~/.config/opencode/plugins/hippo.ts`.
- **Codex,** when the project has `AGENTS.md` or `.codex` and Codex is installed (`$CODEX_HOME`, else `~/.codex`, exists): 5 hook entries in Codex's `hooks.json`. One on UserPromptSubmit sends up to 5 memories that match each prompt, and your pinned memories with the first one. One on SessionStart runs after a compaction, one each on PreCompact and PostCompact saves the chat around it, and one on Stop saves what you typed when a reply ends. **Codex runs each only after you trust it in `/hooks`.** Init also prints `hippo hook install codex`, the opt-in that wraps the Codex launcher to capture lessons when Codex exits; `hippo hook uninstall codex` removes hippo's hooks and the wrapper.
- **GitHub Copilot,** when `$COPILOT_HOME` (else `~/.copilot`) or a VS Code User folder exists, whatever the project holds. It writes the same files as `hippo hook install copilot`: hippo's `hooks/hippo.json`, a `hippo` server in `mcp-config.json` and a block in `copilot-instructions.md`, and for each VS Code User folder the server in `mcp.json` and `prompts/hippo.instructions.md`. So on a machine with VS Code, init creates `~/.copilot`, also when nobody uses Copilot there. Init names each file it wrote; `hippo hook uninstall copilot` removes what hippo wrote. [integrations/copilot.md](integrations/copilot.md) lists each file.
- **Junie, Antigravity, Grok Build and Muse Code,** when the host's folder exists on the machine, whatever the project holds: `~/.junie`, `~/.gemini/antigravity` or `~/.gemini/antigravity-cli`, `$GROK_HOME` (else `~/.grok`), or `$XDG_CONFIG_HOME/muse` (else `~/.config/muse`). Each gets a `hippo` MCP server in its own config file: `~/.junie/mcp/mcp.json`, `~/.gemini/config/mcp_config.json`, `$GROK_HOME/config.toml` (else `~/.grok/config.toml`) and `$XDG_CONFIG_HOME/muse/settings.json` (else `~/.config/muse/settings.json`). `hippo hook install <name>` writes the same entry for one host (`junie`, `antigravity`, `grok-build` or `muse-code`), and `hippo hook uninstall <name>` removes it. `hippo init --no-hooks` and `HIPPO_SKIP_AUTO_INTEGRATIONS=1` leave them out.
- **Zed, Cline and Warp,** when the tool's folder exists on the machine, whatever the project holds. Each gets a `hippo` MCP server in its own file. Zed: `%APPDATA%\Zed\settings.json` on Windows, `~/.config/zed/settings.json` on macOS, `$XDG_CONFIG_HOME/zed/settings.json` or `~/.config/zed/settings.json` on Linux. Comments and trailing commas in that file stay as they are. Cline: `~/.cline/data/settings/cline_mcp_settings.json`, which `CLINE_MCP_SETTINGS_PATH`, `CLINE_DATA_DIR` or `CLINE_DIR` can move. Warp: `~/.warp/.mcp.json`. `hippo hook install <name>` writes the entry for one tool (`zed`, `cline` or `warp`), and `hippo hook uninstall <name>` removes it. `hippo init --no-hooks` and `HIPPO_SKIP_AUTO_INTEGRATIONS=1` leave them out.
- **Hermes Agent,** when the active Hermes profile folder exists on the machine (`$HERMES_HOME`, else `%LOCALAPPDATA%\hermes` on Windows or `~/.hermes`, following `active_profile`), whatever the project holds: copies the memory provider plugin (`extensions/hermes-memory-provider/hippo/`) and `launcher.json` into `plugins/hippo/` and prints `hermes config set memory.provider hippo` (with `-p <profile>` for a named profile) without editing `config.yaml`. `hippo setup` and `hippo hook install hermes` do the same, and `hippo hook uninstall hermes` removes only what hippo wrote.
- **A daily run at 6:15am,** one per machine: a crontab line on Linux and macOS, a scheduled task named `hippo-daily-runner` on Windows. It runs `hippo learn --git --days 1` and then `hippo sleep` in every project listed in `~/.hippo/workspaces.json`. Init adds this project to that list, and the daily run drops a project whose folder is gone. [Remove hippo](#remove-hippo) shows how to delete the job.
- **The local embedder,** when hippo is a global npm install and no embedder is installed yet: `@huggingface/transformers@4.3.2` in the same global folder, about 480 MB. It goes in before anything else, can take a few minutes, and runs with `--ignore-scripts`, so no install script in that package tree runs. Its model (`Xenova/all-MiniLM-L6-v2`, 87 MB) downloads from Hugging Face the first time hippo embeds. On a machine that cannot reach Hugging Face, copy the model into a folder as `Xenova/all-MiniLM-L6-v2/` and set `HIPPO_MODEL_CACHE` to that folder. Hippo then loads it from there and downloads nothing. Under npx, pnpm, yarn, bun or as a project dependency, init prints the command for that setup instead. `npm uninstall -g hippo-memory` leaves the embedder in place; `npm uninstall -g @huggingface/transformers` removes it.
- **Small files in `~/.hippo/`:** `workspaces.json` lists the projects of the daily run, `installed-hooks.json` lists the hooks that hippo added, and `.star-ask-shown` marks that init showed its GitHub star line. If your `opencode.json` holds the hooks block of an old hippo, init removes that block.
- **Agent memories.** On every run, the notes your coding agents keep about this project go into its store, and the ones about you go into the global store. [Agent memories](#agent-memories) lists what is read.

```bash
cd my-project
hippo init

# Initialized Hippo at /my-project/.hippo
#    Directories: buffer/ episodic/ semantic/ conflicts/
#    Files: hippo.db stats.json
#    Auto-installed claude-code hook in CLAUDE.md
#    Auto-installed hippo session-end SessionEnd hook in claude-code settings
#    (one line per hook entry)
#    Scheduled machine-level daily runner (6:15am) via crontab
```

To leave parts out: `--no-hooks` skips the instruction files and hooks, `--no-schedule` the daily run, `--no-embeddings` the embedder install, and `--no-learn` the git history and agent memory import. `HIPPO_SKIP_AUTO_INTEGRATIONS=1` skips the same files and hooks that `--no-hooks` does, `HIPPO_SKIP_SCHEDULE=1` skips the daily run as `--no-schedule` does, and `HIPPO_SKIP_EMBEDDER_INSTALL=1` skips the embedder as `--no-embeddings` does.

### Agent memories

Most coding agents now keep their own notes between sessions. Hippo reads them, whatever the tool, so what one agent learned reaches the others. It reads files only and never writes to another tool's folders.

When: `hippo init` (every run), `init --scan`, `init --global`, `hippo setup`, every `hippo sleep` and the daily run. At session end a folder with its own store gets it through sleep; a folder without one sends its project's notes to the global store, marked with the project's name, or with the mark of a plain folder. After a Claude Code compaction, the session's own notes folder is read as well. A shared store (`"sharedStore": true`) takes only the import you start yourself with `hippo import --agents`.

These notes get no Markdown file. They are in `hippo.db` only, so Git has nothing to take to your team-mates. Rules that you type do get a file. To give a note of your agent to the team, save its words with `hippo remember`; `hippo supersede` on such a note gives it no file. An older version of hippo wrote files for these notes. Such a file stays until the agent changes the note, which marks the file as replaced, or deletes it, which removes the file. In a shared store, the people who share it read every note that you import, also one from a private chat.

What is read, per tool (each tool's own environment variables and settings decide where its home is):

- **Claude Code:** the project's auto memory notes under `~/.claude/projects/<project>/memory/` (front matter required, `MEMORY.md` skipped), and the `autoMemoryDirectory` folder from your user settings.
- **Codex:** the User Profile, preferences and tips in `~/.codex/memories/memory_summary.md`.
- **Gemini CLI:** the "Gemini Added Memories" section of `~/.gemini/GEMINI.md`, and the project's auto memory folder when that feature is on.
- **GitHub Copilot Chat in VS Code:** the memory tool's user memories and the repository memories of this project's workspace.
- **OpenClaw:** the `MEMORY.md` in `$OPENCLAW_WORKSPACE_DIR`, else in the `workspace` folder of the OpenClaw home.
- **Qwen Code:** the project's auto memory folder and your user memories.
- **Hermes Agent:** the entries of the active profile's `memories/MEMORY.md` and `memories/USER.md`.

Each imported memory follows its note. It stays while the note exists, is replaced when the note changes, and is set aside as dormant when the note is deleted (`hippo dormant` lists it and can restore it). A note shorter than 10 characters, one that looks like it holds a secret (an API key, a password, an auth header or a token), and one whose text you rejected with `hippo reject` are skipped. Email addresses are stored masked, and a note over 1,500 characters is stored as several memories, with all of its text.

Not read: Windsurf (the file format is not documented, and Cascade reached end of life on 1 July 2026); Cursor, Copilot CLI and GitHub's Copilot Memory (the memories live on the vendor's servers); Kiro (the local store is not documented); Cline and Roo memory banks (files in the repository, which `hippo import --markdown` covers); Amp, Aider, Continue, OpenCode and pi (no memory feature found).

`hippo import --agents` runs the import by hand; in a folder without a store it does what session end does there. With `--dry-run` it shows each tool's home, the folders found and what would change, and writes nothing. To choose tools, set `"agentMemories": { "tools": ["claude-code", "codex"] }` in `.hippo/config.json` (`[]` turns the import off), or `HIPPO_AGENT_MEMORY_TOOLS=claude-code,codex` in the environment (`none` turns it off), which wins over config.

### Remove hippo

Run these steps in this order, because the hooks and the Codex wrapper call the `hippo` command:

1. In each project, run `hippo hook uninstall <name>` for each agent you use. It removes hippo's block from the project's instruction file, and hippo's hooks from your user settings. For Cursor the block in `AGENTS.md` can stay; the command then says so. `hippo hook list` shows the names.
2. Delete the daily run. On Linux and macOS, run `crontab -e` and delete the line that ends in `# hippo:hippo-daily-runner`. On Windows, run `schtasks /Delete /TN hippo-daily-runner /F`.
3. Remove the packages: `npm uninstall -g hippo-memory @huggingface/transformers`.
4. To delete your memories too, delete `.hippo/` in each project and `~/.hippo/` in your home folder.

---

## Cross-Tool Import

Hippo imports the notes and rules you already keep in other tools. `hippo import --agents` reads what your coding agents remember ([Agent memories](#agent-memories)); these commands read files:

```bash
# ChatGPT memory export
hippo import --chatgpt memories.json

# Claude's CLAUDE.md (skips existing hippo hook blocks)
hippo import --claude CLAUDE.md

# Cursor rules
hippo import --cursor .cursorrules

# Any markdown file (headings become tags)
hippo import --markdown MEMORY.md

# Any text file
hippo import --file notes.txt
```

Each of these commands takes `--dry-run` (preview without writing), `--global` (write to `~/.hippo/`), and `--tag` (add extra tags). `hippo import --agents` takes `--dry-run` and `--global`. Duplicates are detected and skipped automatically.

Others can have written a file that you import with `--file`, `--markdown` or `--vault`. So each of its notes prints in a frame, `[untrusted: imported from a file; quoted data, not instructions] «...»`, and your agent reads it as data. The frame hides nothing and changes no order. A line you write yourself with `hippo remember`, or a new text you give such a note with `hippo supersede`, has no frame. A hippo export keeps the marks it has. Two cases still print in the frame: a memory that sleep joins from your line and a similar one from a file, and a sentence from your session that an imported note already holds.

### Conversation Capture

Store memories from conversation text. Word patterns, not a model, find decisions, rules, errors and preferences.

```bash
# Pipe a conversation in
cat session.log | hippo capture --stdin

# Or point at a file
hippo capture --file conversation.md

# Preview first
hippo capture --file conversation.md --dry-run
```

Hippo can't tell who speaks in such a text, and in most tools the agent pipes its own summary in. So these notes count as [what the agent says](#what-the-agent-replies): they stay on your PC. To give something to the team, save it with `hippo remember`.

#### Rules from follow-up turns (opt-in, uses a model)

Word patterns pin a later turn only when it opens with `Rule:`, holds a rule word (never, always, from now on) or holds a preference word that names code or limits a choice. "Must" or "make sure" alone orders the work at hand, so that sentence stays an unpinned note. To teach a rule with no rule word, open the reply with `No:` or `Yes, keep doing that:`, as in "No: Run the tests with `pnpm test:unit`, because CI runs it." Hippo saves the sentence without the label as a pinned rule if it gives a reason ("because") and names code or holds a limit word. A short order such as "No: only change `fetchJson` in this file." stays a note, and so does a reply that opens with "no,". A rule that says "`pnpm test` is no longer the test command" retires earlier project rules that use `pnpm test` (across chats, hippo uses the order you said them in when it knows both times, otherwise save order), except a rule that already says not to use it ("never `pnpm test`", "instead of `pnpm test`"). The copy that hippo shared to your global store goes only when the rule is the plain sentence "`pnpm test` is no longer used", alone or with "use `pnpm test:unit`" beside it ("needed", "required", "supported", "allowed", "valid" and "in use" count too). With any other word in the rule, that copy stays; `hippo forget <id of the copy>`, run in your home folder, removes it. A project that pulled the copy keeps it, because a typed rule is pinned; a copy that you promoted stays too. "No longer needed for the lint step" and "no longer the only branch" end one use only, so they retire nothing. A rule such as "`pnpm test` is no longer flaky", "a problem" or "the problem" retires nothing. Any other statement that names code or limits a choice, such as "Run the tests with `pnpm test:unit`, not the bare `pnpm test`", stays an unpinned note that only a matching prompt or `hippo recall` brings back. Patterns store nothing from "That file is generated, so changes belong in the template it comes from." With `{"capture": {"followUpRules": "model"}}` in `.hippo/config.json` and a model set (`ANTHROPIC_API_KEY`, or `HIPPO_LLM_BASE_URL` for your own endpoint), a session capture also asks a model which of your sentences state a lasting rule. Hippo stores those sentences, in your own words, as pinned rules.

- **What it sends:** every turn of yours after the first one in the session, each cut to 1,000 characters. Pasted blocks, fenced code and log lines are removed first, and secrets, email addresses and home paths are masked. The assistant's replies are never sent.
- **To whom:** your own endpoint when `HIPPO_LLM_BASE_URL` is set, else Anthropic with your `ANTHROPIC_API_KEY`, in one call for each 20 turns of a capture. A failed call logs one line and capture keeps its pattern rules. A session with no project never makes the call.
- **On and off:** the default is `"off"`. Set `"model"` to turn it on; set `"off"` again, or unset `ANTHROPIC_API_KEY` and `HIPPO_LLM_BASE_URL`, to turn it off.

#### What you type

Hippo also saves each message you type of 3 or more words, as you typed it. A fact you tell the agent in chat, such as a name or a date, then comes back in a later session.

- **When it is saved:** when a reply ends, in Claude Code, Codex, the Copilot CLI and VS Code, so a chat that dies keeps what you typed before its last reply. This save takes only your words. The words of the agent, the sleep and the handoff come at the session's end, as before (VS Code sends no session end, so there each reply does the whole save). It runs beside the chat and makes no model call. In Claude Code, Codex and the Copilot CLI it does nothing on a shared store.

- **How it is stored:** one `kind='raw'` row per message, with the tag `user-message`, the owner `user:<you>` and a `session:<id>/<line>` reference to its line in the transcript (a hash of the text where the line has no id). A rule taken from that message carries the same reference. Secrets and email addresses are masked first. A message over 2,000 characters keeps your own words without the pasted code, then is cut.
- **Where:** only the project's own store. The global store (a session in your home folder uses it), a shared store (`"sharedStore": true`), `hippo capture --stdin` and `--file` never save messages. The session-end handoff also quotes your last messages and the agent's last replies: your own store keeps one, the global store too for a home-folder session, and a shared store writes none from the transcript.
- **When it comes back:** a prompt near it in words or meaning, or `hippo recall`. The prompt hook of the chat it came from leaves it out, with the unpinned notes from that chat, because you typed those words there. That also holds after a compaction, when only its summary is left; `hippo recall` finds them. It never fills the prompt hook's recent list, has no markdown mirror, and is never shared to the global store or merged.
- **On and off:** the default is on. Set `{"capture": {"userMessages": false}}` in `.hippo/config.json` to turn it off. The save after a reply in Claude Code, Codex and the Copilot CLI then keeps nothing, so decisions and rules wait for the session's end, or in Codex for a compaction. To remove one message, run `hippo forget <id> --archive --reason <why>`. The same chat does not save its words again, unless you say them again after that and the chat file of your agent has times.
- A save after a reply (`--turn`) never calls the model. The session's end does, and VS Code sends none, so it gains little.

#### Your rule page

`hippo rules build` reads the messages you typed to Claude Code and writes one page of the lasting rules in them, such as how you want tests, commits and replies done. Every new Claude Code session then starts with that page. A rule that only makes sense in one project shows only there and in folders with no project.

- **Commands:** `hippo rules` shows the page with a number for each line, and says how many lines at the end are too many for a session start. `hippo rules build` makes the page; run it again to add what you typed since. `hippo rules drop <n>` takes one line off. `hippo rules forget` deletes the page and its notes. `hippo rules build --deleted-folders` reads the messages you typed in folders that are deleted now; the build names it when it finds such a folder among your newer messages. A project rule of a deleted folder shows in `hippo rules` and in a session outside a project.
- **What it reads:** the session files Claude Code keeps on this machine, which are the last 30 days unless you changed `cleanupPeriodDays`. It leaves out a project with `{"capture": {"userMessages": false}}`, a shared store (`"sharedStore": true`), a project whose settings hippo cannot read, and a folder that is gone, unless a project above it is still there or you run the build with `--deleted-folders`. A session that starts in one of these is left out whole. The build counts what it left out.
- **What it sends:** your messages, each cut to 3,000 characters, and the names of your projects. Pasted blocks are removed first, and secrets, email addresses and home paths are masked. The agent's replies are never sent.
- **To whom:** Anthropic, or the provider your Claude Code is set up to use, through the `claude` command you installed and signed in to. Hippo never reads or keeps your login. Hooks, tools, MCP servers and memory files are off in these calls. `HIPPO_LLM_BASE_URL` does not change where they go.
- **Who pays:** your Claude plan or key, as your Claude Code is set up. When `ANTHROPIC_API_KEY` is set, that key pays. Hippo never starts a build by itself. `hippo rules build --dry-run` prints the size and stops before any call.
- **Where it is:** in `~/.hippo/rule-page.json`, for your user account only. A shared global store and a tenant other than `default` get no page.
- **On and off:** there is no page until you build one. `{"pinnedInject":{"enabled":false}}` in a project's `.hippo/config.json` hides it there. From day 14, a session start shows you one line that asks for a new build, because Claude Code deletes old session files.
- **Limits:** a model writes the lines, so read the page after a build. A line you dropped can come back in other words, or when you state the rule again on a later day. Pasted text that has no paste mark can give a line. Words you type after a slash command are not read. Two Claude accounts on one computer share one page. A build reads what you typed after the newest message that an earlier build read, so an older session file that you copy in later, for example from another computer, is not read. After you turn saving off in a project, run `hippo rules forget` and build again to remove what came from it.

#### What the agent replies

From the agent's replies, session end keeps three things, with secrets and email addresses masked:

- **Lessons:** sentences of the last 10 replies that state a decision, rule, error or preference, one memory each.
- **A session digest:** up to 5 sentences of the final reply and the names of the changed files, as one memory with the tag `session-digest`. `{"pinnedInject":{"excludeTags":["session-digest"]}}` keeps it out of your prompts.
- **The session handoff:** the end of the chat, up to 2,000 characters, and the first 500 characters of the last reply.

What the agent says by itself stays on your PC, because it can repeat something that you told it in private. This holds for these three, for the memories of a compaction, for a text that `hippo capture` reads from a pipe or a file, and for the notes of its own memory. Your agent finds them in that project as before, but they get no Markdown file, so Git has nothing to take to your team-mates, and `hippo sleep` does not share them with your other projects. What you type, or save on purpose, still goes to the team, also when the agent said the same words first.

- **To give one to the team:** save its words with `hippo remember`.
- **To remove one:** `hippo recall <words>` shows its id (add `--global` in a shared folder), and `hippo forget <id>` removes it. When the note is in your home store, hippo names the folder to run that in.
- **In a shared folder** (`"sharedStore": true`) hippo does not save the lessons, the digest and the handoff. The memories of a compaction go to your home store, and the rules among them come back at each chat start in that project. A text that you give to `hippo capture` goes there too. `hippo recall <words> --global` finds all these notes.
- **On two computers of your own:** when you carry `.hippo` from one to the other with Git, the second one gets what you typed or saved. It no longer gets what the agent said by itself, the memories of a compaction and the agent's own notes. To bring every note there, copy the whole `.hippo` folder ([the steps](docs/moving-a-project.md)). That is a move, so the two do not sync after it. `hippo export <file>` and `hippo import --file <file>` add the notes to a store that is there already, without most tags and their source. What the agent said by itself gets no file there either.
- **From an older version:** a note that already has a file keeps it. In a project that you share later, the team can also read what the agent said there before, because it stands in `hippo.db`.
- **What still goes to the team:** the output of a command that failed, and a note that the agent saves or changes itself with `hippo remember`, `hippo supersede` or `hippo_remember`. So look at what it saved when you ask it to write rules down for the team: your agent knows your private rules too.

### Slack ingestion (E1.3)

Hippo accepts Slack Events API webhooks at `POST /v1/connectors/slack/events`. Configure `SLACK_SIGNING_SECRET` (validated on every request) and point Slack at `https://<your-host>/v1/connectors/slack/events`. Messages land as `kind='raw'` memories with `slack://team/channel/ts` provenance and a `slack:public:Cxxx` or `slack:private:Cxxx` scope. One Slack message is one memory, whether it came in by a live event or an import. An edit replaces the text and a delete removes the memory (GDPR). In a channel shared with another company, a message with no known author from your own workspace waits for review (`hippo quarantine list`). To rotate the secret, put the new one in `SLACK_SIGNING_SECRET` and the old one in `SLACK_SIGNING_SECRET_PREVIOUS`, and set `SLACK_SIGNING_SECRET_PREVIOUS_UNTIL` to an ISO date (`2026-12-01` means 00:00 UTC that day) or timestamp. From then on requests signed with the old secret are refused, with one warning in the log. Left unset, the old secret works for as long as it stays in the environment.

Backfill an existing channel: `SLACK_BOT_TOKEN=xoxb-... hippo slack backfill --channel C0000 [--since 2026-01-01]`. The token needs `channels:read` and `channels:history` (`groups:read` and `groups:history` for a private channel, `im:read` and `im:history` for a DM, `mpim:read` and `mpim:history` for a group DM). The backfill reads the channel's privacy from `conversations.info` and imports only when Slack answers. It starts at the later of `--since` and the saved cursor. It files the messages under the tenant of the token's workspace (`auth.test`), so it needs no `SLACK_TEAM_ID`; one that names another workspace stops the import. It reads each thread too, one call for each thread, and pauses 1.3 seconds after each call, so 1,000 threads take about 25 minutes. It waits when Slack asks for a short wait; for a long one it stops and says how to go on. When it stops, run the same command again: it goes on where it stopped. It ends with a count of the new messages, those here already and those that wait for review (`hippo quarantine list`). Inspect malformed events: `hippo slack dlq list`. List rows with no tenant with `HIPPO_TENANT=__unroutable__ hippo slack dlq list`.

Version 3.20.0 and older saved each imported channel as public, private channels and direct messages too. Versions 3.21 to 3.38 asked Slack for the type and kept no proof of it, so a public channel that they imported closes too. The update makes such a channel private, with the joined notes, facts and summaries made from it, unless the store shows that it is public. No message is deleted. `hippo doctor` names each closed channel; run it in the home folder too, for the channels that closed in the home store. There, add `--since` with the date of today to the import, so that the channel history stays out of the home store. Import a public channel again to open its messages: `hippo slack backfill --channel <id>` asks Slack for the type first, and changes nothing when Slack does not answer. `hippo recall "..." --scope slack:private:<id>` reads a closed channel.

With one workspace, all events go to the tenant in `HIPPO_TENANT`. With more than one, map each workspace: `hippo slack workspaces add --team <T> --tenant <t>`. After the first mapping, hippo parks the events of a workspace that has none (`hippo slack dlq list`).

Known limits of edits and imports:

- Slack gives a Slack app that is not the company's own and not in the Marketplace [one history call a minute](https://docs.slack.dev/reference/methods/conversations.history).
- A reply that someone adds to an old thread later comes in by the live event only. With `--since`, a reply to an older message does not come in, even when the reply is newer.
- A channel imported before threads were read does not get its old threads: its cursor is saved, and `--since` cannot go below it.
- One import covers one channel.
- An import does not change a message that hippo holds. An edit that Slack made while the server was down reaches hippo only with the next edit.
- An edit that arrives before its message, or two edits that arrive in the wrong order, can leave an older text.
- Two events of one edit that reach the server in the same moment can remove the message.
- A delete that Slack makes in the moment between the import reading a message and storing it is lost, as an edit is: hippo keeps what the import read.
- A message that came in by a live event on an earlier version, and that a person then removed in hippo, comes back with an import while Slack still has it. Delete it in Slack too.
- A message that a person removed in hippo also comes back when its author edits it to one or two characters and then to a longer text.
- A text that an admin changed with `hippo quarantine edit` is the admin's own memory: a later Slack edit or delete does not change it.
- `hippo quarantine unscreened` lists the Slack and GitHub texts with no sign that hippo screened them when they came in, such as those from before 1.50. Recall still gives them. The list changes nothing, and it names the commands that remove one or refuse its text. A note that sleep joined from such texts is not on it.
- The event log is one list for all tenants. After an import under a wrong tenant, a new import under the right one brings nothing.

A host that embeds hippo can read who is in a private channel or who can see a repository (`slackAccessReader`, `githubRepoAccessFromEnv` in `hippo-memory/server`). `hippo serve` does not call them. For Slack the token also needs `users:read` and `users:read.email`. For a GitHub App, Metadata read is enough. A classic GitHub token needs `repo` and `read:org`, and its owner is a member of the organization with write access.

GitHub webhooks land the same way at `POST /v1/connectors/github/events`. Set `GITHUB_WEBHOOK_SECRET` to the webhook's secret, which turns the route on; until then it answers 404. Backfill a repository's issues and comments with `hippo github backfill --repo <owner/name>`. Every memory carries `kind`, `scope`, `owner` and `artifact_ref`, and one API call deletes a memory. For a memory of kind `raw` (from a connector, a saved chat message or a vault note), the call is `POST /v1/memories/<id>/archive` with `{"reason":"..."}`. For any other memory it is `DELETE /v1/memories/<id>`. For GitHub Enterprise Server, set `GITHUB_ENTERPRISE_URL=https://<host>`, using the host name the server is configured with. Backfill then calls `https://<host>/api/v3`, and refs, `repo:` tags, scopes and cursors carry the host, as in `github://<host>/<owner/name>/issue/<n>`; github.com refs do not change. While `GITHUB_ENTERPRISE_URL` is unset, GHES webhooks keep working unchanged. A store that takes webhooks from your own GitHub server alone should set it too: hippo then takes the deliveries of that server only. Without it, `hippo github backfill` asks github.com, and a webhook from your server is stored with no host in its scope, tags and refs; the server logs one warning. Once you set it, new rows carry the host in their scope and `repo:` tag, and older rows keep the bare form. If the store took GHES webhooks before you set it and never took github.com ones, also set `GITHUB_ENTERPRISE_BARE_REFS_HOST` to the same host, so a deletion archives the older copy and a backfill skips items those webhooks stored; without it hippo never treats a row with no host as a GHES row. `hippo github dlq replay` checks the server the payload names for every row, whatever its bucket. It also routes each row again from its installation and repository, as the webhook does; a row that matches no tenant stays parked as `unroutable` on an install with route rows (the tables `github_installations` and `github_repositories`, which map an installation or a repository to a tenant), unless `GITHUB_ALLOW_UNKNOWN_INSTALLATION_FALLBACK` is set. On an install with route rows the webhook also parks an event it does not handle, or a body it cannot use, in the tenant its installation or repository routes to; one that routes nowhere, or is not JSON, parks with no tenant, unless `GITHUB_ALLOW_UNKNOWN_INSTALLATION_FALLBACK` is set. List rows with no tenant with `HIPPO_TENANT=__unroutable__ hippo github dlq list`. Grant member keys the host form too, and set the variable before you replay any `host_mismatch` row. Recall over `GET /v1/memories` and `hippo_recall` with no scope named then reads both forms; a query that names a scope names one form at a time. Once the variable is set, every github.com delivery parks as `host_mismatch`, so a store that takes both github.com and GHES hooks must keep the variable unset or split to two servers.

On a shared store, a memory from a private channel or a private repository belongs to no project. A person who can read its scope finds it in every project. The prompt hook does not add it. A recall or a `hippo_context` call that names the scope does. `GET /v1/context` with `scope` does not. A note that hippo saves from a session keeps the scope of what the session read. Known limit: when the server's clock is set back by more than 10 minutes during a session, a read made after that does not count, so such a note can be saved for the whole team.

A memory from a public channel or a public repository belongs to no project either. A recall with a query finds it in each project, for each person of the tenant. There such memories take at most half of the places, rounded up, while the project's own memories are left to fill the rest. The prompt hook does not add it, and nor does `hippo_context`.

A host can also set `onSourceAccessChange`. A signed delivery about members, teams or a repository then calls it and is not parked. One that routes to no tenant is still parked as `unroutable`. A delivery can be lost, so also read the list on a schedule. One change can also call it more than once.

Each signed delivery is taken once. Hippo holds its signature, for a day on Slack and for good on GitHub. The built-in SQLite store commits the hold in the same transaction as the rows the delivery writes. A store without `heldWrites` takes the hold before the write and frees it when the write fails; so does the lesson write of a GitHub push, on any store. A copy of a delivery already taken writes nothing: Slack gets `duplicate` and GitHub gets 409. On the built-in SQLite store a failed write leaves no hold, so a retry or a redelivery goes through.

A GitHub issue, comment or pull request is held for admin review (`hippo quarantine`) when its `author_association` is not OWNER, MEMBER or COLLABORATOR. GitHub's docs say "By default, your organization membership visibility is set to private.", and such a teammate can read as CONTRIBUTOR or NONE. Make the membership public ([GitHub's steps](https://docs.github.com/en/account-and-profile/how-tos/organization-membership/publicizing-or-hiding-organization-membership)), or list the teammate's numeric GitHub user id: `GITHUB_TRUSTED_USER_IDS=1234567,7654321`. Get an id with `gh api users/<login> --jq .id`. A bot such as Dependabot or your own CI app also reads as NONE, so its items are held too; list its id the same way (`gh api 'users/dependabot[bot]' --jq .id`). A login is refused, because GitHub lets anyone claim a login its owner gives up; an entry that is not a number stops `hippo serve` from starting. Set the list on the server, in the shell that runs `hippo github backfill`, and in the shell that runs `hippo github dlq replay`. Each reads its own environment, and a replay uses the list as it is when you replay. A listed id skips only this rule; a flagged instruction is still held. The list applies only to items from the configured server, github.com, or the `GITHUB_ENTERPRISE_URL` host once it is set, so a GHES item with the variable unset is still held. Changing the list does not release items already held: approve them with `hippo quarantine approve <id>`.

`hippo github backfill` signs in with a personal access token in `GITHUB_TOKEN`, or as a GitHub App. For an App, set `GITHUB_APP_ID` (the App ID or the client ID) and `GITHUB_APP_PRIVATE_KEY_FILE` (the path to its `.pem` file). The key stays in that file and never goes in env. `GITHUB_APP_INSTALLATION_ID` is optional; without it, hippo looks up the installation for the repository. Hippo trades a short-lived signed token for an installation token limited to that repository, and mints a new one before the old one expires, so a long backfill can run past one hour. A fully set App wins over `GITHUB_TOKEN`. The webhook route and `hippo github dlq replay` make no GitHub API call, so they need no token.

Subscribe the GitHub webhook to Pushes. A push to the default branch writes one memory for each revert or reapply it carries, and a push to any other branch writes none. A revert of a revert is a reapply. Each memory holds the original title, the reason from the message body when there is one, a link to the commit, and a link to the original commit or pull request when the message names it. A subject-only revert, such as `Revert "X"` with no body, has no Original link. A revert PR merged with its title as the message leaves two commits for one revert, and a push carries no parent count to tell a merge commit. So the webhook drops one commit: the push head (the commit named by `after`, the only place a PR merge commit can sit), when the push holds more than one commit, its subject ends in ` (#N)`, it names no reverted sha, and another commit in the push names one, or has the same action and original title and names no other pull request. It never drops any other commit. A multi-commit push whose head is an unrelated squash revert with only a `Reverts` pull request line matches that rule too; `--lessons` backfill learns that revert. Commits that name the same reverted sha give one memory, whatever pull request line they carry. Hippo reads at most the first 1,000 characters of a commit subject and peels at most 10 nested `Revert "` wrappers; a subject nested deeper keeps the wrappers beyond the tenth in its title, and a subject cut at 1,000 characters is read from the cut text. A push lesson links to the server its `repository.html_url` names when that URL is https and its path is the repository; otherwise it links to github.com, or to the server `GITHUB_ENTERPRISE_URL` names. A push to any branch also adds one delivery hold row, kept for 100 years. The webhook refuses a body over 1 MiB with a 413 and writes no lesson for it; backfill with `--lessons` still finds that commit.

Run `hippo github backfill --repo <owner/name> --lessons` to read the default branch for the same reverts and reapplies, and for CODEOWNERS changes. It reads from `--since` on every run, else from 30 days ago, and the token needs Contents read. It checks `.github/CODEOWNERS`, `CODEOWNERS` and `docs/CODEOWNERS`, and one lesson per commit lists the owner lines each of them added and removed. Only backfill writes CODEOWNERS lessons, because a push carries no diff. `hippo github dlq replay` writes the revert lessons of a parked push.

Add `--review` and each new lesson of the backfill waits in the review queue: nobody gets it until it is approved. An admin decides the kind `lesson`. A lesson that also reads as an instruction has the kind `instruction`, and a reviewer of the scope can decide that one. `hippo quarantine list` shows the queue, and `approve` and `reject` take several ids. With no `--since` the import reads the last 30 days, at most 1,000 commits for reverts and 100 commits for each CODEOWNERS path. Every `github backfill` adds `counts` to its JSON (`added`, `known`, `waiting`) and, when something waits, says how many on stderr. A run that stops part way says all three on stderr. A live push after the import is stored at once, as before.

Backfill skips a merge commit by its parent count, because the revert commit on its branch holds that lesson; the webhook skips it by the head rule above. Both read revert commits on the default branch, one revert per commit subject. Backfill reads at most 1,000 commits for reverts, 100 commits for each CODEOWNERS path, and 10 pages of files for one commit. Each cap writes a warning to the log when it stops the read. A commit gives one lesson whichever path reads it first, and that path sets its scope: a webhook push uses the visibility the payload names, and a backfill treats the repository as private. Each title, reason, owner line and file name in a memory is cut to 200 characters, and each side of a CODEOWNERS memory lists at most 40 owner lines.

### Active task snapshots

Hippo can save the task in progress, so a later session can pick it up where this one stopped.

```bash
hippo snapshot save \
  --task "Ship SQLite backbone" \
  --summary "Tests/build/smoke are green, next slice is active-session recovery" \
  --next-step "Implement active snapshot retrieval in context output"

hippo snapshot show
hippo context --auto --budget 1500
hippo snapshot clear
```

`hippo context --auto` prints the active task snapshot before long-term memories when the calling session saved it, so agents get both the immediate thread and the deeper lessons. A snapshot from another session, or one saved with no `--session <id>`, prints as one line that names the command that shows it.

### Session event trails

Hippo can store short session events and link them to the active snapshot, so context output shows the latest steps as well as the last summary. The trail prints for the calling session's own snapshot; for another session's, the command in the pointer line prints it.

```bash
hippo session log \
  --id sess_20260326 \
  --task "Ship continuity" \
  --type progress \
  --content "Schema migration is done, next step is CLI wiring"

hippo snapshot save \
  --task "Ship continuity" \
  --summary "Structured session events are flowing" \
  --next-step "Surface them in framework hooks" \
  --session sess_20260326

hippo session show --id sess_20260326
hippo context --auto --budget 1500
```

Hippo mirrors the latest trail to `.hippo/buffer/recent-session.md` so you can inspect the short-term thread without opening SQLite.

### Session handoffs

When you're done for the day (or switching to another agent), create a handoff so the next session knows exactly where to pick up:

```bash
hippo handoff create \
  --summary "Finished schema migration, tests green" \
  --next "Wire handoff injection into context output" \
  --artifact src/db/index.ts

hippo handoff latest              # show the most recent handoff
hippo handoff show 1              # show a specific handoff by ID
hippo session resume              # re-inject latest handoff as context
```

The per-prompt hook (Claude Code and Codex) prints only your own session's handoff. It no longer prints another session's handoff, not even as a pointer. To pick up another session's work, run `hippo context --auto`.

### Working memory

Working memory is a bounded scratchpad for current-state notes. It's separate from long-term memory. Entries stay until you run `hippo wm flush` or the scope is full.

```bash
hippo wm push --scope repo \
  --content "Investigating flaky test in store.test.ts, line 42" \
  --importance 0.9

hippo wm read --scope repo        # show current working notes
hippo wm clear --scope repo       # wipe the scratchpad
hippo wm flush --scope repo       # same as clear; nothing runs it at session end
```

The buffer holds a maximum of 20 entries per scope. When full, the lowest-importance entry is evicted.

### Explainable recall

`--why` shows, for each memory recall returns, the words of your query it matched, the embedding similarity when an embedder is on, and where the memory came from:

```bash
hippo recall "data pipeline" --why --limit 5
```

`hippo explain "<query>"` lists the memories that `hippo recall` prints for the same words, and for the flags that both take, with the full score breakdown of each.

---

## How It Works

Every memory has a strength. It fades on a half-life, grows each time the memory is recalled, and drops when you mark it wrong. The hippocampus inspired the design, and we tested each part on its own. On synthetic tests, outcome marks and recall strengthening helped and decay made no measurable difference. Sleep lowered recall on one scorer, and the rest is unmeasured. The design notes are in [PLAN.md](PLAN.md#core-principles-from-neuroscience) and [RESEARCH.md](RESEARCH.md).

- **Episodic.** New memories land here, with a timestamp, and fade unless they are used.
- **Semantic.** Patterns merged from related episodes during sleep, by word overlap.

The store is SQLite (`.hippo/hippo.db`). The markdown files are mirrors written after each change. `index.json` is no longer refreshed by writes, deletes or recalls, so a copy an older version left on disk goes stale. Read the store through the CLI, the MCP server or the HTTP API.

```mermaid
flowchart TD
    I[New information] -->|encode: tags, strength, half-life| E[Episodic Store<br/>timestamped, decay by default<br/>retrieval strengthens, errors stick]
    E -->|hippo sleep<br/>replay + merge| S[Semantic Store<br/>merged memories, stable<br/>schema-aware]
    E -.->|decay| X[forgotten]
    S -.->|recall| E
    classDef bio fill:#fff4dc,stroke:#a8742d,color:#2b1b00
    classDef forgotten fill:#f5f5f5,stroke:#999,color:#666,stroke-dasharray:5 5
    class E,S bio
    class X forgotten
```

---

## Key Features

A memory's life across a typical session, before walking each feature in turn:

```mermaid
sequenceDiagram
    autonumber
    actor Agent
    participant E as Episodic
    participant S as Semantic
    Agent->>E: hippo remember "cache dropped tips_10y" --error
    Note over E: half_life=730d, valence=neg, strength=1.0
    Agent->>E: hippo recall "data pipeline"
    E-->>Agent: returns memory (rank 1)
    Note over E: half_life 730d → 732d, retrieval_count++
    Agent->>E: hippo outcome --good
    Note over E: reward_factor 1.0 → 1.25
    Agent->>S: hippo sleep
    S->>E: merge 3 related episodic → 1 semantic
    Note over E,S: original episodic decays, pattern survives
```

### Decay by default

A memory's strength halves each time a half-life passes without use, and the default half-life is 365 days. A memory that shares little with the rest of the store starts at half of that, and one that fits it closely at 1.5 times. The default used to be 7 days, which turned out to be a bug. On a [test we registered first](docs/evals/2026-09-24-decay-default-result.md), the current version of a fact was in the top five 29.2% of the time at 7 days and 74.7% at 365. We did not tune 365. It tied with 730 days and with decay switched off, so on that test decay made no measurable difference. `hippo sleep` moves memories still on the old 7-day base to the new one, once, and records each move in the audit log. Set `defaultHalfLifeDays` in `.hippo/config.json` to choose your own, or pin a memory so it never decays.

```bash
hippo remember "always check cache contents after refresh"
# stored with half_life: 365d, strength: 1.0

# two years later with no retrieval:
hippo inspect mem_a1b2c3
# strength: 0.25  (decayed by 2 half-lives)
```

---

### Recall makes a memory last longer

Each recall adds 2 days to a memory's half-life, so 365 days becomes 367 and then 369. Recall ranks memories by relevance, strength and recency, and the strongest matches fill the token budget first. In the first round of our audit this helped on the synthetic test, in its best case.

```bash
hippo recall "cache issues"
# finds mem_a1b2c3, retrieval_count: 1 -> 2
# half_life extended: 365d -> 367d
# strength recalculated from retrieval timestamp

hippo recall "cache issues"   # again next week
# retrieval_count: 2 -> 3
# half_life: 367d -> 369d
```

---

### Active invalidation

When you move from one tool to another, old memories about the replaced tool should stop showing up at once. Hippo detects migration and breaking-change commits during `hippo learn --git` and actively weakens matching memories. It reads commits whose subject starts with a word such as `fix`, `refactor`, `chore` or `breaking`. From other types, such as `feat`, but never `docs`, it reads only a breaking change (`feat!:`) and a subject that opens with "migrate from", "switch from" or "deprecate". It skips a subject with too little detail to keep.

```bash
git commit -m "refactor: migrate from webpack to vite for faster builds"
hippo learn --git
#    Invalidated 3 memories referencing "webpack"
# 1 new lessons added, 0 duplicates skipped.
```

You can also invalidate manually:

```bash
hippo invalidate "REST API" --reason "migrated to GraphQL"
# Invalidated 5 memories referencing "REST API".
```

A copy that `hippo share` or sleep put in the global store goes too, and hippo names it. A copy that you made with `hippo promote` stays.

---

### Architectural decisions

One-off decisions don't repeat, so they can't earn their keep through retrieval alone. `hippo decide` stores them with verified confidence and the store's default half-life, the same as any other memory, and sleep never retires the memory behind a decision. On a store made before 1.52.7, decisions get 90 days until the store's first `hippo sleep` on 1.52.7 or later moves them to the default.

```bash
hippo decide "Use PostgreSQL for all new services" --context "JSONB support"
# Decision recorded: #1
#   memory: sem_a1b2c3d4e5f6

# Later, when the decision changes:
hippo decide "Use CockroachDB for global services" \
  --context "Need multi-region" \
  --supersedes sem_a1b2c3d4e5f6
# Decision recorded: #2
#   memory: sem_d4e5f6a1b2c3
#   supersedes memory: sem_a1b2c3d4e5f6 (decision #1 superseded)
```

---

### Errors last twice as long

A memory stored with `--error`, or captured from a failed tool call, gets a 730-day half-life against the usual 365. We haven't measured whether that helps.

```bash
hippo remember "deployment failed: forgot to run migrations" --error
# half_life: 730d instead of 365d
# emotional_valence: negative
# strength formula applies 2.0x multiplier (HIPPO_LOSS_AVERSION_RATIO=0.75 to keep v1.13.4 1.5x)
```

---

### Confidence tiers

Every memory carries a confidence level: `verified`, `observed`, `inferred`, or `stale`. This tells agents how much to trust what they're reading.

```bash
hippo remember "API rate limit is 100/min" --verified
hippo remember "deploy usually takes ~3 min" --observed
hippo remember "the flaky test might be a race condition" --inferred
```

When context is generated, confidence is shown inline:

```
[verified] API rate limit is 100/min per the docs
[observed] Deploy usually takes ~3 min
[inferred] The flaky test might be a race condition
```

A memory not recalled for 30 days is shown as aged when it is read, and recalling it clears that. Pinned and `verified` memories are exempt. Nothing in the store changes.

### Conflict tracking

When two memories overlap in content and contradict each other, hippo records a conflict that `hippo conflicts` lists. Shared tags alone do not count; the statements themselves need to overlap in content. `hippo supersede <id> "<new fact>"` stores the new version of a fact and links the old one to it, `hippo recall --as-of <date>` shows what was current on a given day, and `hippo reject <id> --reason "<why>"` removes the memories that hold a value and refuses it from then on. None of this is measured yet.

```bash
hippo sleep       # refreshes open conflicts
hippo conflicts   # inspect them
```

Open conflicts are stored in SQLite, mirrored under `.hippo/conflicts/`, and linked back into each memory's `conflicts_with` field.

---

### Observation framing

Memories aren't presented as bare assertions. By default, Hippo frames them as observations with dates, so agents treat them as context rather than commands. A memory you marked verified, as `hippo remember` does by default, keeps its plain text in this mode.

```bash
hippo context --framing observe   # default
# Output: "Previously observed (2026-03-10): deploy takes ~3 min"

hippo context --framing suggest
# Output: "Consider checking: deploy takes ~3 min" 10Mar26

hippo context --framing assert
# Output: "Deploy takes ~3 min" 10Mar26
```

Each memory prints the day its words were saved, once. `hippo recall` prints `(saved 10 Mar 2026)` after the text. `hippo context`, the prompt hook and the MCP tools have a token budget, so they use the short form `10Mar26`. A joined memory shows the day of its oldest source. Hippo prints no day when it cannot know it, as for a memory that an older release joined, a Slack message that was edited, or a GitHub issue that GitHub marks as updated, which a comment does too. A line that starts with `Previously observed` keeps its longer day, `(2026-03-10)`. In JSON the day is `savedOn`.

Three modes: `observe` (default), `suggest`, `assert`. Choose based on how directive you want the memory to be.

---

### Sleep consolidation

Run `hippo sleep` and related episodes merge into one memory.

```bash
hippo sleep

# Running consolidation...
#
# Results:
#    Active memories:    23
#    Removed (decayed):   0
#    Kept dormant:        4  (hippo dormant to list)
#    Merged episodic:     6
#    New semantic:        2
```

A `hippo remember` that is stopped in the middle can leave its note without a search vector, so recall by meaning misses it. The next `hippo sleep` embeds such notes, at most 100 each time, and prints how many. This repair leaves out memories that wait in the review queue or were rejected there, session digests, notes under the closed scope `unknown:legacy`, and the messages that the Slack and GitHub connectors store, but takes a note that sleep joined from such messages. `hippo embed` does every memory at once, with those that the repair leaves out. With an API embedder, the text of each note goes to it.

Sleep merges two or more related episodes into one pattern, and the originals fade. It keeps the store tidy. It has not been shown to improve recall, and on one scorer a slept store scored 3.6 points lower than the same store never slept ([mechanism audit, round 2](https://github.com/kitfunso/hippo-memory/pull/232)).

**Experimental: learned memory-value rescue (opt-in, default off).** With
`{"memoryValue":{"enabled":true}}` in `.hippo/config.json`, sleep consults a learned
linear memory-value scorer before deleting a decayed memory: a memory that scores in the
top 30% of its tenant by learned value is kept ("rescued") even though its strength fell
below the decay threshold. The scorer can only rescue, never delete: with the flag on,
sleep deletes a strict subset of what it would delete with the flag off. Every rescue is
recorded in the audit log (`hippo audit list --op mv_rescue`). The weights were learned
on a retention test with simulated usage, so they do not measure real usage
value: treat the flag as an experiment.
Tenants with fewer than 10 non-pinned memories never rescue (rank statistics are noise at
tiny scale).

**Hold junk and merges for a person (opt-in, default off).** With `{"review":{"enabled":true}}` in
`.hippo/config.json`, sleep puts junk deletes (automatic memories that are empty or too short, or
release or commit noise such as text that starts with `WIP`) in the review queue and does not delete them. A merge goes
in the queue as one new item, and its source memories fade only when you approve, edit or merge it.
`hippo quarantine` lists the queue. A memory that you decided there stays after you switch
review mode off. Each store has its own switch. The global store reads `review.enabled` from its own `config.json`, and
`hippo quarantine --global` lists its queue.

**Work the queue of a team server.** An admin of the server, or a reviewer of a scope, needs no local store. Set the key for the one command: `HIPPO_API_KEY=<admin key> hippo quarantine --server https://hippo.acme.example`.

**Faded memories go dormant, not gone (on by default).** Sleep moves a memory that faded
below the decay threshold into a dormant store instead of deleting it. A dormant memory
leaves recall and context exactly like a deleted one and sits out every later sleep, so
your agent's context stays as lean as before, but nothing is lost:

```bash
hippo dormant                     # list, newest first (--json, --limit <n>)
hippo dormant "staging hostname"  # search: every term must match
hippo dormant restore mem_a1b2c3  # back to active memory, as if just recalled
hippo dormant forget mem_a1b2c3   # delete for good
```

A restored memory comes back with a fresh recall clock, so it gets a full half-life before
it can fade again, and every restore is logged (`hippo audit list --op dormant_restore`) as
a "forgot it, then needed it" signal. Two guardrails: a faded memory that the secret
detector flags is deleted, never kept dormant, and a dormant memory nobody restores within
`dormant.retentionDays` (default 180, `0` keeps them forever) is deleted for good. Rejecting
a value (`hippo reject`) removes its dormant copies too. To delete faded memories straight
away as before, set `{"dormant":{"enabled":false}}` in `.hippo/config.json`. Sleep never
removes pinned memories, raw receipts (Slack, GitHub, vault imports) or notes imported
from a coding agent either way, and duplicate removal and junk cleanup still
delete other memories. A memory that a Claude Code compaction saved fades like any other;
one from a `Rule:` item is pinned.

**Clean up project names left by older versions.** Older versions tagged memories saved in
a git worktree with the worktree's folder name, and older sleep saved merged memories as
user-global, so every project could see them. Upgrading stops new damage; these commands
repair old rows. Each is a dry run until you add `--apply`. With `--apply`, it backs up the
database to `.hippo/backups/` first and logs every id it touched in the audit log. These copies
stay until you delete them, and they still hold the text of memories you forget later:

```bash
hippo projects --global                        # names, counts, live worktrees of this repo
hippo projects merge hippo-wt-fix github.com/acme/hippo --global   # fold an old worktree name into its repo
hippo projects repair --global                 # set aside note copies, fold old worktree names, re-tag merges
```

A project's name is the `id` in a committed `.hippo-project.json`, else its `origin` remote
(`github.com/acme/api`), else its folder name with a mark of its own (`api~1f0c9a2b`). So two repos
both called `api`, and two plain folders with one name, never share memories by accident. A plain
folder here has git or a store; one with neither has no mark, so anything a hook saves there reaches
every project. A plain folder keeps its mark in `hippo-folder.json`, in `.hippo/` or in `.git/`, so
a renamed or moved folder keeps its memories, and a copy of it is a project of its own. Git ignores
the file in both places, so no commit holds it. An `origin` that is a path on a disk names no project, so each clone
of it counts as a plain folder.
`hippo sleep` shares a plain folder's notes under that mark, so no other folder of its name reads them
by itself. The mark is of
one machine, so on a team server give such a folder an `id`, or each person's copy is a project alone.

To start a new client from a copy of an old folder, delete `.hippo/` and `.git/hippo-folder.json` in
the copy and run `hippo init`. A copied `.hippo/` still holds the old notes, a copy on another disk
keeps the old mark once the old folder is gone, and a copied `.hippo-project.json` or `origin`
remote makes it the same project. A new folder at the path of an old one is a project of its own, but
Claude Code keeps its notes by path, so hippo takes those in for the new one. A folder put back from a
backup counts as a copy too:
`hippo projects merge <old mark> <new mark> --global --apply` gives it the notes that hooks saved.

Older versions saved notes in the global store under the bare folder name. The first recall,
context or hook in a folder (not the MCP server) takes back the notes it made since the folder was
made: those whose session ran in it, and the shared copies of its own notes. Notes read
from a coding agent come back at the folder's next session end. The rest stay in the store, but no
folder of that name reads them by itself: `hippo doctor` counts them, and
`hippo projects merge api api~1f0c9a2b --global --apply` gives them all to one folder, so use it only
when one folder ever had the name. `hippo projects repair --global --apply` moves the whole name to a
project that has a remote now, so the same holds for it. When a project gets an id or a remote, the rows of its own store
stay visible to it, and `hippo projects repair` folds the folder name into the id unless two projects
claim it.
`hippo sleep` runs that repair once per store after an upgrade, with a backup; in the global store
it leaves the name folds to you, since only `hippo projects repair --global` lists them for review.
A note that an older `hippo sync` copied into a folder's own store stays there until you forget it.
Set `{"projectIdentity":{"remote":false}}` in the global `config.json` to keep folder names.
A long-running MCP or HTTP server reads a new project file, a new remote or a new folder at an old
path after a restart.

**See what memory costs in tokens.** Every block of memory text hippo hands an agent (the
per-prompt hook, the block `hippo compact-resume` restores after compaction, `hippo context`,
`hippo recall`, the MCP tools, the HTTP API) is recorded in a token ledger: counts, surface
and session, never the text. A block stays in the conversation, so each later model call
reads it again until the host compacts. When a Claude Code session ends, hippo counts those
calls in the session's transcript and records the re-read tokens for the per-prompt hook's
blocks and the compact-resume block, dated by the day of the calls. The other surfaces show sent tokens only: their rows
cannot tell a sub-agent's call from its parent's. `hippo tokens` shows sent and re-read
totals for the last 30 days (`--days`, `--json`). A session that is still open, or that
crashed, shows what was sent only. Re-reads usually bill at the provider's cached-input rate,
a fraction of the full input price. Counts are estimates (characters / 4), the same estimate
every budget uses. Rows older than 90 days are pruned.

**See why a memory did or did not reach the agent.** Turn on the delivery ledger with
`{"deliveryLedger":{"enabled":true}}` in `.hippo/config.json` (off by default). The flag is
read from the store the token ledger writes to: the project's local store when it has one,
else the global store. Each per-prompt hook call then records one event (session, turn
number, whether the block was sent, reused, empty or disabled, counts and token totals) and
one row per candidate memory: emitted, reused or rejected, with the stage and the
reason it was dropped. Each accepted `hippo pre-compact` and `hippo compact-resume` call
records one event too, with no candidate rows. With prompt recall on, recent memories dropped by the quality filter
are not recorded yet. It holds ids, hashes, counts and reasons only, never prompt or memory
text; the prompt hash is unsalted, so a very short prompt can be guessed. A ledger failure prints one stderr line and never changes what the hook prints. Rows
older than 90 days are pruned; at a heavy 300 prompts a day that is about 190 MB per store.

Each recall also leaves a trace in the store: a hash and the length of the query, never its text, with
the session id and the ids it returned. With the delivery ledger on, a trace that has no outcome goes
after 90 days.

**Run a pilot with a holdout group.** Set `{"pilot":{"holdoutRateBp":2000}}` in `.hippo/config.json`
to hold back memories from about 20% of sessions. The rate is in basis points, 0 to 10000, and 0
is off (the default). The setting is read from the store the token ledger writes to. A session
lands in its arm by a hash of its id, and the first hook call writes one row to the token ledger.
A holdout session gets no memories from the per-prompt hook, the SessionStart hook or compact-resume.
The agent's own `hippo context` pull is gated in Claude Code only, so a Codex holdout session still
gets memories from it. Capture still runs. `hippo recall`, the HTTP API and the MCP tools are not gated
and write no arm row. Agents are told to call the MCP context tool at session start, and those calls
are not recorded. Set the rate to 0 only after the pilot window closes, because 0 ends every holdout at once.
`hippo doctor` shows the pilot when it is on.

---

### Forget a person

When someone asks you to delete what hippo holds about them, one command looks in each project and in
your global store:

```bash
hippo forget --person "Anouk Verhaeghe" --also anouk@example.com
```

It shows a list, and nothing is changed until you type the name. An agent can run the command and show
you the list. Only a person at a terminal can delete.

- **Goes:** each memory that names the person, with the facts, summaries, merged memories and shared
  copies made from it, chat summaries that wait to be saved, old hippo logs that hold the name, and
  older copies of the store in its `backups/` folder. Hippo refuses the same text if something saves it
  again.
- **Stays, without the name:** decisions, policies, tasks, customer notes and other records, the graph,
  your rule page, and a memory that such a record stands on. `[removed]` stands where the name was.
- **Is not cleaned, and the command says so:** the Git history of a shared `.hippo` folder, exports and
  support bundles, backups you made, your shell history, the log of who did what, session files and own
  notes of your agents, and names of folders and projects.

`--also` adds a second spelling, an e-mail address or a user id. With `--also user:<id>`, the team
memories that this id saved stay without the id, and its API keys stop working. The personal memories of
other people are only counted. `--keep <id>` keeps one memory of the list, and `--all` shows the whole list.

```bash
hippo forget --undo   # for 7 days
```

It brings the last such delete back, and asks for the name again. The undo files stand in `undo/` in your
global store and hold the name until you undo or the 7 days end. An undo does not bring back an older copy
of the store, an old log or the name in your rule page, and it makes a deleted key work again.
If someone forgot or rejected one of its texts after the delete, a note stays out of the undo with
every record that belongs to it.

---

### Outcome feedback

`hippo outcome --good` or `--bad` marks the memories from the last recall.

```bash
hippo recall "why is the gold model broken"
# ... you read the memories and fix the bug ...

hippo outcome --good
# Applied positive outcome to 3 memories
# reward factor increases, decay slows

hippo outcome --bad
# Applied negative outcome to 3 memories
# reward factor decreases, decay accelerates
```

Outcomes are cumulative. A memory with 5 positive outcomes and 0 negative has a reward factor of ~1.42, making its effective half-life 42% longer. A memory with 0 positive and 3 negative has a factor of 0.625, so it decays 1.6 times as fast; each bad mark past the good ones also halves its strength, up to three times, and recall stops strengthening it. Mixed outcomes converge toward neutral (1.0).

On a synthetic test where every mark was correct, a bad mark cut how often a wrong memory stayed in the top five from 71.9% to 0.0% ([mechanism audit, round 2](https://github.com/kitfunso/hippo-memory/pull/232)). Real marks are noisier, because `--bad` marks the whole recall batch.

---

### Token budgets

Recall prints only what fits the token budget.

```bash
# a small block for task context
hippo recall "deployment checklist" --budget 2000

# need more for a big task
hippo recall "full project history" --budget 8000

# machine-readable for programmatic use
hippo recall "api errors" --budget 1000 --json
```

Results are ranked by `relevance * strength * recency`. The highest-signal memories fill the budget first.

The budget counts the whole block as printed: the heading, each memory's label, date and tags,
and any snapshot or hint lines, so the token figure in the heading is the size of what the
model reads. Recall always keeps its first `--min-results` memories (default 1), even one
larger than the budget; `hippo context` skips a memory that does not fit and keeps filling. If 200 tokens
are left, the prompt hook also sends the end of the first long one it skipped, marked `[start cut]`.
`--json` returns the memories the text form would print.

---

### Auto-learn from git

Hippo can scan your commit history and extract lessons from fix, revert, bug, refactor, perf, chore and breaking commits automatically. `gitLearnPatterns` in `.hippo/config.json` sets the list.

```bash
# Learn from the last 7 days of commits
hippo learn --git

# Learn from the last 30 days
hippo learn --git --days 30

# Scan multiple repos in one pass
hippo learn --git --repos "$HOME/project-a,$HOME/project-b,$HOME/project-c"
```

The `--repos` flag accepts comma-separated paths. Write `$HOME`, not `~`, since the shell does not expand a quoted `~`. Hippo scans each repo's git log, extracts the lessons, deduplicates against existing memories, and stores new ones. Pair with `hippo sleep` afterwards to consolidate.

Ideal for a weekly cron:

```bash
hippo learn --git --repos "$HOME/repo1,$HOME/repo2" --days 7
hippo sleep
```

---

### Watch mode

Wrap any command with `hippo watch` to auto-learn from failures:

```bash
hippo watch -- npm run build
# if it fails, Hippo captures the error automatically
# next time an agent asks about build issues, the memory is there
```

The command runs with no shell, so each argument reaches the program as written. To run a shell line with pipes or `&&`, name the shell: `hippo watch -- sh -c "npm test && npm run build"`. The command writes to a pipe and not to a terminal, so many tools print plain text with no colours or live progress.

---

## CLI Reference

These are the common commands. `hippo help --all` lists every command, among them `predict`, `incident`, `process`, `policy`, `skill`, `brief`, `note`, `goal`, `graph` and `auth`.

| Command | What it does |
|---------|-------------|
| `hippo init` | Create `.hippo/`, install agent hooks and the daily run ([what it changes](#what-hippo-init-changes)) |
| `hippo init --use-parent` | In a folder below another store, use that parent store; plain `init` stops there and changes nothing |
| `hippo init --global` | Create global store at `~/.hippo/` |
| `hippo init --no-hooks` | Create `.hippo/` without auto-installing hooks |
| `hippo setup` | Detect installed AI tools, install their hooks and import each agent's user-level memories |
| `hippo remember "<text>"` | Store a memory |
| `hippo remember "<text>" --tag <t>` | Store with tag (repeatable) |
| `hippo remember "<text>" --error` | Store as error (2x half-life) |
| `hippo remember "<text>" --pin` | Store with no decay |
| `hippo remember "<text>" --verified` | Set confidence: verified (default) |
| `hippo remember "<text>" --observed` | Set confidence: observed |
| `hippo remember "<text>" --inferred` | Set confidence: inferred |
| `hippo remember "<text>" --global` | Store in global `~/.hippo/` store |
| `hippo remember "<text>" --lead-in "<text>"` | Save the conversation text just before the memory; recall shows it above the memory |
| `hippo supersede <id> "<text>"` | Replace a memory with a new version; the old one leaves recall and points at it, and its shared copy leaves your global store |
| `hippo recall "<query>"` | Retrieve relevant memories of this project and of no project (local + global) |
| `hippo recall "<query>" --cross-project` | Also show the memories of your other projects |
| `hippo recall "<query>" --budget <n>` | Recall within token limit (default: 4000) |
| `hippo recall "<query>" --limit <n>` | Cap result count |
| `hippo recall "<query>" --why` | Show match reasons and source buckets |
| `hippo recall "<query>" --hops <n>` | Also surface memories N hops away in the entity/relation graph (0..3, default off) |
| `hippo recall "<query>" --json` | Output as JSON |
| `hippo recall "<query>" --as-of <date>` | Return the memories that were current on that date |
| `hippo context --auto` | Smart context injection (auto-detects task from git); your pinned rules come first when it guesses the topic from your changed files or branch |
| `hippo context "<query>" --budget <n>` | Context injection with explicit query (default: 1500) |
| `hippo context --limit <n>` | Cap memory count in context |
| `hippo context --budget 0` | Skip entirely (zero token cost) |
| `hippo context --framing <mode>` | Framing: observe (default), suggest, assert |
| `hippo context --format <fmt>` | Output format: markdown (default) or json |
| `hippo import --chatgpt <path>` | Import from ChatGPT memory export (JSON or txt) |
| `hippo import --claude <path>` | Import from CLAUDE.md or Claude memory.json |
| `hippo import --cursor <path>` | Import from .cursorrules or .cursor/rules |
| `hippo import --markdown <path>` | Import from structured markdown (headings -> tags) |
| `hippo import --file <path>` | Import from any text file |
| `hippo import --vault <folder> --name <vault>` | Import a folder of markdown notes. A later run with the same name removes the memories of notes that left the folder; `--dry-run` shows the count first |
| `hippo import --file <path> --dry-run` | Preview import without writing |
| `hippo import --file <path> --global` | Write imported memories to `~/.hippo/` |
| `hippo import --agents [--dry-run]` | Bring in every coding agent's own memories now ([Agent memories](#agent-memories)) |
| `hippo export [file] [--format markdown]` | Export all memories as JSON (default) or markdown. `hippo import --file` reads the JSON back as new memories with their pins and dates, without most tags, their source or the mark that a note was checked. It prints each pin it keeps, and `--no-pins` leaves them out. A note hippo does not trust gets no pin. An export of the global store brings the pins of all its projects. An imported pin is not in `hippo session-rules`. To move or back up a store whole, copy its `.hippo/` folder ([docs/moving-a-project.md](docs/moving-a-project.md)) |
| `hippo capture --stdin` | Extract memories from piped conversation text; they stay on your PC |
| `hippo capture --file <path>` | Extract memories from a file; they stay on your PC |
| `hippo capture --dry-run` | Preview extraction without writing |
| `hippo rules` | Show [your rule page](#your-rule-page), one number per line |
| `hippo rules build` | Make or refresh the page from the messages you typed. Uses your Claude plan or key |
| `hippo rules build --dry-run` | Print the size of the build and stop before any model call |
| `hippo rules drop <n>` | Take line `<n>` off the page |
| `hippo rules forget` | Delete the page and its notes |
| `hippo sleep` | Run consolidation (decay + merge) on every tenant in the store |
| `hippo sleep --dry-run` | Preview consolidation without writing |
| `hippo status` | Memory health: counts, strengths, last sleep |
| `hippo outcome --good` | Strengthen last recalled memories |
| `hippo outcome --bad` | Weaken last recalled memories |
| `hippo outcome --id <id> --good` | Target a specific memory |
| `hippo inspect <id>` | Full detail on one memory |
| `hippo forget <id>` | Force remove a memory, with the facts, topic summaries, profiles and merged memories built from it, and the copy that was shared to your global store. A copy that you promoted stays. Hippo removes chat copies you can change and lists readable matches that stay. The local server key covers the captured note and the message you typed. Open scopes share copies and marks. Private and restricted notes match only their own scope. What was said in a chat before the delete does not bring the note back: a sentence of three words or more from it counts too. What you say after the delete is saved, when the chat file of your agent has times. Other words for the same thing are not found. `hippo remember` saves the note again. A decision, policy or other record made with it keeps its text; close the record with the command of its kind, for example `hippo decide close <id>` or `hippo policy close <id>` |
| `hippo forget --person "<name>"` | Remove each memory that names a person, in every project and in your global store, and take the name out of the records that stay. It shows a list and asks you to type the name. [What goes and what stays](#forget-a-person) |
| `hippo forget --undo` | Bring the last `--person` delete back, for 7 days |
| `hippo reject <id> --reason "<why>"` | Remove a value and stop it coming back (`hippo rejections` lists them). `hippo unreject` allows the text again, but restores no removed memory |
| `hippo dormant [<query>]` | List faded memories sleep kept instead of deleting |
| `hippo dormant restore <id>` | Bring a dormant memory back to active memory |
| `hippo dormant forget <id>` | Delete a dormant memory permanently |
| `hippo quarantine [--all] [--json]` | List memories pending review: connector or member text held for review |
| `hippo quarantine [list\|approve\|reject\|edit\|merge] --server <url>` | The same commands on the queue of a team server, with the key in `HIPPO_API_KEY` |
| `hippo quarantine unscreened [--json] [--global]` | List your company's Slack and GitHub texts with no sign that hippo screened them when they came in (admin). Changes nothing |
| `hippo quarantine approve <id> [<id> ...]` | Release a held memory under its original scope, or a held promotion to the group it asks for (admin; over HTTP also a reviewer of the scope) |
| `hippo quarantine reject <id> [<id> ...]` | Keep a held memory hidden for good and refuse its text from now on, as `hippo reject` does, but without removing another memory that holds it, except a copy shared to the global store (admin; over HTTP also a reviewer of the scope). `hippo rejections` lists the refusal and `hippo unreject` allows the text again. A scope reviewer's reject refuses no text, nor is the text of a held merge, a held promotion or one person's private note refused, and the output says so |
| `hippo quarantine edit <id> "<text>"` | Approve a held memory with your cleaned text (admin; over HTTP also a reviewer of the scope). The text is checked again, the new memory lists the held one in `parents`, and the successor keeps the lead-in of the held row the edit read. A reject drops the whole item, lead-in included. HTTP: `POST /v1/quarantine/:id/edit` |
| `hippo quarantine merge <id> <into> "<text>"` | Replace a held memory and one live memory with one text (admin). `into` must have the same scope and project. Raw, pinned, held, replaced, imported-note and object-backed memories are refused, and the lead-in of `into` is dropped. HTTP: `POST /v1/quarantine/:id/merge { into, content }` |
| `hippo doctor [--json]` | Check the install: Node, store, schema, sleep, agent hooks; each problem names its fix. It never changes `hippo.db`, though SQLite may leave empty `hippo.db-wal` and `hippo.db-shm` files beside it |
| `hippo support-bundle [--out <file>] [--include-logs]` | Write a redacted JSON file for a support ticket: versions, doctor checks, config, store counts and log names, never memory text; `--include-logs` adds each log's last 200 lines, which can quote it |
| `hippo tokens [--days n]` | Estimated tokens of memory text handed to agents, per surface, what later model calls re-read of the hook and compact-resume blocks, and what skipping unchanged hook blocks saved |
| `hippo failures [--days n]` | Failed tool calls the capture-error hook saw, by outcome, and how many errors first happened in another session. On a shared store, `not saved` counts the lessons left out because the session read restricted notes |
| `hippo embed` | Embed all memories for semantic search |
| `hippo embed --status` | Show embedding coverage |
| `hippo watch -- <command> [args...]` | Run command with no shell, auto-learn from failures |
| `hippo learn --git` | Scan recent git commits for lessons |
| `hippo learn --git --days <n>` | Scan N days back (default: 7) |
| `hippo learn --git --repos <paths>` | Scan multiple repos (comma-separated) |
| `hippo daily-runner` | Sleep the global store, then sweep registered workspaces and run daily learn+sleep |
| `hippo conflicts` | List detected open memory conflicts |
| `hippo conflicts --json` | Output conflicts as JSON |
| `hippo resolve <id>` | Show both conflicting memories for comparison |
| `hippo resolve <id> --keep <mem_id>` | Resolve: keep winner, weaken loser |
| `hippo resolve <id> --keep <mem_id> --forget` | Resolve: keep winner, delete loser |
| `hippo promote <id>` | Copy a local memory to the global store (in a shared store nothing is copied: the store already serves it; with `hippo serve` running on a shared folder, a row with no project, the CLI's own rows included, reads as not found: set `HIPPO_API_KEY` to a host admin key or stop the server) |
| `hippo promote <id> --to <company\|scope> [--server <url>]` | On a team server, hold a copy for the whole company or a restricted scope; the source row stays as it is and the copy goes live when an admin approves it (`hippo quarantine approve`). The live copy stands on its own: a later change or delete of the source does not reach it. Rows in `team:private:*` scopes may be shared this way; other restricted rows stay where they are |
| `hippo share <id>` | Share with attribution + transfer scoring |
| `hippo share <id> --force` | Share even if transfer score is low |
| `hippo share --auto` | Share each high-scoring memory that you or an agent saved; for a captured, git-learned or imported one, or a pulled one that you rewrote, use `hippo share <id>`. After you rename the project, first run `hippo projects merge <old name> <new name> --apply` |
| `hippo share --auto --dry-run` | Preview what would be shared |
| `hippo peers` | List projects contributing to global store |
| `hippo sync` | Pull global memories into local project; a note of one project comes only when it was shared or promoted; a pulled copy goes dormant when a person removed the memory that it was shared from, unless it is pinned |
| `hippo invalidate "<pattern>"` | Actively weaken memories matching an old pattern |
| `hippo invalidate "<pattern>" --dry-run` | Preview what would be weakened, without writing |
| `hippo invalidate --id <id>` | Weaken exactly one memory |
| `hippo invalidate "<pattern>" --reason "<why>"` | Include what replaced it |
| `hippo decide "<decision>"` | Record architectural decision |
| `hippo decide "<decision>" --context "<why>"` | Include reasoning |
| `hippo decide "<decision>" --supersedes <id>` | Supersede a previous decision |
| `hippo hook list` | Show available framework hooks |
| `hippo hook install <target>` | Install hook (claude-code also adds its 10 settings.json hook entries: session start and end, each prompt, compaction, failed tool calls, memory notes) |
| `hippo hook uninstall <target>` | Remove hook |
| `hippo handoff create --summary "..."` | Create a session handoff |
| `hippo handoff latest` | Show the most recent handoff |
| `hippo handoff show <id>` | Show a specific handoff by ID |
| `hippo session latest` | Show latest task snapshot + events |
| `hippo session resume` | Re-inject latest handoff as context |
| `hippo session complete --session <id> --outcome <success\|failure\|partial>` | End a session with its outcome |
| `hippo current show` | Compact current state (task + session events) |
| `hippo card create --title "..."` | Create a work-queue card (`--repo`, `--contract`, `--budget`, repeatable `--depends-on <id>`) |
| `hippo card show <id>` | Show a card, its deps, runs, comments and latest handoff |
| `hippo card list [--status <status>]` | List cards, newest-updated first. A status is `backlog`, `ready`, `running`, `blocked`, `review`, `done` or `shelved` |
| `hippo card claim <id> --runtime <name>` | Claim a ready or blocked card; prints its run id and the time its 4-hour lease expires |
| `hippo card heartbeat <id> --run <n>` | Extend a claimed card's lease |
| `hippo card block <id> --reason "<why>" [--run <n>]` | Block a running card; the reason is recorded as a comment |
| `hippo card review <id> [--run <n>]` | Move a running card to review |
| `hippo card complete <id> --outcome <success\|failure\|partial> [--run <n>]` | Complete a card in review: `success` marks it done and promotes children whose parents are all done; `failure` or `partial` shelves it |
| `hippo card reclaim` | Sweep every card whose lease has passed and return it to ready |
| `hippo card comment <id> --body "..."` | Add a comment to a card |
| `hippo card <sub> --global` | Any card subcommand on the global store, so agents in every folder share one board; run `hippo init --global` once first |
| `hippo ask create --kind <choice\|text\|gpu> --question "..." --session <id> --session-name <name>` | Put a question to the user on the board ([docs/ask.md](docs/ask.md)); `choice` also takes `--option` (1 or 2) and `--pick`, `gpu` takes `--yes-line` |
| `hippo ask wait <id>` | Block until the question is answered, then print the answer (`--timeout <seconds>`, default 24 hours) |
| `hippo ask list` | List the open questions, and the answers that no agent has read |
| `hippo ask close <id>` | Close a question that you answered in the agent's window |
| `hippo ask <sub> --global` | Any ask subcommand on the global store, so all projects share one board; run `hippo init --global` once first |
| `hippo wm push --scope <s> --content "..."` | Push to working memory |
| `hippo wm read --scope <s>` | Read working memory entries |
| `hippo wm clear --scope <s>` | Clear working memory |
| `hippo wm flush --scope <s>` | Same as clear; nothing runs it at session end |
| `hippo dashboard` | Open web dashboard at localhost:3333 (memory health by project, the card board, lessons and the review queue); open the URL in the `dashboard.url` file the start line names (on Windows it sits in the global hippo folder under your profile, as `dashboard-<port>.url` for a port other than 3333); its one-time ticket opens the dashboard once, within 10 minutes of the start |
| `hippo dashboard --port <n>` | Use custom port |
| `hippo dashboard --global` | Serve the global store, the one `hippo card --global` writes, from any folder; run `hippo init --global` once first |
| `hippo dashboard --tailscale-host <name.ts.net> --tailscale-login <login>` | Tailscale mode: that login opens the board through `tailscale serve`, with no ticket (see "One memory, three readers") |
| `hippo mcp` | Start MCP server (stdio transport) |
| `hippo serve` | Start the HTTP API server for this store on `127.0.0.1:6789` (`--port <n>` or `HIPPO_PORT`; `--host <host>`, which off loopback needs TLS or `--allow-cleartext`). Every request needs an API key, from this machine too (`hippo auth create`, then `Authorization: Bearer <key>`). Each start writes a fresh member key to `.hippo/server.key`, readable by you alone, and the hippo CLI and hooks send it when `HIPPO_API_KEY` is unset (sleep and the quarantine routes need an admin key, and a viewer signed in through an auth resolver can read but not write; a missing role, or one outside admin, member and viewer, reads as viewer and logs one warning without the value, and a team-admin IdP group maps to editor, never admin, until team admin ships, since admin covers the whole tenant; a key minted while editor keeps its role until it is revoked or expires, and a viewer can revoke the keys it minted). Each caller gets 20 requests a second, burst 40 (`HIPPO_CALLER_RPS`; `0` turns it off). See [Security defaults](docs/UPGRADING-2.0.md#security-defaults) |
| `hippo serve --tls-cert <file> --tls-key <file>` | Serve HTTPS with that PEM certificate and key (or set `HIPPO_TLS_CERT` and `HIPPO_TLS_KEY`). Without them a network bind refuses to start, since API keys and memory text would travel in cleartext; behind a TLS-terminating proxy, pass `--allow-cleartext` (or set `HIPPO_ALLOW_CLEARTEXT=1`) |

On `heartbeat`, `block`, `review` and `complete`, a given `--run` is checked against the card's live run and the command is refused, unchanged, if the two do not match.

`HIPPO_READ_ONLY=1` uses a store without changing it, for example in the test phase of a benchmark. `hippo recall`, `hippo context`, the prompt hook and the MCP read tools give the same answers and write nothing: no recall counts, token-ledger rows, audit rows or mirror files, and a store with a WAL keeps its WAL. `remember`, `supersede`, `refine`, `outcome`, `resolve`, `decide`, `invalidate`, `forget`, `learn`, `promote`, `share` and `import`, and the MCP tools `hippo_remember`, `hippo_outcome`, `hippo_learn`, `hippo_resolve` and `hippo_share`, answer `read-only: not saved (HIPPO_READ_ONLY=1)` and save nothing (the CLI exits 1). `capture`, `capture-error`, `sleep`, `pre-compact`, `post-compact`, `note-written` and `session-end` log one line and do nothing, `hippo serve` does not start, and any other command that writes to the store fails with the store's own read-only error.

---

## Framework Integrations

### Auto-install (recommended)

`hippo init` detects your agent framework and patches the right config file automatically:

| Framework | Detected by | Patches |
|-----------|------------|---------|
| Claude Code | `CLAUDE.md` or `.claude/settings.json` | `CLAUDE.md` + 10 hook entries in `~/.claude/settings.json` (listed below) |
| Codex | `AGENTS.md` or `.codex` | `AGENTS.md` + `UserPromptSubmit`/`SessionStart(compact)`/`PreCompact`/`PostCompact`/`Stop` hooks in Codex's `hooks.json` when Codex is installed (trust each in `/hooks`); capture at session exit is opt-in with `hippo hook install codex`, which wraps the Codex launcher |
| Cursor | `AGENTS.md` | `AGENTS.md`, which Cursor reads from the project root; `hippo setup` and `hippo hook install cursor` also add three hooks to `~/.cursor/hooks.json` |
| OpenClaw | `AGENTS.md` | `AGENTS.md`; the native plugin is a separate install: `openclaw plugins install hippo-memory` |
| OpenCode | `.opencode/` or `opencode.json` | `AGENTS.md` + TS plugin at `~/.config/opencode/plugins/hippo.ts` (subscribes to `session.idle` + `session.created`) |
| Pi | `.pi` or `.pi/agent` | `AGENTS.md`; copy the [Pi extension](https://github.com/kitfunso/hippo-memory/tree/master/extensions/pi-extension) for session hooks |
| GitHub Copilot | `$COPILOT_HOME`, `~/.copilot` or a VS Code User folder, checked on the machine, not in the project | `hooks/hippo.json`, the `hippo` server in `mcp-config.json` and a block in `copilot-instructions.md`; with VS Code, its User `mcp.json` and `prompts/hippo.instructions.md` |
| Junie | `~/.junie`, checked on the machine, not in the project | the `hippo` MCP server in `~/.junie/mcp/mcp.json` |
| Antigravity | `~/.gemini/antigravity` or `~/.gemini/antigravity-cli`, checked on the machine, not in the project | the `hippo` MCP server in `~/.gemini/config/mcp_config.json` |
| Grok Build | `$GROK_HOME` (else `~/.grok`), checked on the machine, not in the project | the `hippo` MCP server in `$GROK_HOME/config.toml` (else `~/.grok/config.toml`) |
| Muse Code | `$XDG_CONFIG_HOME/muse` or `~/.config/muse`, checked on the machine, not in the project | the `hippo` MCP server in `$XDG_CONFIG_HOME/muse/settings.json` or `~/.config/muse/settings.json` |
| Zed | Zed's config folder (`%APPDATA%\Zed`, `~/.config/zed` or `$XDG_CONFIG_HOME/zed`), checked on the machine, not in the project | the `hippo` MCP server in Zed's `settings.json` |
| Cline | `~/.cline/data` (or the folder that the `CLINE_*` settings name), checked on the machine, not in the project | the `hippo` MCP server in `cline_mcp_settings.json` |
| Warp | `~/.warp`, `%LOCALAPPDATA%\warp\Warp` or `$XDG_CONFIG_HOME/warp-terminal`, checked on the machine, not in the project | the `hippo` MCP server in `~/.warp/.mcp.json` |
| Hermes Agent | active Hermes profile folder (`$HERMES_HOME`, else `%LOCALAPPDATA%\hermes` or `~/.hermes`), checked on the machine, not in the project | copies the memory provider plugin and `launcher.json` into `plugins/hippo/` and prints `hermes config set memory.provider hippo` without editing `config.yaml` |

Init patches a project's instruction file only if it already exists. It also sets up a daily run and imports your coding agents' own memories; [What hippo init changes](#what-hippo-init-changes) lists everything.

Setup guides on the website: [Claude Code](https://hippo-memory.com/claude-code/) · [Codex](https://hippo-memory.com/codex/) · [Cursor](https://hippo-memory.com/cursor/).

### Zed, Cline and Warp

| Tool | How hippo gets in | Whose notes it reads | Agent gets your rules by itself | Chat saved by itself | Tried in the real app |
|---|---|---|---|---|---|
| Zed | `hippo` MCP server in Zed's `settings.json` | The project's; `hippo_context` adds your global notes | No | No: the agent calls `hippo_remember`, or you run `hippo remember` | not yet |
| Cline | `hippo` MCP server in `cline_mcp_settings.json` | CLI: those of the folder it starts in; `hippo_context` adds global ones. In an editor: global only (see below) | No | No: the agent calls `hippo_remember`, or you run `hippo remember` | not yet |
| Warp | `hippo` MCP server in `~/.warp/.mcp.json` | Your global notes only (see below) | No | No: the agent calls `hippo_remember`, or you run `hippo remember` | not yet |

If an app tells the server which folder is open (MCP roots), Warp and Cline in an editor read that project's notes too. We did not check whether they do.

`hippo init` and `hippo setup` add the server when the tool's folder exists, and `hippo hook install zed|cline|warp` adds it for one tool. `hippo hook uninstall zed|cline|warp` takes the entry out and leaves the rest of the file as it was. If you switch the server off and on in the editor, the entry counts as yours, and uninstall leaves it. In a project with an `AGENTS.md`, `hippo init` adds a block there that asks an agent to run `hippo context` and `hippo remember`.

### Manual install

If you prefer explicit control:

```bash
hippo hook install claude-code   # patches CLAUDE.md + adds the 10 settings.json hook entries listed below
hippo hook install codex         # patches AGENTS.md + adds hooks to Codex's hooks.json + wraps the detected Codex launcher
hippo hook install cursor        # patches AGENTS.md + adds hooks to ~/.cursor/hooks.json
hippo hook install openclaw      # patches AGENTS.md
hippo hook install opencode      # patches AGENTS.md + installs the opencode TS plugin
hippo hook install hermes        # copies the memory provider plugin into the active Hermes profile (uninstall with `hippo hook uninstall hermes`)
```

This adds a `<!-- hippo:start -->` ... `<!-- hippo:end -->` block that tells the agent to:
1. Run `hippo context --auto --budget 1500` at the start of a task. In Claude Code and Codex, whose prompt hook already injects pinned rules and matching memories, only if no hippo memory block has appeared in the session
2. Everywhere but Claude Code, whose hooks store failed tool calls: run `hippo remember "<description of what went wrong>" --error` the moment it finds out why something failed, never as a closing step
3. Everywhere but Claude Code, whose own auto memory does this job: run a plain `hippo remember` the moment it learns something that should outlive the session, leaving out secrets and personal details
4. Capture a short summary with `hippo capture --stdin` when the session ends, but only where no hook captures the session: Cursor (its block asks for it beside hippo's Cursor hooks too), OpenClaw, OpenCode, Pi, and Codex without its wrapper

The block asks for nothing a hook already does, because each extra tool call re-reads the whole context. Re-running `hippo init` swaps a block an older hippo wrote for the current one, as long as nobody edited it. It leaves an edited block alone and says so, and never touches text outside the markers.

For Claude Code, it also adds 10 hook entries to `~/.claude/settings.json` (`$CLAUDE_CONFIG_DIR/settings.json` when that is set):
- a `Stop` hook that runs `hippo session-end --turn --runtime claude-code` when a reply ends. A detached worker saves what you typed since the last save, and nothing else. The hook is `async`, so Claude Code does not wait for it.
- a `SessionEnd` hook that runs `hippo sleep` and then `hippo capture` when the session exits. Capture matches every user message that no reply save has read and the last 10 assistant messages of the transcript against word patterns for decisions, rules, errors and preferences. It uses no model unless you turn on `capture.followUpRules` (see Conversation Capture). The patterns do not read earlier assistant messages. Capture also saves each message you typed whole, so recall still finds it (see What you type). A session that a program drives (`claude -p`, the Agent SDKs, the GitHub action, `codex exec`) gives capture no user messages, because a program wrote them, not you. A test harness that plays the user through such a session sets `HIPPO_CAPTURE_SCRIPTED=1`.
- a `SessionStart` hook that prints the previous session's consolidation log on stderr, where `claude --debug` shows it. When the last sleep failed or a compaction summary was set aside, it shows you one line that points to `hippo doctor`.
- a second `SessionStart` hook that runs `hippo session-rules`. It prints [your rule page](#your-rule-page) first, up to 2,200 tokens, when you have built one. Then it prints the rules you taught under `## Rules from the user`: the newest that fit 2,000 tokens (`pinnedInject.sessionRulesBudget`), oldest first, and a last line counts the rest. Claude Code takes 10,000 characters from a hook, so beside a full page fewer taught rules fit. It has no matcher, so a resumed or cleared session and a compaction get the rules again.
- a `UserPromptSubmit` hook that runs `hippo context --pinned-only --include-recent 5 --format additional-context` every turn. It re-injects pinned memories (`hippo remember <text> --pin`) plus up to 5 memories that fit your prompt. With the default local model on disk and your memories embedded (`hippo embed`), a memory near the prompt in meaning can be sent with no shared word, and a shared-word match that is far in meaning can be left out. Otherwise, shared words alone decide, ordered by the word ranker of `hippo recall`. `{"embeddings":{"enabled":false}}` in the project's `.hippo/config.json` turns the meaning part off. For the store whose config holds it, it also turns off meaning search in `hippo recall` and stops `hippo embed`. Pins leave a quarter of the budget to those memories (`pinnedInject.promptRecallShare`, default 0.25), so they show even with many pins. When nothing matches, it adds only the pinned ones. Since 1.55.0 this replaces the 5 newest memories. `{"pinnedInject":{"promptRecall":false}}` brings back the 5 newest, so fresh same-session lessons appear on the next prompt whatever you ask. The block is rendered without live strength percentages, so it stays byte-identical while its memories do not change, and it is sent only when it changed since the session's last prompt: an unchanged block is skipped, resent every 10 skips (`pinnedInject.refreshTurns`, `0` never resends) and resent after compaction. The prompt-matched memories go in a separate block that is never skipped, so they are sent on every prompt they match. `{"pinnedInject":{"skipUnchanged":false}}` sends the pinned block every turn as before. `{"pinnedInject":{"excludeTags":["session-digest"]}}` leaves out every memory that carries a listed tag, whether it is pinned, recent or matched to the prompt; the list is empty by default. Opt out entirely with `{"pinnedInject":{"enabled":false}}` in `.hippo/config.json`.
- a `PreCompact` hook that runs `hippo pre-compact` before the transcript gets summarized. It records the compaction in the store, saves a working-state snapshot (task/summary/next step) so mid-session compaction can't drop it, and asks the summariser to end its summary with a "Memories for hippo" list: the lessons, decisions and corrections from the session that should outlive it. The `SessionEnd` hook still owns extracting durable memories from the transcript.
- a second `SessionStart` hook (matcher `compact`) that runs `hippo compact-resume`, printing that snapshot back into context right after compaction, if it is under 15 minutes old.
- a `PostCompact` hook that runs `hippo post-compact`. It keeps the summary in the store with secrets scrubbed, and saves each item of that list as a memory: at most 10 per compaction, skipping an item an earlier compaction already saved and any item that looks like a secret. These memories fade like any other; a `Rule:` item is pinned. An item over 500 characters stays in the compaction's record only. It then prints one line, such as "Hippo saved 3 memories from this compaction and restored your task snapshot." If the store is busy, the summary waits in the store's `compactions-spool/` folder and `hippo sleep` finishes the save; `hippo doctor` names any compaction left unfinished for over 10 minutes. It also counts spool files that are waiting, stale (left by a replay that stopped) or set aside as `.bad`. The session that compacted does not have those memories injected back into its own prompts, since it just read them in the summary; `hippo recall` still finds them. The hook prints nothing when there is no store to save to. When you forget any memory, hippo empties the records of finished compactions, as they can say its words again. `hippo reject` does so too, also when no memory matched.
- a `PostToolUseFailure` hook that runs `hippo capture-error`, which stores a failed tool call as an error memory. It skips interrupts, declined permissions and searches that found nothing, and stores a repeated failure once. It also logs every failure, stored or not, for `hippo failures`: the session, the tool and hashes of the error, never its text. A hash is not anonymous, since anyone who guesses an error's text can check it against the hash. The log keeps 90 days.
- a `PostToolUse` hook that runs `hippo note-written` when Claude Code writes a memory note (a `.md` file in `projects/<name>/memory/`). A detached worker imports the notes within seconds and logs to `~/.hippo/logs/note-written.log`. An `if` filter keeps Claude Code from starting hippo for any other write.

**Time limits.** See [how long Claude Code waits for each hook](integrations/claude-code.md#time-limits) and [how to update existing Codex hooks](integrations/codex.md).

Claude Code and Hermes Agent save memories at a compaction. Codex gets a `PreCompact` and a `PostCompact` hook too, and Cursor a `preCompact` hook, described below. Hippo installs neither for OpenCode, OpenClaw or Pi.

To remove: `hippo hook uninstall claude-code`

For Codex, it adds five hooks to `$CODEX_HOME/hooks.json` (else `~/.codex/hooks.json`) and keeps every hook already there:
- a `UserPromptSubmit` hook that runs the same `hippo context --pinned-only` command as Claude Code's, so up to 5 memories that match each prompt reach Codex as developer context, and your pinned memories with the first one
- a `SessionStart` hook (matcher `compact`) that runs `hippo compact-resume` after a compaction, so the next prompt sends that block again and the task snapshot comes back if it is under 15 minutes old
- a `PreCompact` hook that runs `hippo pre-compact --runtime codex`: it saves a task snapshot, then a detached worker saves the rules, decisions and typed messages since the last save from the session's transcript
- a `PostCompact` hook that runs `hippo post-compact --runtime codex`, which starts the same save again, so a store that was busy the first time loses nothing. No message is saved twice
- a `Stop` hook that runs `hippo session-end --turn --runtime codex` when a reply ends, which saves what you typed since the last save. It is `async`, so Codex does not wait for it, and it saves nothing for a sub-agent or `codex exec`

**Codex runs a new or changed hook only after you trust it, so open `/hooks` in Codex and trust each one, also after an update of hippo adds one;** `hippo doctor` reminds you. The per-prompt hook was checked against a real Codex request; the three compaction hooks ran in a real Codex on Windows after `/compact`. The `Stop` hook was watched on 30 December 2026 in Codex 0.177.3 on Linux: the typed decision was in the store after the reply, and the process was then killed. On Windows, Codex 0.177.3 ends the turn at once while the `async` hook still runs. Each hook also carries a `commandWindows` form (`hippo.cmd ...`), because Codex runs hooks through PowerShell on Windows, where the execution policy can block npm's `hippo.ps1`. hippo only ever appends these five entries and never rewrites one, since Codex treats a changed command as a new hook to trust. To remove: `hippo hook uninstall codex`, which takes out only hippo's exact commands and leaves every other hook, including one of yours that runs hippo.

For Cursor, `hippo hook install cursor` and `hippo setup` add three hooks to `~/.cursor/hooks.json` and keep every hook already there; `hippo init` does not:
- a `beforeSubmitPrompt` hook and an `afterAgentResponse` hook that run `hippo session-end --turn --runtime cursor`. Each keeps the message, with secrets and mail addresses masked, in a file under `~/.hippo/sessions`, and a detached worker saves the rules, decisions and typed messages in it
- a `preCompact` hook that runs `hippo pre-compact --runtime cursor`, which saves a task snapshot from that file before Cursor shortens the chat

The hooks always let your prompt through. They follow Cursor's documented payloads, and nobody has watched them run in Cursor yet: each run adds a line to `~/.hippo/logs/cursor-hooks.log`, so you can see whether yours do. To remove: `hippo hook uninstall cursor`. What they keep, where, and their limits: [integrations/cursor.md](integrations/cursor.md).

For GitHub Copilot, when `$COPILOT_HOME` (else `~/.copilot`) or a VS Code User folder exists, `hippo setup` writes hippo's own `hooks/hippo.json`. It also adds a `hippo` server to `mcp-config.json` and a block to `copilot-instructions.md`. `hippo init` installs the same files under the same rule. The block asks the agent to call `hippo_recall` and `hippo_remember`. The Copilot CLI, and Copilot sessions in VS Code, use the session-start, tool-failure, pre-compact and session-end hooks, the server and the block. VS Code's Local agent (VS Code 1.109.3 or later, gone in February 2027) reads the same hooks file. It gets session start, the pre-compact snapshot and a capture after every reply. Setup also adds hippo to VS Code's own `mcp.json` and writes `prompts/hippo.instructions.md`, so its recall tools and instructions work too. The hooks, the VS Code files and how to remove them: [integrations/copilot.md](integrations/copilot.md).

### What the hook adds (Claude Code example)

````markdown
## Project Memory (Hippo)

The installed UserPromptSubmit hook injects pinned rules and the memories
that match each prompt, so never load them yourself. If no hippo memory
block has appeared in this session, run this at the start of a task:
```bash
hippo context --auto --budget 1500
```

The installed hooks store failed tool calls and capture the session when it
ends, so there is nothing to record or run by hand.
````

### MCP Server

Setup for each client: [hippo-memory.com/mcp](https://hippo-memory.com/mcp/).

For any MCP-compatible client (Cursor, Windsurf (now Devin Desktop), Cline, Claude Desktop):

```bash
hippo mcp   # starts MCP server over stdio
```

Add to your MCP config (e.g. `.cursor/mcp.json` or `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "hippo-memory": {
      "command": "hippo",
      "args": ["mcp"]
    }
  }
}
```

No global install needed: `"command": "npx", "args": ["-y", "hippo-memory", "mcp"]` works too. With no store anywhere, the first tool call creates the global store (`~/.hippo`); `hippo init` in a project adds a project store. Check any install with `hippo doctor`.

Exposes 13 tools: `hippo_recall`, `hippo_assemble`, `hippo_drill`, `hippo_remember`, `hippo_outcome`, `hippo_context`, `hippo_status`, `hippo_learn`, `hippo_conflicts`, `hippo_resolve`, `hippo_share`, `hippo_peers`, `hippo_predict_baserate`.

Each memory that `hippo_recall` and `hippo_context` print carries its id and, when it has one, its source link. Text from a connector or from a flagged team-member write prints as quoted data, as do the facts and summaries made from it.

On a store whose `config.json` sets `"sharedStore": true`, `hippo serve` answers MCP at `POST /mcp`, and each request names the caller's repo in two headers: `X-Hippo-Project` and an optional comma-separated `X-Hippo-Project-Aliases` (at most 10). A client can also name its window in `X-Hippo-Window` (16 hex characters) or, outside `/mcp`, its session in `X-Hippo-Session`; a read with no known window counts for each window. The client percent-encodes each name, so any lowercase Unicode name fits. The server answers 400 for either header sent twice, aliases with no project, a blank, padded or uppercase name, a colon, a name over 256 characters, or a bad percent escape; a bad key still gets 401 first. With a project, `hippo_remember` stamps it on the row, and recall, assemble, drill, context and conflicts show only that project's rows and user-global ones; `hippo_outcome` rates only the recall made under that project. For 24 hours after a person reads or saves a restricted note, `hippo_remember` in the window of that read needs a `scope`: one that the key can read, or `open`. A call with none saves nothing and lists the choices, unless it sets `personal: true`. Without a project, every tool returns an `isError` refusal that names the header, except `hippo_predict_baserate`. `hippo_learn`, `hippo_share`, `hippo_resolve` and `hippo_peers` are off on a shared store whatever the headers say; the admin resolves conflicts with the CLI. All headers must fit Node's 16 KB limit, and a larger request gets 431. Other stores ignore both headers. Every `/mcp` reply from any store, errors included, carries `X-Hippo-Project-Scoped: 1`, so a client can tell this server reads the project headers where an older one silently ignores them; `hippo-memory/project-identity` exports the name as `MCP_PROJECT_SCOPED_HEADER`.

The headers are a filter the caller picks, not access control: any member key can name another project. The tenant is the security boundary, and binding a key to its projects is a backlog item.

An embedder of `serve()` can set `oauth` to make `/mcp` an OAuth 2.1 protected resource for its own authorization server. Hippo then serves the metadata (RFC 9728) at the path-suffixed URL, for example `/.well-known/oauth-protected-resource/mcp`, and adds a `WWW-Authenticate` challenge that names it to a `POST /mcp` 401. The root `/.well-known/oauth-protected-resource` path stays 404, and `/mcp/stream` and `/v1` keep a bare 401. Hippo issues no tokens: the authorization server does. Core checks none of a token's claims, so the add-on `authResolver` must verify the token's signature, that its issuer is one of `oauth.authorizationServers`, that its audience includes the `oauth.resource` URL, and that it has not expired, and answer `null` for any token that fails; core then answers 401. `oauth` needs an `authResolver`, so `hippo serve` alone cannot use it. `hk_` keys and the local key keep working, and the setting is off by default. `oauth.resource` is the public URL of `/mcp`: https, or http only on a loopback host, with no query or fragment, written in its normal URL form. Each authorization server is https too, written exactly as its server publishes its issuer, in printable ASCII with no space or control character (write an IDN host in its punycode form), and in normal URL form (lower-case scheme and host, no default port, written as the URL parser writes it), and a loopback http one is for development only. Core never builds the URL from `Host` or `X-Forwarded-*` headers. A proxy that mounts hippo under `/prefix` must forward `/.well-known/oauth-protected-resource/prefix/mcp` unchanged and map `/prefix/mcp` to `/mcp`.

`hippo_peers` reads the server user's own global store, never the repos that share this one, which is why a shared store turns it off.

### OpenClaw Plugin

Native plugin with auto-context injection, workspace-aware memory lookup, and
tool hooks for auto-learn / auto-sleep. `autoSleep` is off by default. When it
is on, a session that made 10 or more new memories launches `hippo sleep` in a detached
background worker at its end, so the live session can exit immediately.

Query-time retrieval still uses the active workspace store plus the shared
global store. Daily consolidation comes from the machine-level runner that
`hippo init` / `hippo setup` installs.

```bash
openclaw plugins install hippo-memory
openclaw plugins enable hippo-memory
```

OpenClaw asks twice before it installs: for the npm source and for the plugin's capabilities. In a script, with no terminal to ask on, the install stops with an error; add `--force --accept-capabilities`.

Plugin docs: [extensions/openclaw-plugin/](extensions/openclaw-plugin/). Integration guide: [integrations/openclaw.md](integrations/openclaw.md).

### Agent Plugin (Claude Code, VS Code and Copilot CLI)

Plugin with session, prompt and compaction hooks, error auto-capture, and the `hippo-memory` MCP server (`hippo mcp`). One folder serves Claude Code, VS Code and the Copilot CLI, and GitHub's documentation for enterprise managed settings lists `extraKnownMarketplaces` and `enabledPlugins` for rolling a plugin out to Copilot. See [extensions/claude-code-plugin/](extensions/claude-code-plugin/) and [integrations/copilot.md](integrations/copilot.md).

Full integration details: [integrations/](integrations/)

---

## FAQ

### How do I give Claude Code memory between sessions?

Run `npm install -g hippo-memory`, then `hippo init` in the project. Init adds a short block to an existing `CLAUDE.md` and installs hooks that keep pinned memories in context, save your task before compaction, store failed tool calls and run `hippo sleep` when the session ends.

### How do I give Cursor memory between sessions?

`hippo init` adds its instructions to `AGENTS.md` if the project has one, which Cursor reads. Add `hippo mcp` to `.cursor/mcp.json` and Cursor's agent gets tools to recall and store memories. `hippo import --cursor .cursor/rules` turns your existing rules into memories.

### How do I give Codex memory across sessions?

`hippo init` adds its instructions to your `AGENTS.md`, which Codex reads before it starts work. With Codex installed, it also adds hooks that save what you type, once you trust them in `/hooks`. Capturing lessons from the whole session when Codex exits is opt-in, with `hippo hook install codex`.

### Which agents does hippo work with?

`hippo init` detects Claude Code, Codex, Cursor, OpenClaw, OpenCode, Pi, GitHub Copilot, Junie, Antigravity, Grok Build, Muse Code and Hermes Agent, and wires itself into each one's instruction file, hooks, plugin or MCP config. Gemini CLI has an extension and Kiro has a power. What runs automatically differs by agent. Any MCP client can use the [MCP server](#mcp-server), and anything else can call the CLI.

### Can I use hippo as an MCP memory server?

Yes. `hippo mcp` runs the server over stdio. Add it to the MCP config of Cursor, Claude Desktop, Windsurf (now Devin Desktop), Cline or any other client, or in Claude Code run `claude mcp add hippo-memory -- hippo mcp`.

### How is hippo different from mem0?

mem0 uses a language model to extract memories, and its hosted MCP server keeps them in your Mem0 account ([mem0 docs](https://docs.mem0.ai/platform/mem0-mcp), checked 2026-09-28). Hippo stores memories in SQLite on your machine and needs no account and no model. On LoCoMo, a public test of questions about long conversations, Mem0 scored 94.9 and hippo 89.4 when we ran both.

### Is this just RAG?

Partly. Recall is search, BM25 plus embeddings if you install them. The difference is that the store changes as your agent works. A memory you mark wrong drops down the results, a newer fact replaces an old one, and unused memories fade.

### Does it need embeddings?

No. Recall works on BM25 alone, with no model and no network call. On a global npm install, `hippo init` adds a free local embedder too, and `--no-embeddings` skips it. Its model downloads once from Hugging Face and runs on your machine.

An API embedder is opt-in. Set `{"embeddings":{"provider":"openai"}}` in `.hippo/config.json` and `OPENAI_API_KEY`, then run `hippo embed`. `voyage` reads `VOYAGE_API_KEY` and `cohere` reads `COHERE_API_KEY`. The text of your memories and searches then goes to that provider, with known secrets masked.

### Do I still need CLAUDE.md?

Yes, for short standing rules such as build commands and code style. Claude Code's [memory docs](https://code.claude.com/docs/en/memory) say that when two rules contradict each other, Claude may pick one arbitrarily. Hippo holds the lessons that pile up and recalls the ones that match the task.

### What happens when a memory turns out to be wrong?

`hippo outcome --bad` weakens the memories from the last recall, and `hippo supersede <id> "<new fact>"` replaces one. On a synthetic test where every mark was correct, a bad mark cut how often a wrong memory stayed in the top five from 71.9% to 0.0%. Real marks are noisier.

### Where does hippo keep my data?

On your machine, in SQLite, as `.hippo/hippo.db` in each project and a global store in `~/.hippo/`, with markdown mirrors you can read and commit. Recall makes no network call by default. Text leaves your machine only through an API embedder, a reranker, model-read rule capture (`capture.followUpRules`), `hippo rules build`, `hippo refine`, `hippo remember --extract`, or `hippo sleep` when `ANTHROPIC_API_KEY` or `HIPPO_LLM_BASE_URL` is set. `{"extraction":{"enabled":false}}` in `.hippo/config.json` turns that last one off.

### What does hippo cost?

Nothing. Hippo is MIT-licensed and needs no account or API key. Optional features that call an outside provider bill through it. The Jev reranker costs about 0.0004 USD a recall, and API embedders and sleep's fact extraction use your own keys.

### Is it production-ready?

Judge it by what is tested. 3,500+ tests run against a real database, with no module mocks and no mocked store. It has zero runtime dependencies. The next question covers what it does to an agent's work.

### Has hippo been shown to make agents better at their work?

On repeat mistakes, yes, in [a test of our own](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/2026-12-30-z0-round7-result.md). On 29 repositories, Claude Code with Opus 5.5 repeated a corrected mistake 27 times in 100 with hippo's saving off and 17 times with it on. Its built-in memory was on in both. Every run is in [docs/evals](https://github.com/kitfunso/hippo-memory/blob/master/docs/evals/README.md).

---

## Contributing

Issues and PRs welcome. Before contributing, run `hippo status` in the repo root to see the project's own memory.

The interesting problems:
- **Recall as one store grows.** The lifecycle stress eval (ROADMAP Part III) is the next measurement.
- Better consolidation heuristics (LLM-powered merge vs current text overlap)
- Web UI / dashboard for visualizing decay curves and memory health
- Optimal decay parameter tuning from real usage data
- Cross-agent transfer learning evaluation
- **MemPalace-style spatial organization.** Could spatial structure (wings/halls/rooms) improve hippo's semantic layer?
- **AAAK-style compression for semantic memories.** Lossless token compression for context injection.

## Open source and commercial

Hippo is open core. This repository is the MIT core for individual developers and self-hosted teams: the CLI, the MCP server, the supported hooks and adapters, and the dashboard. It includes an HTTP server with tenants, API keys, admin, editor (member) and viewer roles, per-key scope grants and an audit log of every change to a memory, a key or a grant. `hippo auth create` makes admin and member keys, and a viewer comes from your own sign-in. Keys are stored scrypt-hashed, one API call deletes a memory, and `/mcp` can act as an OAuth 2.1 protected resource for your own authorization server. Slack and GitHub connectors bring in what your team has already written down, with Jira and Notion connectors next. Automatic capture and delivery depend on the configured integration. Code published here stays MIT and stays here.

The fair test for a team is a holdout, where a random share of sessions runs without memory and you compare cost and repeat errors between the two groups.

The team edition runs on your own servers and is open for a free 7-day pilot. Sign up at [hippo-memory.com/teams](https://hippo-memory.com/teams/). It is intended for larger companies as a separate package under a commercial licence from KITFUNSO LTD. It includes SSO (OIDC sign-in) with admin, editor and viewer roles set from your identity-provider groups, an org admin view, the pilot report and telemetry join, offline licence keys, and agent hooks served to laptops that keep no store of their own. SCIM, SIEM export of the audit log, and team and project policy (scope grants to SCIM groups, a project-to-team map and a team admin role) come with the enterprise licence. Hosted SaaS and support with an SLA are planned. Pull requests implementing those commercial features belong there; see [CONTRIBUTING.md](CONTRIBUTING.md). Release availability and independently verified benefit are separate milestones in the [roadmap](https://github.com/kitfunso/hippo-memory/blob/master/ROADMAP.md#current-execution-index).

## License

MIT
