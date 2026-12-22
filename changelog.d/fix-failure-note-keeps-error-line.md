### Fixed

- **A long failed shell command is now saved with the error it ended on.** The memory held the first 200 characters of the output, which was often a file listing. It now keeps the start and the last line that names an error, in the same 200 characters. An output with no such line is saved as before.
