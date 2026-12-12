### Fixed

- **A reversed rule no longer stays live when the model picks it in the same capture.** A "`X` is no longer" rule retired only the rules written before it, and capture writes the rules a model picks after every pattern rule, so the older rule could stay in the rules hippo shows. Capture now checks when the person said each rule: a reversal retires a rule said before it, in an earlier turn or earlier in its own turn, whatever the write order. A rule said again after its reversal stays live.
