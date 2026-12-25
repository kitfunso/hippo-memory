### Fixed

- **`hippo forget` and `hippo reject` of an imported note also remove the row that the import replaced with it.** That row held the same text without its heading, and a memory that sleep had merged from it could still come first in recall.
