### Internal

- **On a PR, `ci-ok` runs the gate of the base branch.** It checks out the base commit instead of the PR, so a PR that changes `scripts/ci/ci-gate.mjs` or `scripts/ci/ci-legs.json` is judged by the gate it replaces. A PR that removes a `ci.yml` job or leg fails `ci-ok` and needs an admin merge once every other check passes. Pushes and called runs still use their own commit.
