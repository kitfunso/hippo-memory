### Added

- **The dashboard can work the review queue.** `GET /api/review` lists the held items with each whole text, and `POST /api/review/:id/approve`, `/reject`, `/edit` and `/merge` send the decision.
- **With `review.enabled`, sleep holds each merge for a person.** The sources fade only when the item is approved, edited or merged, and an item whose source changed can only be rejected. An approval sets the last-used date, so an item does not age while it waits.

### Changed

- **The closing line of a sleep counts only the memories that recall can read.** A held or rejected memory no longer adds to it.
