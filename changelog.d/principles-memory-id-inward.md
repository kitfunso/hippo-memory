### Changed

- **Inner results carry a `MemoryId`, parsed where the value is made.** The sleep audit's issues, the physics scores, the graph extraction rows, the graph queue items, `Process` records and the connector replay results hold a `MemoryId`. A stored row with an empty or blank id fails its read with a `MemoryIdError` that names the table, column and row (`processes.memory_id of row 7: empty memory id: ''`), never an API error. A typed-object save parses its mirror's id before it writes anything.
- **`hippo github dlq replay` of a parked deleted comment reports `status=archived memory_id=(none)`.** It printed `status=replayed memory_id=archived`, which put a status word in the memory id field, as the Slack replay never did.
