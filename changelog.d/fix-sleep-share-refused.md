### Fixed

- **`hippo sleep` finishes when the global store cannot be written.** The share step ended the whole sleep with exit 1 after the project's notes were already merged. Sleep now warns that nothing was shared and runs its other steps.
