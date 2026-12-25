### Fixed

- **`hippo init` from `npx` leaves no hooks that cannot start.** They failed later, because `npx` gives you hippo for one run only. Install hippo with `npm install -g hippo-memory` to get the hooks and the daily run.
