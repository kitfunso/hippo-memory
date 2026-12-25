### Fixed

- **Imported markdown notes keep their heading and whole code blocks.** A short bare heading was a note, and a comment in a code block was read as a heading.
- **Imported notes get a tag from a heading in any language.** Only a to z was kept.
- **The dry run of an import counts a repeated line once.** It promised more notes than the import made.
- **A list item and the points below it are one note.** Each point was a note of its own. A point that you rejected, replaced or invalidated stays out, and the import says how many lines it left out.
