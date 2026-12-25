### Fixed

- **A forgotten note no longer comes back as a file.** When another hippo process refreshed note files at the moment of a `hippo forget`, it could write the file of the forgotten note again, and nothing removed it later. Each refresh now drops the files of notes that are gone by its end.
