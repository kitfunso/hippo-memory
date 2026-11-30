### Fixed

- **Windows process tests that run a copied `node.exe` stub now remove it with retries.** A Windows runner can hold the stub for a moment after it exits, so a plain `rmSync` failed the shard with EPERM. `git-runner-lookup.process.test.ts` (the mid-test removal and the temp folder) and `planted-tool.process.test.ts` (the two folders whose stub runs) now retry 10 times with a growing wait from 100 ms, in recursive mode so Node applies the retries.
