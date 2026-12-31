### Fixed

- **The audit log now has a line for each memory that hippo puts away.** Before, sleep, a note deleted in another tool and a project repair could put memories away with no line per memory. Run `hippo audit list --op dormant_move` to see sleep and project repair moves. A deleted note shows under `--op agent_memory_set_aside` and a junk repair under `--op quality_repair`.
- **A restored imported note no longer fades again.** When you restore a note whose file is gone, it gets the tag `restored-note`. Sleep then keeps it, and the next import leaves it in place. A note that you restored before this release gets the tag only when you restore it again.
