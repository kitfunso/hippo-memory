### Fixed

- **Forgetting a fact now removes every summary built from it.** The topic summary and entity profile above it kept the forgotten text and recall still gave it. This holds for `forget`, `dormant forget`, `reject` (by id or by value) and a conflict resolve that forgets or rejects the loser, with or without a model. The facts that remain are summarized again at the next sleep that has one. A summary you pinned or edited is kept.
