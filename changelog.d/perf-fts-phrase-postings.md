### Performance

- **Word recall on a long-lived store connection reuses each phrase's FTS rows.** A reader keeps, per phrase, the FTS rows and their bm25 score (up to 32 MB per connection) and adds them up in phrase order, which gives the same top rows and scores as the whole-query bm25 sort. The kept rows are dropped when any connection commits a write, and a connection whose store changed since its last search takes the whole-query sort, so a one-shot CLI call and a store written every turn read as before.
