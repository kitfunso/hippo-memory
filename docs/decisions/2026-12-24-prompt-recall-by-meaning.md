# Prompt recall by meaning as well as by shared words

Date: 2026-12-24
Status: accepted
Links: ROADMAP.md Z1; docs/decisions/2026-10-03-prompt-recall-default.md

## Context
The per-prompt hook picked memories by shared words alone. A related memory with no shared word
never arrived, and two common words let an unrelated one in.

## Constraints and evidence
- Test: 320 real messages, drawn apart from the tuning sets. One blind judge graded the memories of
  3.35.0 and of the new build (this change plus the cut of long memories) in one mixed batch.
- Unrelated memories sent: 414 to 193. Useful memories sent: 113 to 151.
- 7 of the 320 messages have the same text as a tuning message. Without them: unrelated 400 to 187,
  useful 110 to 143.
- The same messages with only the memories that existed at the time: unrelated 178 to 80, useful 30 to 40.
- With `embeddings.enabled: false` the share of unrelated memories is the same as in 3.35.0.
- Tuning used two other sets, 305 and 262 graded messages: unrelated 700 to 232 and 498 to 219, useful
  187 to 281 and 101 to 157.
- The 0.1 bonus goes to every memory past the word gate. A bonus for the 15 best word matches only sent
  as few unrelated memories and fewer useful ones.
- Time: 0.4 to 0.6 s more per prompt, and about 35 ms more with no model on disk.
- The prompt hook has a time limit of 5 s. 24 hooks at once on 8 CPU threads, 192 hooks per version,
  slowest hook: 2.5 s in 3.35.0, 4.5 s here. With a model load limit of 1,500 ms, 13 of 192 went over
  5 s, all in one of the four rounds; here none did. 55 of 204 hooks (the 192 and 12
  warm-up ones) skipped the model to stay in time.
- One hook alone gets to the model load after 0.2 s (p50) and 0.7 s at most, so it always used the model.
- The reads on real messages above ran with the limit of 1,500 ms.
- All reads ran with `@huggingface/transformers` 4.2.0. Version 4.3.2, which `hippo init` installs, gives the
  same scores: over 44,850 pairs of changelog lines the largest difference is 0.0000005.
- Peak memory of one hook: 322 MB, against 99 MB in 3.35.0.

## Decision
A memory's score is its cosine to the prompt, plus 0.1 when it passes the word gate. A memory
that passes the gate and has no vector scores 0.40. The hook keeps scores of 0.40 or more, best
first, up to `promptRecallMaxItems`. The candidates are the word matches plus the nearest
memories of each usable store.

This runs only in the CLI prompt hook, with the default local model on disk and vectors it
built, so the prompt never leaves the computer. The hook does not start the model load later
than 1,000 ms after it starts. In every other case the word gate decides alone.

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
- `embeddings.enabled: false` in the project's config turns this off. In any store's config it also turns
  off meaning search in `hippo recall` for that store.

## Reconsider when
- A new read on real messages finds more unrelated memories than this one.
- Users report slow prompts or related memories that no longer arrive.
