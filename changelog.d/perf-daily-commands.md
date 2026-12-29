### Changed

- **The prompt hook takes the prompt's vector from a running `hippo serve` when one holds the same model.** The hook no longer loads the model in its own process then, which was most of its time, and it prints the same notes. Without such a server it does what it did before. The same is true in a project with its own store when the server runs on the global store only.
- **Commands start a little sooner.** The bundle no longer wraps each source file in a loader function, and the web server modules and the locale tables load only on the paths that use them.

### Fixed

- **A copied store folder no longer uses the server of the first folder.** The copy carries the pidfile of the running `hippo serve`, so `hippo remember` in the copy wrote into the first store, recall and the prompt hook left out notes that only the copy holds, and `hippo serve` in the copy refused to start. Restart a server that an older version started.
- **A client whose request body is too large can send its next request on the same connection.** `hippo serve` said that the connection stays open and then closed it, so the next request could end in `socket hang up`. A client that does not finish its body is still cut off after two seconds.
