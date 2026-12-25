### Fixed

- **A git lesson keeps the first words of the commit subject.** A subject without a colon lost its first word or more.
- **`~` works in `learn --repos` and `init --scan`.** The README example found no repository.
- **Hippo learns migrations and breaking changes from any commit type but `docs`.** `feat: migrate from webpack to vite for the dashboard build` taught nothing.
- **Sleep learns the commits of the days it did not run.** It read one day only.
