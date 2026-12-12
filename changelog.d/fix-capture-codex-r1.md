### Fixed

- **A reversed rule no longer stays live when the model picks it in the same capture.** Capture wrote the rules a model picks after every pattern rule, so a "`X` is no longer" rule could be written before the older rule it reverses, and both stayed in the rules hippo shows. Capture now writes each rule in the order the person said it, so the later of two rules always wins.
