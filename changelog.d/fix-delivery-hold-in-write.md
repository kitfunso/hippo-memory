### Fixed

- **A Slack or GitHub delivery whose write fails holds nothing.** The webhook took its delivery hold in its own commit, then wrote. If the write failed and the hold could not be freed, the hold stayed, and every GitHub redelivery of that body answered 409, so the event was lost. The hold now commits with the write in one store transaction, so a failed write leaves no hold and a retry goes through.

- **A GitHub push whose lesson write fails holds nothing.** The push-lessons write takes the delivery hold with `claimDelivery` before it writes and frees it with `releaseDelivery` when the write fails, so GitHub's redelivery stores the lessons. A copy of a push already taken answers 409.

### Changed

- **Store port:** a new optional group `heldWrites` holds the four connector writes (`writeConnectorEntry`, `archiveConnectorEntry`, `markEventSeen` and `parkDeadLetter`) with a required `claim`. A store sets it when each write takes the claim's hold in the write's own transaction and rejects a held key with `DeliveryHeldError` (store-kit); `runStoreConformance` checks it. The four plain methods keep their signatures. A store without `heldWrites` keeps working: a delivery takes its hold with `claimDelivery` before it writes. A failed write frees its hold with `releaseDelivery`.
