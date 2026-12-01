### Performance

- **A prompt hook turn on `hippo serve` takes less time, with the same reply and ledger rows.** The project and global ambient reads run at the same time, and their refusals reach the delivery ledger in the same order as before.
- **`hippo serve` resolves each store folder spelling once.** It keeps the resolved folder per spelling (256 kept) and checks the folder's device and inode with one stat on each call, so a junction that now points at another store still opens that store.
- **Reader connections map the store file into memory (`mmap_size` 512 MB).** The global recall read on the bench store went from 28.5 ms to about 16 ms. Mapped pages belong to the file, so the readers share them.
- **The HTTP prompt hook builds its recall context from the pins context, binds only the stores a turn reads, reads the task state once for both branches, starts the global recall read before the task sections load, and reads the last sent block while the branches run.** Turns of one session on one server now run one after another, so the dedupe decision still sees the previous turn's booking.
