### Changed

- **Local embedding and cross-encoder model loads now turn off ONNX Runtime thread spinning.** The CI micro-eval used about 51 CPU-seconds instead of about 300, with the same results. Users of @xenova/transformers 2.x see no change, because that package does not pass session options.
