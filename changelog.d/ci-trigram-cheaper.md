### Internal

- **The trigger invariant test runs about 40% faster.** It reuses prepared statements, runs each sample in one transaction with savepoints, and probes the search index only for rows a step touched. On this PC the whole file went from about 3.0 s to 1.8 s, and all six planted trigger bugs still fail the same tests.
