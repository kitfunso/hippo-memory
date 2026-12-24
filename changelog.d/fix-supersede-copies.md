### Fixed

- **A replaced memory no longer stays live in your global store.** `hippo sleep` and `hippo share` copy a memory to your global store. After `hippo supersede`, recall showed the new text and the old copy side by side, in every project. The old copy now goes in the same command, the reply names it, and the next sleep does not share the old text again. It also gives the command that shares the new text. A copy that you put there with `hippo promote` stays, and the reply names it too. The API and `hippo serve` answer the same as `alsoRemoved` and `keptCopies`.
