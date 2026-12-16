### Changed

- **Local embedding and cross-encoder model loads now use at most 4 ONNX Runtime threads.** By default each session started one busy-waiting thread per core. In the CI micro-eval this cut CPU use by about two thirds with the same results, and one process embeds and scores as fast as before. Users of @xenova/transformers 2.x see no change, because that package does not pass session options.
