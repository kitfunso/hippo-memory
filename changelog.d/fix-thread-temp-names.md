### Fixed

- **Two store threads no longer write a file through the same temp name, so a turn keeps its recall.** The temp name held only the process id, and hippo reads the store in several worker threads of one process. On Windows the second thread's rename failed with ENOENT and the prompt hook dropped recall for that turn (7 of 60 steady turns in one profile). The name now holds the process id, the thread id and a per-call count. The atomic write, the secret-file write, the session cursor save and the server pidfile all use it.
- **A read of the active task no longer rewrites `buffer/active-task.md` when the file already holds the same text.** The read still writes the file when it is missing, so the mirror stays rebuilt from the store.
