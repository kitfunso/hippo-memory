### Fixed

- **The HTTP prompt hook keeps its pins when the store is busy.** When the store has one free reader slot left, the pins now take it ahead of the recall and the last-sent ledger read, where the hook answered 503 before. A slow store-hash read no longer uses the recall's time, so the recall stays in the reply and recall does not pause for 5 minutes. A project server checks its `.hippo` folder again after the prompt body arrives, so a folder changed to a link during the request gets 403.
