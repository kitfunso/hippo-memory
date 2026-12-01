### Internal

- **The pilot area cut in `src/store` and `src/entry` removes 95 code lines, with no change a caller can see.** Three dead declarations go (the `newestFirst` comparator in `src/store/rules/order.ts`, `mayHoldCopy` and `readEntryInFolder`), four copies become one body each (the best-effort mirror write, the status row mapper, the page request type and a graph source options type) and one single-caller snapshot wrapper goes. The surface snapshot and the 26 proved ledger rows replay unchanged.
