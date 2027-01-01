### Changed

- **The hook that runs on each prompt takes less than half the time.** With 5,000 notes in the project and in the global store it went from 624 to 280 ms, measured on Linux with 4 cores. It now loads the embedding model beside its other work, and peak memory falls from 324 to 174 MB. It finds and prints the same notes as before: that was compared on Linux x64 only.
  This needs the embedder that `hippo init` installs, `@huggingface/transformers` 4.3.2 with `@huggingface/tokenizers` 0.2.0. With another version the hook works as before, at the old speed. A store last used by hippo 2.x gets the gain after its next sleep or saved note.
