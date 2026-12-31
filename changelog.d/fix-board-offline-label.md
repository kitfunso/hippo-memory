### Fixed

- **The board no longer calls a running window "offline".** A window that works on something else has no `hippo ask wait` running, and the board said it was offline and would read your answer on its next start. The board now says only what it knows: "Listening now" or "Not listening right now", and after a tap "Answer saved." with when the window gets it.
