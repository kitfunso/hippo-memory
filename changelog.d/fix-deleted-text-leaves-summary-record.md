### Fixed

- **A note that you delete also leaves hippo's record of a later summary of the same chat.** When a later summary said the words again, `hippo forget` kept them out of your notes. They could still stay in the store file, in the record of that summary: after its tenth item, in an item of more than 500 characters, or outside its list. Now that record keeps no summary and no item with those words. Its other items stay, and the notes that the summary gives are saved as before. Words that 3.46.0 left there go with your next `hippo forget`.

### Known limitations

- While another hippo process has the store open, SQLite's log file (`hippo.db-wal`) can hold the words of a later summary until later writes take their place.
