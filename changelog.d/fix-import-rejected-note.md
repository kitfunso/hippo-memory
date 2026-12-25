### Fixed

- **A note you rejected stays out when you import its markdown file again.** The heading now stands in front of the text, so hippo did not see that it was the same note. The same is true of a rejected note that an older release had cut at 1000 characters.
- **A rejected point stays out of the list item around it.** An older release stored each point of an item as a note of its own. When you rejected one, the import now leaves its lines out, keeps the rest, and says how many lines stayed out.
