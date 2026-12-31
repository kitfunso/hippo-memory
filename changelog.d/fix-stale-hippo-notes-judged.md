### Fixed

- **Hippo now checks its own junk notes after they turn stale.** Before, `hippo invalidate` or a new decision made hippo read such a note as yours, so it stayed. A stale hippo note that fails the check is also left out of `hippo context`. A note that you verified stays yours.
- **The quality repair runs once more after the upgrade.** It moves such junk to dormant storage and takes a backup first.
- **The quality audit never deletes a stale note.** It only warns about it.
- **One limit, for notes made stale before this version.** Hippo cannot know that you vouched for a restored note, or for a correction whose old note is gone. The same is true for a shared or promoted copy of a correction. The repair can move such a note to dormant storage. `hippo dormant restore <id>` brings it back (add `--global` for a shared or promoted copy). `hippo context` can also leave out such a note, or any correction that went stale before this version.
