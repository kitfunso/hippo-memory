### Tests

- **Six promises that protect user data now have a test that fails when one of them breaks.** Sleep merge leaves a pinned memory alone. Project repair keeps a pinned consolidated memory. The churn pass never changes a raw memory. Remember sends no content for fact extraction unless extraction is on. Session capture starts with follow-up rule extraction off. Another tenant's admin key cannot read the host tenant's audit rows over HTTP. The tests are in `tests/invariants/irreversible-harm-guards.test.ts` and `tests/invariants/tenant-admin-is-not-host-admin.server.test.ts`.
