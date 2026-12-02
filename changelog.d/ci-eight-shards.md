### Internal

- **PR CI runs its tests in 8 shards instead of 4.** Each shard now runs about half the test time, so a PR run should end about 2 minutes sooner. The shards still split by recorded test time.
- **One `ci-ok` job sums up every CI job.** It fails when any job fails, is cancelled or is skipped where its event does not skip it. Branch protection can require `ci-ok` instead of each job by name, so a change to the shard count needs no protection edit.
