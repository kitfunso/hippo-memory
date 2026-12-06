### Performance

- **A prompt hook turn on `hippo serve` takes less time, with the same reply and ledger rows.** The project and global ambient reads run at the same time, and their refusals reach the delivery ledger in the same order as before.
- **Reader connections map the store file into memory (`mmap_size` 512 MB).** The global recall read on the bench store went from 28.5 ms to about 16 ms. Mapped pages belong to the file, so the readers share them.
- **The HTTP prompt hook builds its recall context from the pins context, binds only the stores a turn reads, reads the task state once for both branches, starts the global pins and recall reads before the task sections load, so on each store the pins read arrives first, reads the global store once also when a transcript handoff hides its digest, and reads the last sent block while the branches run.** Turns of one session on one server now run one after another, so the dedupe decision still sees the previous turn's booking.
- **A store read that overlaps the store's one busy reader waits behind it, and the second reader thread starts beside it.** Before, the read waited for that thread to start, which made the second hook turn on a fresh server take about 500 ms on the bench; it now takes about 50 ms.

### Fixed

- **A prompt hook turn stops its recall read when the turn ends.** If the pins read fails, the request ends or the client closes the connection during recall, the store stops a recall read that is already on a worker, and the hook renders nothing after its request has ended. A read that is inside SQLite cannot be interrupted, so its lane starts a new reader thread at once and the stopped thread ends when SQLite returns; a lane keeps at most one such thread. Before, the read held its lane until the recall budget or the lock wait ran out.
- **Client disconnects stop cancellable routes cleanly even with no deadline.** Every cancellable `/v1`, `/api`, and `/mcp` route gets a disconnect signal regardless of `HIPPO_REQUEST_DEADLINE_MS`, HTTP and prompt-hook ledger fallbacks log `ClientGoneError` as client-gone and other errors as failures, a second stopped reader promotes into the drain slot once the first thread exits, and the early global read excludes omitted transcript handoff digests from prompt recall rows as well.
- **A request never gets a success reply after its deadline.** A request deadline is one number on one clock (`performance.timeOrigin + performance.now()`), and the server, the store executor and the worker all compare that same number. A best-effort ledger, trace or token write that fails at the deadline no longer hides the expiry, so the request answers 504 and counts one handler deadline. The prompt hook checks the deadline again right before it writes its reply.
- **Queued writes leave on disconnect and refused reads start no spare reader.** A queued write whose client closes the connection leaves its queue slot at once and rejects with the abort reason, leaving running writes alone, and a read refused at submit never starts a spare reader thread.

### Internal

- **The FTS phrase answers test moved to the slow project.** On the Windows CI runner it took 7.0 s against the 5 s unit limit, so it now lives in `tests/store/fts-phrase-answers.slow.test.ts` with the same name and all 400 prompts.
