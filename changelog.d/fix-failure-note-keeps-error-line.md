### Fixed

- **A long failed shell command is now saved with its error.** The memory held the first 200 characters of the output, which was often a file listing. When those characters name no error, the memory now keeps the first 110 and the last later line that names one. Two failures that start the same and end in different errors are now two memories.
