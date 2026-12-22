### Fixed

- **A member can change a note that their own agent saved.** On a server with keys, a note from `hippo_remember` or `POST /v1/memories` now records the person behind the key as its owner. That person can supersede, pin, archive or forget it with a member key. Before, it recorded no writer, so only an admin key could change it. Notes saved before this release still need an admin key. `GET /v1/context` gives `owner` to the writer and an admin only, and `null` to other members; before, a member also saw the author of a connector row there.
