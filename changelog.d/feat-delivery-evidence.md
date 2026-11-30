### Added

- **`hippo-memory/store-kit` reads what a session was delivered and says which outcomes may credit which memories.** `readDeliveryEvidence` returns one session's turns, memory ids, tool failures and gaps from the delivery ledger on one read snapshot, without writing. `attributeOutcome` credits an id only when a label names it, the session delivered it at or before the outcome, and the host confirmed that delivery; a missing label, an unknown signal, another session or an unconfirmed delivery stays unknown. Nothing writes an outcome yet.
