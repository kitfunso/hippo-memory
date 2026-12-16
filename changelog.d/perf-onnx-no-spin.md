### Changed

- **Local embedding and cross-encoder model loads now use at most 4 ONNX Runtime threads on machines with 8 or more logical CPUs.** By default each session started one busy-waiting thread per core. In the CI micro-eval this cut CPU use by about three quarters with the same results, and one process embeds and scores at least as fast as before. Smaller machines keep the ONNX Runtime default. Users of @xenova/transformers 2.x see no change, because that package does not pass session options.
