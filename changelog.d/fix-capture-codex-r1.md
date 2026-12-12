### Fixed

- **A reversed rule no longer stays live when the model picks it in the same capture.** A "`X` is no longer" rule retired only the rules written before it, and capture writes the rules a model picks after every pattern rule, so the older rule could stay in the rules hippo shows. Capture now checks which of the person's messages said each rule: a reversal retires a rule said in an earlier message, or a plain rule of its own message, whatever the write order. A rule that capture reads again in a later message, as a labelled rule or a model pick, stays live.
