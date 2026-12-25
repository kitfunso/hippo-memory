### Fixed

- **The Lessons page shows policies, skills and notes as saved by you.** It counted them as found automatically, which the page hides by default.
- **The Merge box in the review queue says that its text replaces both memories.** It was labelled "Text" and held only the waiting text, so Send dropped the words of the live memory.
- **A long message on the Board is no longer cut.** Everything past 1000 characters was dropped, and the page said "Message sent". It now says how many characters are too many.
- **The lessons, review and memory pages show your own day.** They showed the UTC day, while the Board showed local time.
- **A memory that nobody used says never for its last use.** The pages and `hippo inspect` showed the time it was made. Such memories now sort as the longest unused.
