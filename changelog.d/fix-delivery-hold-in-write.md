### Fixed

- **A Slack or GitHub delivery whose write fails holds nothing.** The webhook took its delivery hold in its own commit, then wrote. If the write failed and the hold could not be freed, the hold stayed, and every GitHub redelivery of that body answered 409, so the event was lost. The hold now commits with the write in one store transaction, so a failed write leaves no hold and a retry goes through.

### Changed

- **Store port:** `writeConnectorEntry`, `archiveConnectorEntry`, `markEventSeen` and `parkDeadLetter` take an optional `claim`. An add-on store must honour it: take the hold in the write's own transaction, and reject a held key with `DeliveryHeldError` (store-kit). `releaseDelivery` is deprecated: core no longer calls it, and it goes in the next major.
