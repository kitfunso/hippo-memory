### Changed

- **The server refuses a request path that is not in its plain form.** A path must start with one slash and hold no backslash and no `.` or `..` part, or the answer is a 400. Before, the server cleaned such a path and went on. No hippo client sends one.
