### Fixed

- **`git-runner-lookup.process.test.ts` removes its temp folder with retries.** On a Windows runner the stub `git.exe` can still be held for a moment after it exits, and the plain `rmSync` failed the shard with EPERM. The cleanup now retries 5 times, 100 ms apart, as the other process tests do.
