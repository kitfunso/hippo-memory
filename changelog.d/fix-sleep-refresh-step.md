### Fixed

- **A daily sleep on a large store finishes again.** Sleep saved every memory's decayed strength, even when it moved by a tiny amount, so on a 50,000-memory store it rewrote about 33,000 rows and their files each day and could run past the daily runner's 30-minute limit. Sleep now saves a strength when it moves by 0.01 or more, about 6,200 saves a day on that store. Recall order moves by 0.005 at most, and which memories decay away does not change.
