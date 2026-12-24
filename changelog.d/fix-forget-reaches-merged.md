### Fixed

- **A forgotten memory no longer lives on inside a merged one.** `hippo sleep` merges near-duplicate memories into one new memory. When you forget, reject or archive one of the originals, or someone deletes it in Slack or GitHub or edits it in Slack, the merged memory now goes at once, from recall, the search index and its markdown file. The other originals come back into recall with their full half-life, and the next sleep can merge them again.
