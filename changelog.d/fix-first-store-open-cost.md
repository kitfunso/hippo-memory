### Internal

- **The Linux test suite runs on a RAM disk again.** The ubuntu-26.04 runner keeps `/tmp` on its root disk, and a disk stall of about 5 s held four store test files at once until one hit its 5 s limit on master. The Vitest steps in the `test` and `node-floor` jobs set `TMPDIR=/dev/shm` again, as token-eval already does, so a test store no longer waits on the runner's disk.
