### Fixed

- **Follow-up capture saves the rules of local models that quote their pick numbers.** The prompt numbers messages as quoted attributes (`<m i="0">`), and Qwen3-8B and Qwen3-32B copy the quotes into the reply, as in `[{"i": "3", "s": ["0", "2"]}]`. Capture rejected every such reply, so no rule was saved. A pick number is now read when it is an integer or a string of digits; any other value still rejects the whole reply.
