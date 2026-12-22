### Added

- **Review mode can hold junk for a person.** With `"review": { "enabled": true }` in `config.json`, sleep puts each junk row in the review queue (`hippo quarantine`) and does not delete it. Default off. A row that a person decided stays after the switch goes off. `hippo sync` no longer copies a row that waits in the queue.
