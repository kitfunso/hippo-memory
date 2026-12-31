### Fixed

- **A hook install now sees a hippo hook that you wrote as `command` plus `args`.** `hippo hook install claude-code` looked only at `command`. It added its own prompt hook beside yours, so two hooks ran at each message. It now reads the string `args` too, and adds no second hook. The same test applies to the other hooks of hippo.
