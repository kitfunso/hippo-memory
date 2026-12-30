# hippo keeps its own copy of a Cursor chat until it is saved

Date: 2026-12-30
Status: accepted
Links: `src/surface/capture/cursor-turns.ts`; `src/surface/cli/hooks/cursor-turn.ts`; `integrations/cursor.md`

## Context

hippo saved nothing during a Cursor chat. Cursor's hooks give the text of each message as it happens. Capture, the snapshot and the retry after a busy store all read a transcript file.

## Constraints and evidence

- Cursor's hooks page lists `transcript_path` as a string or null, and gives no format for the file.
- A prompt waits for its hook, so the hook must not open the store. A detached worker starts after it has gone.
- `preCompact` carries no message, so a snapshot needs text from earlier events.
- No signed-in Cursor was at hand: what the page does not say is unknown.

## Decision

Each message hook adds one line to a turn file of hippo's own, under `~/.hippo/sessions`, in the shape of a Claude Code transcript. Secrets and mail addresses are masked before the write. The worker and the snapshot read this file as they read any transcript. The file name holds the chat id and a hash of the workspace folder.

## Alternatives considered

- Read Cursor's own transcript. Its format is not documented, and it can be null.
- Save each message inside the hook. A busy store would hold the prompt, or lose the message.
- Hand the text to the worker as an argument. Other programs can see the arguments of a process, their length is limited, and a failed save has nothing to read again.

## Consequences

- One extractor and one retry serve every host.
- A masked copy of the chat stays on the disk until the first `hippo sleep` 30 days after its last message.
- A chat that changes folder starts a new file, so its new snapshot knows nothing from before.

## Reconsider when

- Cursor documents its transcript format, or a live run shows that these events do not fire.
