### Fixed

- **Hippo pins the rules you type, not the bugs you report.** "Our deploy, but always fails in CI" became a rule, and "From now on we use pnpm" did not.
- **A message typed in Chinese, Japanese or Thai is saved.** Without spaces it counted as one word and was dropped.
- **A fact that starts with "Failed" or "Deleted" is kept.** "Failed jobs retry three times" was dropped as test output.
- **"Never push to `main`" stays when `main` is no longer the default branch.** The later sentence retired the rule without a word.
- **A rule you say again after its reversal is saved again.** The retired copy blocked it for good.
- **A code block with Windows line ends gives no rules.** `hippo capture` saved comments from it.
- **The saved task is the work, not your last "yes, go ahead".** The go-ahead replaced the task at a compaction or session end.
- **The README names the words that pin a rule.** It said that "must" does, and it does not.
