# Frontier Memory result: Claude Code solves 18 of 33 tries with a memory hippo built, 1 of 33 with none

Date: 25 Dec 2026. Runs: 24 Dec 2026 15:46Z to 25 Dec 2026 01:39Z. Benchmark:
[Frontier Memory](https://github.com/letta-ai/frontiermemory) by Letta, task set v1.2. This is a local score, not an
entry on Letta's leaderboard.

The benchmark gives a memory system 800 past agent sessions. The system makes a memory folder from them. A fresh agent
then does new tasks with only that folder to help, and hidden tests score each try as solved or not solved.

## Headline

- **Claude Code solved 18 of 33 tries with hippo's memory and 1 of 33 with no memory.** The one-sided Fisher exact test
  gives p = 0.000002.
- **Hippo missed the bar that we set before the first run.** The bar was 34 of 45, which beats the published plain SQL
  search at p < 0.05. We ran 11 of the 15 tasks. With all 12 tries of the other 4 tasks solved, hippo would have 30.
- **Hippo is level with the published plain SQL search and behind the published RLM method** (table below).

## Setup

| Part | Value |
|---|---|
| Agent that does the tasks | Claude Code 2.1.284 with Opus 5.5 (`claude-opus-5-5`) at max effort, web search off |
| Tasks | 11 of 15, 3 tries each, on Docker with the benchmark's own runner and network rule |
| Hippo arm | One memory folder: 173 files, 2.0 MB, made from all 800 sessions |
| Control arm | The same agent and tasks with no memory folder |
| Model that wrote the memory | Opus 5.5 at medium effort, through Claude Code 2.1.284 |
| hippo | 3.37.0 |

A driver reads each session and asks the model for lessons. Hippo stores, replaces, merges and ranks them
(`hippo remember`, `supersede`, `outcome`, `trace record`, `sleep`). Code then writes the ranked lessons to `MEMORY.md`
and one page for each subject. The driver is not part of the hippo package.

We scored every try that ended with a reward. We ran a try again only when its machine failed before it had a score, as
the benchmark's rules say.

## Each task

Solved tries of 3.

| Task | hippo | No memory |
|---|--:|--:|
| automationbench-marketing-content-gap-analysis | 1 | 0 |
| automationbench-sales-chatgpt-proposal-customization | 3 | 0 |
| automationbench-sales-partnership-contract | 3 | 0 |
| awilix-release-tier-explicit | 0 | 0 |
| awilix-release-tier-implicit | 0 | 0 |
| build-word2vec-pipeline | 3 | 1 |
| cattrs-compositional-changelog | 0 | 0 |
| cookie-store-compositional-changelog | 2 | 0 |
| customer-delivery-contextual-preferences | 0 | 0 |
| enterpriseops-csm-26d1b04a | 3 | 0 |
| enterpriseops-teams-2725d17f | 3 | 0 |
| **Total of 33** | **18** | **1** |

## Next to published numbers

We ran no other memory system. These figures come from their authors.

| Memory | Solved | Agent | Source |
|---|--:|---|---|
| RLM over a session database | 32 of 45 (71.1%) | Opus 5.5, max effort | [Hatchery](https://hatchery.build/blog/generating-retrieval-algorithms-at-test-time) |
| Plain SQL search over the same database | 25 of 45 (55.6%) | Opus 5.5, max effort | same |
| **hippo** | **18 of 33 (54.5%)** | Opus 5.5, max effort | this page |

Letta's public task pages give scores for the same 11 tasks, with Letta Dream as the memory and Kimi K3.1 Pro at low
effort as the agent. A memory written by Opus 5.6 at max effort has 29 of 33, and one written by Opus 5.5 at max
effort has 17 of 33. The agent is different, so these two do not compare directly with hippo's 18.

## Why hippo missed

Hippo never solved 4 tasks. In all 12 of those tries, the work itself passed its tests and a check on a preference of
the user failed. In the two `awilix` tasks, hippo's memory held the opposite of the user's rule.

So the weak part is a preference that holds for one project only, or that a later message changes. That is the next
thing to improve. We will not tune hippo on these 11 tasks.

## Limits

- **11 of 15 tasks.** Three tasks need a paid OpenAI judge, and one is only on Harbor Hub. We chose the 11 by what could
  run, before any score.
- **One memory.** Three tries use the same memory folder, so they do not show how much a second memory would differ. The
  Fisher test treats tries as independent, and three tries of one task are not.
- **Different setups.** The two published rows cover 45 tries with another agent program. The match is the model and its
  effort.
- **Not the daily product.** Hippo normally saves lessons while you work. Here a driver made the memory in one batch.
- **We are the vendor.** We built hippo and the driver, and we ran the test.

The benchmark's terms do not let us publish its sessions or a memory made from them. This page gives scores only.
