### Fixed

- **The HTTP prompt hook keeps its pins when the store is busy.** A full reader queue now drops only the recall, where it answered 503 before. A slow store-hash read no longer uses the recall's time, so the recall stays in the reply and recall does not pause for 5 minutes. The next turn of a session waits until the last turn's ledger rows are saved, so unchanged pins come back after `refreshTurns` skips also when the writer is slow. A project server checks its `.hippo` folder again after the prompt body arrives, so a folder changed to a link during the request gets 403.
