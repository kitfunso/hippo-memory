### Changed

- **A restricted read counts for the client window that showed it.** A request can name its window in `X-Hippo-Window`, 16 hex characters, or its session in `X-Hippo-Session`. An automatic note of another open window then keeps its own scope. A read that names neither still counts for each window. After the first window record, a binary that does not know windows refuses the store.
- **An automatic capture takes the scope the project write gate names.** `captureSessionTexts`, `preCompactForCaller`, `saveCompactionItemsForCaller`, `captureFailureForCaller` and `sessionEndHandoffForCaller` ask the gate, so their notes land in the project's scope. `captureScope` takes the project as an optional third argument. A result that saved nothing for this reason says `withheld: true`.
- **Store adapters** take a window in `bindSessionOwner`, a source in `markPrivateReads` and a window in the time query of `privateReadsOf`.
