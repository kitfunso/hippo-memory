### Fixed

- **The HTTP prompt hook keeps its pins when the store is busy.** A full reader queue now drops only the optional reads (the recall and the last-sent ledger read), where it answered 503 before. A slow store-hash read no longer uses the recall's time, so the recall stays in the reply and recall does not pause for 5 minutes. A project server checks its `.hippo` folder again after the prompt body arrives, so a folder changed to a link during the request gets 403.
