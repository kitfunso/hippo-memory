### Fixed

- **A text that you reject in the review queue stays out.** `hippo quarantine reject` hid the held memory, but the same text in a new Slack event or a member's write came back into the queue each time. The reject now also refuses the text from then on, as `hippo reject` does: `hippo rejections` lists the refusal, `hippo unreject` allows the text again, and a second held copy cannot be approved. It removes no other memory, except a copy that hippo had shared to the global store. The CLI and the dashboard say whether the text is refused, and how to lift that. Texts that you rejected before this release are not refused; reject them with `hippo reject <id> --reason "<why>"`.
- **Sleep does not join a note whose own text is refused into another note.**
