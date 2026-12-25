### Fixed

- **`hippo sleep` counts only the conflicts it opened.** It counted a conflict that you had resolved again at each run, though `hippo conflicts` showed none. A conflict that is still open is now counted once, and `hippo conflicts` keeps listing it.
