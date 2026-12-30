### Internal

- **A version tag now needs a green dry run of the publish.** The pre-push check refuses a `v<x.y.z>` tag until the "Release rehearsal" workflow is green on the same files, so a test that only the publish runs can no longer stop a release after its tag.
