### Fixed

- **A text you replace also leaves a memory that `hippo refine` rewrote.** The model's paragraph kept the old text for good. The next sleep now puts the texts that still hold in its place. When a source of that memory has faded or is gone, the paragraph stays whole, with the old text in it.
