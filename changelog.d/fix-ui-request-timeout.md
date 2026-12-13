### Fixed

- The web UI gives up on a request after 130 seconds, past the server's own 120-second limit. A server that never answers no longer leaves a page on "Loading" or holds every later pin in the queue.
