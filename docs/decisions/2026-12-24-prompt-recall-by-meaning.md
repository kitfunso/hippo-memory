# Prompt recall by meaning as well as by shared words

Date: 2026-12-24
Status: accepted
Links: ROADMAP.md Z1; docs/decisions/2026-10-03-prompt-recall-default.md

## Context
The per-prompt hook picked memories by shared words alone. A related memory with no shared word
never arrived, and two common words let an unrelated one in.

## Constraints and evidence
- Tuning used two other sets of 320 messages. The 320 test messages were not used.
- Simulated on set 1: unrelated 56% to 18%, useful memories 199 to 299.
- Simulated on set 2: unrelated 55% to 26%, useful memories 127 to 172.
- Set 1 with only the memories that existed at the time: unrelated 58% to 22%.
- Time: 0.4 to 0.5 s more per prompt.
- With all CPUs busy and 24 hooks at once, the hook alone took 2.1 s at p50 and 4.9 s at most.
  The model step took 1.0 s at p50 and 2.8 s at most.
- Read on the 320 test messages: pending.

## Decision
A memory's score is its cosine to the prompt, plus 0.1 when it passes the word gate. A memory
that passes the gate and has no vector scores 0.40. The hook keeps scores of 0.40 or more, best
first, up to `promptRecallMaxItems`. The candidates are the word matches plus the nearest
memories of each usable store.

This runs only in the CLI prompt hook, with the default local model on disk and vectors it
built, so the prompt never leaves the computer. The hook does not start the model load later
than 1,500 ms after it starts. In every other case the word gate decides alone.

## Alternatives considered
- Keep the word gate and tune its threshold: it cannot reach a memory with no shared word.
- Use an API embedder when configured: it sends every prompt off the computer.
- Run the same step in the served hook: not measured there.

## Consequences
- A raised `promptRecallThreshold` or `promptRecallMinShared` no longer stops a memory that is
  near in meaning.
- A pinned rule over the pin cap is still dropped.
- Other models, API providers and the served hook keep the word gate.
- A memory not embedded yet ranks last among those kept. Of two copies, the one
  without a vector can win.
- Excluded, low-quality and no-project connector rows can use some of the 50 nearest places.
- `embeddings.enabled: false` turns this off, and also meaning search in `hippo recall`.

## Reconsider when
- The read on the 320 test messages misses its bar.
- Users report slow prompts or related memories that no longer arrive.
