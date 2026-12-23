### Fixed

- **Forgetting a fact now removes every summary built from it.** The topic summary and entity profile above it kept the forgotten text and recall still gave it. This holds for `forget`, `dormant forget`, `reject` (by id or by value) and a conflict resolve that forgets or rejects the loser, with or without a model. The facts that remain are summarized again at the next sleep that has one. A summary you pinned or edited is kept.
- When a summary fades, its facts are free again and the next sleep with a model makes a new summary.
- **Store authors:** a delete of a row must clear `dagParentId` on every row under it, live or dormant, in the same transaction, writing that column alone (see `EntryWrites.forget`). The store-kit conformance suite checks it.
