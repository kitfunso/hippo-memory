### Fixed

- **The audit log now has a line with a reason for each memory that hippo puts away.** Before, sleep and a project repair wrote no line per memory, and the line for a deleted note had no reason. Run `hippo audit list --op dormant_move` to see sleep and project repair moves. A deleted note shows under `--op agent_memory_set_aside` and a junk repair under `--op quality_repair`.
- **A restored imported note no longer fades again.** When you restore a note whose file is gone, it gets the tag `restored-note`. Sleep then keeps it, and the next import leaves it in place. A note that you restored before this release does not have the tag. If it fades, restore it again to add the tag.
