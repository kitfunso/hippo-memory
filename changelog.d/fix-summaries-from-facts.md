### Fixed

- **Extracted facts now become topic summaries.** They were stored at DAG level 0, which the summary pass of `hippo sleep` did not read. Facts stored before this fix are picked up too.
- **One sleep builds at most 20 new summaries** (`HIPPO_DAG_REBUILD_CAP`, the cap rebuilds already had). The rest wait for the next sleep.
- **A fact you forget, replace or hold for review while a summary is being written does not end up in it.** The next sleep summarizes the facts that remain.
