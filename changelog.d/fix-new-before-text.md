### Fixed

- **`hippo predict new "<claim>"` and `hippo incident new "<incident>"` work.** `decide`, `policy` and the other record commands take the word `new` before the text, but these two refused it and said to use quotes. With no text after it they saved the word `new`; now they print how to use the command.
