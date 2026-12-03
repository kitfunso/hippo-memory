### Performance

- **A prompt hook turn on `hippo serve` takes less time, with the same reply and ledger rows.** The project and global ambient reads run at the same time, and their refusals reach the delivery ledger in the same order as before.
- **Reader connections map the store file into memory (`mmap_size` 512 MB).** The global recall read on the bench store went from 28.5 ms to about 16 ms. Mapped pages belong to the file, so the readers share them.
- **The HTTP prompt hook builds its recall context from the pins context, binds only the stores a turn reads, reads the task state once for both branches, starts the global pins and recall reads before the task sections load, so on each store the pins read arrives first, and reads the last sent block while the branches run.** Turns of one session on one server now run one after another, so the dedupe decision still sees the previous turn's booking.
- **A store read that overlaps the store's one busy reader waits behind it, and the second reader thread starts beside it.** Before, the read waited for that thread to start, which made the second hook turn on a fresh server take about 500 ms on the bench; it now takes about 50 ms.

### Fixed

- **A prompt hook turn stops its recall read when the turn ends.** If the pins read fails or the request ends during recall, the store stops a recall read that is already on a worker and frees the thread, and the hook renders nothing after its request has ended. Before, the read held its worker until the recall budget ran out.

### Internal

- **The FTS phrase answers test moved to the slow project.** On the Windows CI runner it took 7.0 s against the 5 s unit limit, so it now lives in `tests/store/fts-phrase-answers.slow.test.ts` with the same name and all 400 prompts.
