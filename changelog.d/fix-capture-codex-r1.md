### Fixed

- **A reversed rule no longer stays live when the model picks it in the same capture.** Capture writes the rules a model picks after the pattern rules, so a "`X` is no longer" rule could be written before the old rule it reverses, and both stayed in the rules hippo shows. Capture now retires reversed rules once the whole batch is written.
